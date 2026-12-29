import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type FormEvent, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FINAL_TERMINAL_CLOSE, type SessionScreen, TERMINAL_CLOSE } from "../../../../src/web/shared";
import { api } from "../../api";
import { Button } from "../../components";
import { useNarrow } from "../../narrow";
import { askIdentity, storedToken } from "../../session";
import { onThemeChange } from "../../theme";
import { MIN_COLS } from "./min-cols";
import { keyBytes, type SessionKey, SessionKeys } from "./SessionKeys";
import { backoff, chunks, forwardable, openLink, PHONE_QUERY, SCREEN_POLL_MS, screenPath, serverEnded, serverError, terminalUrl } from "./protocol";

type Link =
  | { readonly kind: "live" }
  | { readonly kind: "connecting" }
  | { readonly kind: "retrying"; readonly inSeconds: number; readonly why?: string }
  | { readonly kind: "stopped"; readonly why: string }
  | { readonly kind: "closed" };

/** How a terminal that opens once ended: the exit code of its program, null for one that was stopped, or why the server closed it. */
export type TerminalEnd = { readonly ended: number | null } | { readonly error: string };

/** A screen as the terminal draws it: from the top left, lines ended with CR LF. */
function drawn(screen: string): string {
  return `\x1b[H\x1b[2J${screen.replace(/\n$/, "").replace(/\r?\n/g, "\r\n")}`;
}

/**
 * One session's terminal. On the localhost page, and over Tailscale while
 * `remote.full` is on, it streams the session over a WebSocket and types into
 * it while it has focus; until the stream comes, and while it is away, it
 * shows the screen read every second. The Tailscale page with `remote.full`
 * off never shows it: it has ScreenView instead.
 *
 * With `once` it shows no session but the one program behind that socket: it
 * reads no screen, takes the focus when the first output comes, and never
 * connects again, since the server opens such a socket a single time.
 */
export function LiveTerminal({
  name,
  label = name,
  findRequest = 0,
  keys = false,
  once,
}: {
  name: string;
  /** What its lines call the session. */
  label?: string;
  /** Each new number above 0 opens the find field and moves the focus there. */
  findRequest?: number;
  /** Shows the keys a phone's keyboard lacks under the status line; they type without the terminal's focus. */
  keys?: boolean;
  /** The socket to open in place of the session's. `onEnd` is called once, when it closed, and not when the page goes away. */
  once?: { readonly url: string; readonly onEnd: (end: TerminalEnd) => void } | undefined;
}) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const search = useRef<SearchAddon | undefined>(undefined);
  const findInput = useRef<HTMLInputElement>(null);
  /** Types one key over the open stream, and nothing while there is none. */
  const pressKey = useRef<(key: SessionKey) => void>(() => {});
  const onceUrl = once?.url;
  const onEnd = useRef(once?.onEnd);
  useLayoutEffect(() => {
    onEnd.current = once?.onEnd;
  });
  const narrow = useNarrow();
  const [focused, setFocused] = useState(false);
  const [link, setLink] = useState<Link>({ kind: "connecting" });
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const element = box.current;
    const holder = inner.current;
    if (element === null || holder === null) return;
    const term = new Terminal({
      scrollback: 5000,
      cursorBlink: true,
      ...terminalFont(element),
      theme: themeColours(element),
      // OSC 8 links from the session's output: http(s) only, never a confirm or a same-tab fallback.
      linkHandler: { activate: (_event, text) => void openLink(text), allowNonHttpProtocols: false },
    });
    const fit = new FitAddon();
    const finder = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(finder);
    term.loadAddon(new WebLinksAddon((_event, uri) => void openLink(uri)));
    term.open(holder);
    terminal.current = term;
    // The page's colours change with the theme switch, or the OS on System: recolour in place.
    const stopTheme = onThemeChange(() => {
      term.options.theme = themeColours(element);
    });
    search.current = finder;
    term.attachCustomKeyEventHandler((event) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key === "Escape") {
        if (event.type === "keydown") term.blur();
        return false;
      }
      if (mod && event.key.toLowerCase() === "f") {
        if (event.type === "keydown") {
          event.preventDefault();
          setFinding(true);
        }
        return false;
      }
      return true;
    });
    const area = term.textarea;
    // Keys go to the session only in typing mode, while the terminal has focus.
    let hasFocus = false;
    const onFocus = () => {
      hasFocus = true;
      setFocused(true);
    };
    const onBlur = () => {
      hasFocus = false;
      setFocused(false);
    };
    area?.addEventListener("focus", onFocus);
    area?.addEventListener("blur", onBlur);
    const fitNow = () => {
      try {
        const size = fit.proposeDimensions();
        if (size !== undefined && !Number.isNaN(size.cols) && !Number.isNaN(size.rows)) term.resize(Math.max(MIN_COLS, size.cols), size.rows);
      } catch {
        // Not laid out yet.
      }
    };
    fitNow();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fitNow);
    observer?.observe(holder);
    // The font is another size on a phone (terminal.css).
    const phone = typeof matchMedia === "function" ? matchMedia(PHONE_QUERY) : undefined;
    const onPhoneChange = () => {
      const { fontSize } = terminalFont(element);
      if (fontSize !== undefined) term.options.fontSize = fontSize;
      fitNow();
    };
    phone?.addEventListener("change", onPhoneChange);

    let stopped = false;
    let streamed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let attempt = 0;
    const encoder = new TextEncoder();

    const readScreen = async () => {
      try {
        const shot = await api<SessionScreen>(screenPath(name, true));
        if (!stopped && !streamed) term.write(drawn(shot.screen));
      } catch {
        // The status line already says the terminal is away.
      }
    };
    const pollScreen = () => {
      if (poll !== undefined) return;
      void readScreen();
      poll = setInterval(() => void readScreen(), SCREEN_POLL_MS);
    };
    const stopPolling = () => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
    };
    const send = (bytes: Uint8Array<ArrayBuffer>) => {
      if (socket?.readyState !== WebSocket.OPEN || !streamed) return;
      for (const piece of chunks(bytes)) socket.send(piece);
    };
    pressKey.current = (key) => send(encoder.encode(keyBytes(key, term.modes.applicationCursorKeysMode)));
    const dataSub = term.onData((data) => {
      if (forwardable(data, hasFocus)) send(encoder.encode(data));
    });
    const binarySub = term.onBinary((data) => {
      if (forwardable(data, hasFocus)) send(Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
    });
    /** The size the open connection was last told. */
    let told: { cols: number; rows: number } | undefined;
    // Before the first screen comes the server may still be checking the token, and closes on a second message.
    const tellSize = () => {
      const { cols, rows } = term;
      if (socket?.readyState !== WebSocket.OPEN || !streamed || (told?.cols === cols && told.rows === rows)) return;
      told = { cols, rows };
      socket.send(JSON.stringify(told));
    };
    const resizeSub = term.onResize(tellSize);

    const connect = () => {
      if (stopped) return;
      let why: string | undefined;
      let exit: { readonly ended: number | null } | undefined;
      const ws = new WebSocket(onceUrl ?? terminalUrl(location, name));
      ws.binaryType = "arraybuffer";
      socket = ws;
      ws.onopen = () => {
        const token = storedToken();
        told = { cols: term.cols, rows: term.rows };
        ws.send(JSON.stringify({ ...told, ...(token !== undefined ? { token } : {}) }));
      };
      ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (typeof event.data === "string") {
          why = serverError(event.data) ?? why;
          exit = serverEnded(event.data) ?? exit;
          return;
        }
        if (!streamed) {
          // The first message is the pane's history and screen.
          streamed = true;
          attempt = 0;
          stopPolling();
          term.reset();
          setLink({ kind: "live" });
          tellSize();
          if (onceUrl !== undefined) term.focus();
        }
        term.write(new Uint8Array(event.data));
      };
      ws.onclose = (event: CloseEvent) => {
        if (stopped) return;
        streamed = false;
        // The server refused the token, or needs one: sign-in may have been turned on, or the session may have ended.
        if (event.code === TERMINAL_CLOSE.refused) askIdentity();
        if (onceUrl !== undefined) {
          stopped = true;
          setLink({ kind: "closed" });
          onEnd.current?.(exit ?? { error: why ?? `the server closed the terminal (${event.code})` });
          return;
        }
        if (FINAL_TERMINAL_CLOSE.has(event.code)) {
          // Trying again cannot help: say why and show nothing more.
          stopped = true;
          stopPolling();
          setLink({ kind: "stopped", why: why ?? `the server closed the terminal (${event.code})` });
          return;
        }
        const wait = backoff(attempt++);
        setLink({ kind: "retrying", inSeconds: wait / 1000, ...(why !== undefined ? { why } : {}) });
        pollScreen();
        retry = setTimeout(connect, wait);
      };
    };

    if (onceUrl === undefined) void readScreen();
    connect();

    return () => {
      stopped = true;
      pressKey.current = () => {};
      if (retry !== undefined) clearTimeout(retry);
      stopPolling();
      socket?.close();
      observer?.disconnect();
      phone?.removeEventListener("change", onPhoneChange);
      area?.removeEventListener("focus", onFocus);
      area?.removeEventListener("blur", onBlur);
      dataSub.dispose();
      binarySub.dispose();
      resizeSub.dispose();
      stopTheme();
      term.dispose();
      terminal.current = undefined;
      search.current = undefined;
    };
  }, [name, onceUrl]);

  useEffect(() => {
    if (finding) findInput.current?.focus();
  }, [finding]);

  useEffect(() => {
    if (findRequest === 0) return;
    setFinding(true);
    // Already open: nothing renders anew to take the focus.
    findInput.current?.focus();
  }, [findRequest]);

  const find = (event: FormEvent) => {
    event.preventDefault();
    if (query !== "") search.current?.findNext(query);
  };
  const findKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      if (query !== "") search.current?.findPrevious(query);
    } else if (event.key === "Escape") {
      setFinding(false);
      search.current?.clearDecorations();
      terminal.current?.focus();
    }
  };

  // What the keyboard types goes to the session only with the focus and an open stream.
  const typing = focused && link.kind === "live";

  return (
    <div className="terminal">
      {finding && (
        <form className="terminal-find" onSubmit={find} role="search">
          <input ref={findInput} type="search" aria-label="Find in the terminal" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={findKeys} placeholder="Find" />
          <Button type="submit" variant="secondary" size="sm">
            Next
          </Button>
          <Button variant="secondary" size="sm" onClick={() => query !== "" && search.current?.findPrevious(query)}>
            Previous
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setFinding(false)}>
            Close
          </Button>
        </form>
      )}
      <div className={`terminal-screen${typing ? " typing" : ""}`} ref={box} role="region" tabIndex={0} aria-label={`Terminal of ${label}`}>
        <div className="terminal-fit" ref={inner} />
      </div>
      <p className={`terminal-status${typing ? " typing" : ""}`} role="status">
        {statusText(label, link, { focused, narrow })}
      </p>
      {keys && <SessionKeys live={link.kind === "live"} onPress={(key) => pressKey.current(key)} />}
    </div>
  );
}

/** The terminal's colours from the page's --term-bg and --term-fg, which follow the theme; tokens.css always defines both. */
function themeColours(element: HTMLElement): { background: string; foreground: string } {
  const style = getComputedStyle(element);
  return { background: style.getPropertyValue("--term-bg").trim(), foreground: style.getPropertyValue("--term-fg").trim() };
}

/**
 * The terminal's font: its box's computed font, which terminal.css takes from --font-mono and --text-sm, or --text-xs on a phone.
 * A computed font-size is always in px, whatever unit the token uses.
 */
function terminalFont(element: HTMLElement): { fontFamily?: string; fontSize?: number } {
  const style = getComputedStyle(element);
  const family = style.fontFamily.trim();
  const size = Number.parseFloat(style.fontSize);
  return { ...(family !== "" ? { fontFamily: family } : {}), ...(Number.isFinite(size) ? { fontSize: size } : {}) };
}

/**
 * The line under the terminal. At rest it names the key that stops typing, but not on a `narrow` window: a phone has no such key.
 * While typing it names the key at every width: a narrow window on a computer has the key, and a phone has the click outside that the same line names.
 */
export function statusText(label: string, link: Link, { focused, narrow }: { focused: boolean; narrow: boolean }): string {
  if (link.kind === "retrying") return `Not connected${link.why !== undefined ? ` (${link.why})` : ""}; showing the screen every second and trying again in ${link.inSeconds} s.`;
  if (link.kind === "stopped") return `Not connected: ${link.why}. Reload the page to try again.`;
  if (link.kind === "closed") return "The terminal is closed.";
  if (link.kind === "connecting") return `Connecting to ${label}…`;
  if (focused) return `Typing into ${label}: every key goes to it. Cmd/Ctrl+Escape or a click outside stops.`;
  return `Click the terminal to type into ${label}${narrow ? "" : "; Cmd/Ctrl+Escape stops"}. Cmd/Ctrl+F finds text.`;
}
