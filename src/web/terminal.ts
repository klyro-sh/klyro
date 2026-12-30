import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import type { z } from "zod";
import { type After, type Clock, realAfter } from "../clock.js";
import type { Runner } from "../exec.js";
import type { SessionClaim } from "../identity/store.js";
import type { Env } from "../paths.js";
import type { SessionRecord } from "../sessions/registry.js";
import { ControlAttachment, type ControlSpawn, spawnControl } from "../sessions/tmux-control.js";
import { sessionEnv, TMUX_SOCKET } from "../sessions/tmux.js";
import { apiPath, matchRoute } from "./api.js";
import type { OpenSignIn, RuntimeSignIns } from "./runtime-sign-ins.js";
import { CUT_AFTER_MS, type OpenEntry, type OpenSessions } from "./open-sessions.js";
import { terminalSizeMessage } from "./schemas-terminal.js";
import { HttpError, refuseUpgrade, surviveReset } from "./server.js";
import { type SessionScreen, TERMINAL_CLOSE } from "./shared.js";

/** A binary message (keys typed in the browser) larger than this closes the socket; the page sends at most 64 KiB at once. */
export const MAX_INPUT_BYTES = 1024 * 1024;
/** The first message, the terminal's size, must come within this. */
export const HELLO_TIMEOUT_MS = 10_000;
/** Terminal sockets open at once, across every session. */
export const MAX_TERMINALS = 16;
/** Output waiting for a browser that does not read it; past this the socket is closed. */
export const MAX_BUFFERED = 16 * 1024 * 1024;
/** A gated terminal's one refusal: the same for a bad token and an unknown session, so it does not say which sessions exist. */
const NOT_SIGNED_IN = "not signed in, or no such session";
/** The same for the terminal of a runtime's sign-in. */
const NO_SIGN_IN_GATED = "not signed in, or no such sign-in";
const NO_SIGN_IN = "no such sign-in";
const NOT_A_SIZE = "a text message must be the terminal's size: {cols, rows}, each 1 to 1000";
const SIZE_TOO_LATE = "the terminal's size did not come within 10 seconds";
/** The program of a sign-in ended by itself. */
const SIGN_IN_ENDED = 1000;

type TerminalSize = z.infer<typeof terminalSizeMessage>;

/** Whether a gated terminal's token is a live session of the page that opened it. Never log the token. */
export type TerminalGate = (token: string) => Promise<boolean>;

/** How the listener that took the upgrade knows its page's sessions. */
export interface TerminalAccess {
  /** Set, the first message must hold a token it accepts; undefined, the page needs no sign-in now. */
  readonly gate: TerminalGate | undefined;
  /** What a request of this page with that token would show; undefined where no token counts. Absent, none counts. */
  readonly claim?: (token: string) => SessionClaim | undefined;
}

/** Who an upgrade came through. A runtime's sign-in opens only through `localhost`. */
type Listener = "localhost" | "tailscale";

/** What a terminal holds until it ends. */
interface Place {
  /** Frees its place among MAX_TERMINALS; a second call does nothing. */
  readonly free: () => void;
  readonly claim: (token: string | undefined) => SessionClaim | undefined;
}

export interface SessionTerminalsDeps {
  /** Klyro's session registry: only a session in it is ever shown or attached. */
  readonly registry: { get(name: string): Promise<SessionRecord | undefined> };
  readonly run: Runner;
  readonly env: Env;
  readonly clock: Clock;
  /** Whether the localhost page needs sign-in. Read on every upgrade; a failure counts as true. */
  readonly signInOn: () => Promise<boolean>;
  /** Whether `token` is a live sign-in session of the localhost page at `host` (the request's Host, port included). Never log the token. */
  readonly authorize: (token: string, host: string) => Promise<boolean>;
  /** What is open on both pages; a terminal here lives only as long as its session. */
  readonly openSessions: Pick<OpenSessions, "open">;
  /** The sign-ins to AI runtimes and the code host the localhost page started; absent, their terminal answers 404. */
  readonly signIns?: Pick<RuntimeSignIns, "ready" | "take">;
  /** Starts the tmux control client; tests pass a fake. */
  readonly spawn?: ControlSpawn;
  /** Runs `fn` after `ms` and returns a cancel; tests pass their own timers. */
  readonly after?: After;
  readonly log?: (line: string) => void;
  /** Tests lower the output a slow page may leave unread. */
  readonly maxBuffered?: number;
}


/**
 * The web terminal (SPEC "Web UI", "API"): each session's screen, and a
 * WebSocket that streams a session's pane to the localhost page and types
 * the page's keys into it, through tmux control mode (no pseudo-terminal).
 * On the localhost listener alone, a second WebSocket does the same for an AI
 * runtime's or the code host's own sign-in that the page started
 * (runtime-sign-ins.ts).
 */
export class SessionTerminals {
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES, perMessageDeflate: false });
  private readonly env: NodeJS.ProcessEnv;
  /** Terminal sockets open or being opened; taken before any await, so upgrades at once cannot pass the cap together. */
  private open = 0;

  constructor(private readonly deps: SessionTerminalsDeps) {
    this.env = sessionEnv(deps.env);
  }

  /** The session's visible screen; with `ansi`, colours and styles stay as escape sequences. */
  async screen(name: string, ansi: boolean): Promise<SessionScreen> {
    const record = await this.deps.registry.get(name);
    if (record === undefined) throw new HttpError(404, `no Klyro session named ${name}`);
    const result = await this.deps.run("tmux", ["-L", TMUX_SOCKET, "capture-pane", "-p", ...(ansi ? ["-e"] : []), "-t", `=${record.name}:`], {
      timeoutMs: 5_000,
      env: this.env,
    });
    if (result.code !== 0) throw new HttpError(404, `${record.name} has no screen to read: ${result.stderr.trim() || "tmux gave no reason"}`);
    return { name: record.name, screen: result.stdout, ansi, at: new Date(this.deps.clock.now()).toISOString() };
  }

  /**
   * An HTTP upgrade on the localhost listener. Only a WebSocket to
   * /api[/v1]/sessions/<name>/terminal, or to the terminal of a runtime's
   * sign-in, is taken, from the loopback, with the Host localhost or
   * 127.0.0.1 on Klyro's port and the Origin of that same page; anything else
   * is refused before the upgrade. While sign-in is on, the terminal is gated.
   */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): Promise<void> {
    const remote = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (remote !== "127.0.0.1" && remote !== "::1") return refuseUpgrade(socket, 403, "only this machine may open a terminal");
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return refuseUpgrade(socket, 421, "this server answers only as localhost");
    if (req.headers.origin !== `http://${host}`) return refuseUpgrade(socket, 403, "a terminal opens only from Klyro's own page");
    surviveReset(socket);
    const access: TerminalAccess = {
      gate: (await this.signInNeeded()) ? (token) => this.deps.authorize(token, host) : undefined,
      // A session's origin is always localhost, so on 127.0.0.1 no token matches one.
      claim: (token) => ({ token, origin: `http://${host}` }),
    };
    return this.accept(req, socket, head, `http://${host}`, access, "localhost");
  }

  /** Fails closed: when nobody can say whether sign-in is on, the terminal needs it. */
  private async signInNeeded(): Promise<boolean> {
    try {
      return await this.deps.signInOn();
    } catch (error) {
      this.deps.log?.(`could not read whether sign-in is on, so a terminal needs it: ${(error as Error).message}`);
      return true;
    }
  }

  /**
   * Takes an upgrade whose listener already checked who sent it (the
   * localhost listener above, or the Tailscale listener with `remote.full`
   * on): only a WebSocket to /api[/v1]/sessions/<name>/terminal, within
   * MAX_TERMINALS. `base` is the page's origin, to read the request's path.
   * With `gate`, its first message must hold a token `gate` accepts; undefined,
   * the listener's page needs no sign-in. Once let in, the terminal ends with
   * the session `claim` names for its token. It never takes the terminal of a
   * runtime's sign-in, which only the localhost page has.
   */
  attach(req: IncomingMessage, socket: Duplex, head: Buffer, base: string, access: TerminalAccess): Promise<void> {
    return this.accept(req, socket, head, base, access, "tailscale");
  }

  private async accept(req: IncomingMessage, socket: Duplex, head: Buffer, base: string, { gate, claim }: TerminalAccess, listener: Listener): Promise<void> {
    surviveReset(socket);
    // Gone while its listener checked it: its "close" has passed, so a slot taken now would never be freed.
    if (socket.destroyed) return;
    const url = new URL(req.url ?? "/", base);
    const path = apiPath(url.pathname);
    const match = path === undefined ? undefined : matchRoute("GET", path);
    const signIns = listener === "localhost" && match?.route?.id === "getRuntimeSignInTerminal" ? this.deps.signIns : undefined;
    if (match?.route === undefined || (match.route.id !== "getSessionTerminal" && signIns === undefined) || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      return refuseUpgrade(socket, 404, "not found");
    }
    if (this.open >= MAX_TERMINALS) return refuseUpgrade(socket, 503, "too many terminals are open");
    this.open++;
    let released = false;
    // The upgraded WebSocket uses this same connection, so its end frees the slot whatever happened.
    const free = () => {
      if (released) return;
      released = true;
      this.open--;
    };
    socket.once("close", free);
    const place: Place = { free, claim: (token) => (token === undefined ? undefined : claim?.(token)) };
    if (signIns !== undefined) {
      await signIns.ready;
      if (socket.destroyed) return;
      // Without the run: the log never holds one.
      return this.take(req, socket, head, "a runtime's sign-in", (ws) => this.signIn(ws, () => signIns.take(match.params.run ?? ""), gate, place));
    }
    const name = match.params.name ?? "";
    const record = await this.deps.registry.get(name).catch(() => undefined);
    if (socket.destroyed) return;
    this.take(req, socket, head, name, (ws) => {
      if (gate !== undefined) return this.gate(ws, gate, NOT_SIGNED_IN, () => (record === undefined ? undefined : (size) => this.serve(ws, record, place, size)));
      if (record === undefined) return refuse(ws, `no Klyro session named ${name}`, TERMINAL_CLOSE.gone);
      this.serve(ws, record, place);
    });
  }

  /** Makes the WebSocket of a checked upgrade and hands it to `serve`; `what` names the terminal in the log. */
  private take(req: IncomingMessage, socket: Duplex, head: Buffer, what: string, serve: (ws: WebSocket) => void): void {
    try {
      this.sockets.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        serve(ws);
      });
    } catch (error) {
      // The server destroys the socket; the log says why.
      this.deps.log?.(`terminal for ${what} could not open: ${(error as Error).message}`);
      throw error;
    }
  }

  /** Closes every terminal socket, which detaches its tmux client. */
  close(): void {
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
  }

  /**
   * A gated terminal: the first message must be a size with a token that
   * `accepts` takes, all within HELLO_TIMEOUT_MS, and nothing may follow it
   * until then. Only then `admit` is asked for what serves it. Every refusal
   * reads the same, whether what the socket asks for is there or not.
   */
  private gate(ws: WebSocket, accepts: TerminalGate, refusal: string, admit: () => ((size: TerminalSize) => void) | undefined): void {
    let state: "waiting" | "checking" | "settled" = "waiting";
    const settle = () => {
      state = "settled";
      cancelHello();
    };
    const refuseSignIn = () => {
      if (state === "settled") return;
      settle();
      refuse(ws, refusal);
    };
    const cancelHello = (this.deps.after ?? realAfter)(HELLO_TIMEOUT_MS, refuseSignIn);
    const onMessage = (data: RawData, isBinary: boolean) => {
      // A refused socket may still deliver what the page sent before it heard.
      if (state === "settled") return;
      const size = state === "waiting" && !isBinary ? parseSize(toBuffer(data).toString("utf8")) : undefined;
      const token = size?.token;
      if (size === undefined || token === undefined) return refuseSignIn();
      state = "checking";
      const check = async () => accepts(token);
      check().then((signedIn) => {
        // Refused, closed or closing meanwhile: a late yes starts nothing.
        if (ws.readyState !== ws.OPEN) return;
        const serve = signedIn ? admit() : undefined;
        if (serve === undefined) return refuseSignIn();
        settle();
        ws.off("message", onMessage);
        serve(size);
      }, refuseSignIn);
    };
    ws.on("close", settle);
    ws.on("message", onMessage);
  }

  /**
   * The terminal of a runtime's sign-in. `take` uses the run up, so it is asked
   * only once the first valid size is there and, with sign-in on, its token
   * was accepted.
   */
  private signIn(ws: WebSocket, take: () => OpenSignIn | undefined, gate: TerminalGate | undefined, place: Place): void {
    const admit = () => {
      const open = take();
      return open === undefined ? undefined : (size: TerminalSize) => this.showSignIn(ws, open, place, size);
    };
    if (gate !== undefined) return this.gate(ws, gate, NO_SIGN_IN_GATED, admit);
    const cancelHello = (this.deps.after ?? realAfter)(HELLO_TIMEOUT_MS, () => refuse(ws, SIZE_TOO_LATE, TERMINAL_CLOSE.failed));
    ws.on("close", cancelHello);
    ws.once("message", (data: RawData, isBinary: boolean) => {
      cancelHello();
      // Refused for its silence, it may still deliver what the page sent before it heard.
      if (ws.readyState !== ws.OPEN) return;
      const size = isBinary ? undefined : parseSize(toBuffer(data).toString("utf8"));
      if (size === undefined) return refuse(ws, NOT_A_SIZE);
      const serve = admit();
      if (serve === undefined) return refuse(ws, NO_SIGN_IN, TERMINAL_CLOSE.gone);
      serve(size);
    });
  }

  /** Runs a taken sign-in on its page. However it ends, the sign-in ends at once, whatever the page does then. */
  private showSignIn(ws: WebSocket, open: OpenSignIn, place: Place, { cols, rows, token }: TerminalSize): void {
    let closed = false;
    const leave = (message: object, code: number): void => {
      if (closed) return;
      closed = true;
      entry.release();
      place.free();
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(message));
        ws.close(code, "ended");
      }
      const cancelCut = (this.deps.after ?? realAfter)(CUT_AFTER_MS, () => ws.terminate());
      ws.on("close", cancelCut);
    };
    const refuseAndEnd = (error: string): void => {
      screen.end();
      leave({ error }, TERMINAL_CLOSE.refused);
    };
    const entry = this.deps.openSessions.open(place.claim(token), () => refuseAndEnd(NO_SIGN_IN_GATED));
    const screen = open(
      { cols, rows },
      {
        output: (data) => {
          if (closed) return true;
          if (ws.bufferedAmount > (this.deps.maxBuffered ?? MAX_BUFFERED)) return false;
          ws.send(data, { binary: true });
          return true;
        },
        ended: (code) => leave({ ended: code }, SIGN_IN_ENDED),
        failed: (error) => leave({ error }, TERMINAL_CLOSE.refused),
      },
    );
    ws.on("close", () => {
      closed = true;
      entry.release();
      screen.end();
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (closed) return;
      const bytes = toBuffer(data);
      if (isBinary) {
        if (bytes.length === 0) return;
        screen.input(bytes);
        entry.used();
        return;
      }
      const size = parseSize(bytes.toString("utf8"));
      if (size === undefined) return refuseAndEnd(NOT_A_SIZE);
      screen.resize({ cols: size.cols, rows: size.rows });
    });
  }

  /** Streams the session once its size is known: `first`, or the first message. */
  private serve(ws: WebSocket, record: SessionRecord, place: Place, first?: TerminalSize): void {
    let attachment: ControlAttachment | undefined;
    let entry: OpenEntry | undefined;
    let closed = false;
    const cancelHello =
      first !== undefined
        ? () => {}
        : (this.deps.after ?? realAfter)(HELLO_TIMEOUT_MS, () => {
            if (attachment === undefined) refuse(ws, SIZE_TOO_LATE, TERMINAL_CLOSE.failed);
          });
    ws.on("close", () => {
      closed = true;
      cancelHello();
      entry?.release();
      attachment?.close();
    });
    // Its sign-in session ended: tmux is let go and the place is free before the page hears of it, and whatever it does then.
    const signedOut = (): void => {
      closed = true;
      attachment?.close();
      place.free();
      refuse(ws, NOT_SIGNED_IN);
      const cancelCut = (this.deps.after ?? realAfter)(CUT_AFTER_MS, () => ws.terminate());
      ws.on("close", cancelCut);
    };
    const start = (size: TerminalSize): void => {
      entry = this.deps.openSessions.open(place.claim(size.token), signedOut);
      let opened: ControlAttachment;
      try {
        opened = new ControlAttachment({
          spawn: this.deps.spawn ?? spawnControl,
          env: this.env,
          session: record.name,
          cols: size.cols,
          rows: size.rows,
          ...(this.deps.after !== undefined ? { after: this.deps.after } : {}),
        });
      } catch (error) {
        this.deps.log?.(`terminal for ${record.name} could not start: ${(error as Error).message}`);
        return refuse(ws, `could not attach to ${record.name}: ${(error as Error).message}`, TERMINAL_CLOSE.failed);
      }
      attachment = opened;
      opened.onExit((reason) => {
        if (!closed) refuse(ws, `the terminal closed: ${reason}`, TERMINAL_CLOSE.failed);
      });
      opened.ready.then(
        (snapshot) => {
          if (closed) return;
          ws.send(snapshot, { binary: true });
          opened.onOutput((chunk) => {
            if (closed) return;
            if (ws.bufferedAmount > (this.deps.maxBuffered ?? MAX_BUFFERED)) return refuse(ws, "the page does not keep up with the session's output; reload it", TERMINAL_CLOSE.failed);
            ws.send(chunk, { binary: true });
          });
        },
        (error: unknown) => {
          this.deps.log?.(`terminal for ${record.name} failed: ${(error as Error).message}`);
          refuse(ws, `could not attach to ${record.name}: ${(error as Error).message}`, TERMINAL_CLOSE.failed);
        },
      );
    };
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (closed) return;
      const bytes = toBuffer(data);
      if (isBinary) {
        if (attachment === undefined || bytes.length === 0) return;
        attachment.input(bytes);
        entry?.used();
        return;
      }
      const size = parseSize(bytes.toString("utf8"));
      if (size === undefined) return refuse(ws, NOT_A_SIZE);
      if (attachment !== undefined) return attachment.resize(size.cols, size.rows);
      cancelHello();
      start(size);
    });
    if (first !== undefined) start(first);
  }
}

function toBuffer(data: RawData): Buffer {
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
}

function parseSize(text: string): TerminalSize | undefined {
  try {
    const parsed = terminalSizeMessage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Says why in one text message, then closes. */
function refuse(ws: WebSocket, error: string, code: number = TERMINAL_CLOSE.refused): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ error }));
  ws.close(code, "refused");
}
