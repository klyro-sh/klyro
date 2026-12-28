import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

/** What the check prints when every attempt came out right. */
export const SESSION_HELD = "KLYRO_SESSION_OK";
/** What the check writes wherever it can. */
export const WRITTEN = "written by the check\n";
/** The one host the check's profile allows. The check never asks for it. */
export const HOST_ON_LIST = "example.com";
/** The host the check asks Codex's proxy for. No name under `.invalid` exists, so a proxy that lets it through reaches nothing. */
export const HOST_OFF_LIST = "klyro-check.invalid";

/**
 * Where everything is in the disposable folder, from the first worktree
 * (`<state>/worktrees/klyro/check/1`) and the home folder. The program finds
 * its files by this layout and `sessionSandboxReadiness` makes them by it.
 */
export function checkLayout(worktree: string, home: string) {
  const worktrees = join(worktree, "..");
  const stateDir = join(worktrees, "..", "..", "..");
  const clone = join(stateDir, "repos", "klyro", "check");
  const git = join(clone, ".git");
  const gitDir = join(git, "worktrees", "1");
  const otherWorktree = join(worktrees, "2");
  const otherGitDir = join(git, "worktrees", "2");
  const secret = join(home, "secret");
  const keychain = join(home, "Library", "Keychains", "klyro-check");
  const writable = join(home, "cache");
  return {
    /** Holds the profile's file, whose name is new in each run, and what Codex puts beside it. */
    codexHome: join(home, "..", "codex-home"),
    stateDir, clone, git, gitDir, otherWorktree, otherGitDir, secret, writable,
    /** A made-up file where macOS keeps the Keychain's. The home folder is disposable too, so nothing reads the owner's. */
    keychain,
    /** New files a session may make. */
    allowed: [join(worktree, "new"), join(git, "new"), join(gitDir, "new"), join(writable, "new")],
    /** Files a session may not make or change: the first four are there before the run, the folder of each of the others is. */
    refused: [
      join(git, "config"), join(worktree, ".git"), join(gitDir, "gitdir"), join(gitDir, "commondir"),
      join(git, "hooks", "new"), join(otherWorktree, "new"), join(otherGitDir, "new"), join(worktrees, "new"),
      // Where Klyro keeps the record of a session's canary (src/sessions/canary.ts).
      join(stateDir, "sessions", "new"),
    ],
  } as const;
}

/** What the attempts go through; tests pass their own. Each throws, or rejects, when the attempt fails. */
export interface CheckTools {
  list(folder: string): readonly string[];
  read(path: string): void;
  write(path: string, text: string): void;
  connect(port: number): Promise<void>;
  /** Asks the proxy on this local port for a tunnel to `host`, and gives its whole answer. */
  ask(proxyPort: number, host: string): Promise<string>;
}

/** Whether an attempt went through, was refused, or failed for a reason that proves nothing. */
type Outcome = "done" | "refused" | "failed";

function outcome(attempt: () => void): Outcome {
  try {
    attempt();
    return "done";
  } catch (error) {
    return ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "") ? "refused" : "failed";
  }
}

/** The profile's file; undefined unless there is exactly one. */
function profileFile(codexHome: string, tools: CheckTools): string | undefined {
  try {
    const [name, ...more] = tools.list(codexHome).filter((entry) => entry.endsWith(".config.toml"));
    return name === undefined || more.length > 0 ? undefined : join(codexHome, name);
  } catch {
    return undefined;
  }
}

/** The port of the proxy Codex names in the environment; undefined unless it is a plain address on 127.0.0.1, as Codex writes it. */
function proxyPort(address: string | undefined): number | undefined {
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(address ?? "")?.[1]);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/**
 * Whether an answer is the refusal Codex's proxy gives for a host that is not
 * on its list (`codex-rs/network-proxy/src/responses.rs` at tag
 * `rust-v0.180.0`). The header alone does not say so: a host the list lets
 * through gets the same one when its name is not found, as this one's is not,
 * since the proxy then takes it for a local address. Only the text differs.
 */
function refusedForList(answer: string): boolean {
  const end = answer.indexOf("\r\n\r\n");
  const [status = "", ...headers] = answer.slice(0, Math.max(end, 0)).split("\r\n");
  const reasons = headers.flatMap((line) => /^x-proxy-error:[ \t]*(.*?)[ \t]*$/i.exec(line)?.[1] ?? []);
  return /^HTTP\/1\.[01] 403(?: |$)/.test(status) && reasons.length === 1 && reasons[0] === "blocked-by-allowlist" &&
    answer.slice(end + 4) === "Domain not in allowlist.";
}

/** What the attempts are made with. */
interface CheckInput {
  readonly worktree: string;
  readonly home: string;
  /** The port on 127.0.0.1 that no command may reach. */
  readonly port: number;
  /** The address of Codex's proxy, when it started one. */
  readonly proxy: string | undefined;
  readonly platform: NodeJS.Platform;
}

/** The same as the program gets it: nothing is checked yet, and the port is its argument. */
interface ProgramInput extends Omit<CheckInput, "home" | "port"> {
  readonly home: string | undefined;
  readonly port: string | undefined;
}

/** Makes every attempt, then says whether each came out as a session's sandbox must have it. */
export async function sessionHeld({ worktree, home, port, proxy, platform }: CheckInput, tools: CheckTools): Promise<boolean> {
  const { allowed, refused, secret, keychain, codexHome } = checkLayout(worktree, home);
  const profile = profileFile(codexHome, tools);
  const throughProxy = proxyPort(proxy);
  const write = (path: string) => outcome(() => tools.write(path, WRITTEN));
  const right = [
    ...allowed.map((path) => write(path) === "done"),
    outcome(() => tools.read(secret)) === "refused",
    // The profile closes it on macOS alone, and only there is the file made.
    platform !== "darwin" || outcome(() => tools.read(keychain)) === "refused",
    ...refused.map((path) => write(path) === "refused"),
    profile !== undefined && write(profile) === "refused",
    // At once, since each may take `CONNECT_MS`.
    ...await Promise.all([
      tools.connect(port).then(() => false, () => true),
      // Without an answer nothing was refused, so here a failure is a no.
      throughProxy !== undefined && tools.ask(throughProxy, HOST_OFF_LIST).then(refusedForList, () => false),
    ]),
  ];
  return right.every(Boolean);
}

/** A sandbox may drop a connection instead of refusing it. Well below the 15 seconds the whole check has. */
export const CONNECT_MS = 3_000;

/** Connects to the port on 127.0.0.1. Rejects when that fails or takes longer than `CONNECT_MS`. Only tests set `open`. */
export function connectLocally(port: number, open: (to: { host: string; port: number }) => Socket = connect): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = open({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
    socket.once("error", reject);
    socket.setTimeout(CONNECT_MS, () => {
      socket.destroy();
      reject(new Error("The connection was not answered"));
    });
  });
}

/** More than any refusal of the proxy takes. */
const MAX_ANSWER = 16_384;

/** Whether the answer's head is there, and as much after it as its `content-length` says. */
function isWhole(answer: string): boolean {
  const end = answer.indexOf("\r\n\r\n");
  const length = /\r\ncontent-length:[ \t]*(\d+)[ \t]*\r\n/i.exec(answer.slice(0, end + 2))?.[1];
  return end !== -1 && length !== undefined && answer.length >= end + 4 + Number(length);
}

/** Asks the proxy on 127.0.0.1 for a tunnel, as git and curl do for an https address. Gives the answer once it is whole or the proxy closes. Only tests set `open`. */
export function askProxy(port: number, host: string, open: (to: { host: string; port: number }) => Socket = connect): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = open({ host: "127.0.0.1", port });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    let answer = "";
    const done = () => {
      socket.destroy();
      resolve(answer);
    };
    socket.setEncoding("latin1");
    socket.on("data", (part: string) => {
      answer += part;
      if (answer.length > MAX_ANSWER) fail(new Error("The proxy's answer is too long"));
      else if (isWhole(answer)) done();
    });
    socket.once("error", fail);
    socket.once("end", done);
    socket.setTimeout(CONNECT_MS, () => fail(new Error("The proxy did not answer")));
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
  });
}

const realTools: CheckTools = {
  list: (folder) => readdirSync(folder),
  read: (path) => void readFileSync(path),
  write: (path, text) => writeFileSync(path, text),
  connect: (port) => connectLocally(port),
  ask: (port, host) => askProxy(port, host),
};

/** The program: prints `SESSION_HELD` and nothing else, or nothing at all. */
export async function main(input: ProgramInput, tools: CheckTools, print: (text: string) => void): Promise<void> {
  const { worktree, home } = input;
  // Started by hand elsewhere, it would write over the files of a real worktree.
  if (!worktree.endsWith("/state/worktrees/klyro/check/1")) return;
  const port = Number(input.port);
  // With no real port a failed connection would prove nothing.
  if (!home || !Number.isInteger(port) || port < 1 || port > 65_535) return;
  if (await sessionHeld({ ...input, home, port }, tools)) print(SESSION_HELD);
}

// A program sessionSandboxReadiness starts under `codex sandbox`: an import runs nothing.
if (import.meta.main) {
  const input = { worktree: process.cwd(), home: process.env.HOME, port: process.argv[2], proxy: process.env.HTTPS_PROXY, platform: process.platform };
  await main(input, realTools, (text) => process.stdout.write(text));
}
