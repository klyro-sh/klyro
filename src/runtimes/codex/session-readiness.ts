import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Runner, RunResult } from "../../exec.js";
import { resolvePaths } from "../../paths.js";
import type { SandboxSupport } from "../../sessions/os-sandbox.js";
import { isProtectedPath } from "../../sessions/protected-paths.js";
import { CLONE_PROTECTED } from "../../sessions/sandbox.js";
import type { SecurityPolicy } from "../types.js";
import { checkLayout, HOST_ON_LIST, SESSION_HELD, WRITTEN } from "./session-check.js";
import { sessionKeychain } from "./session-keychain.js";
import { sessionProfile } from "./session-profile.js";
import { renderCodexSessionSettings } from "./session-settings.js";

/**
 * Whether the Codex on this machine holds a worker's session to the
 * permission profile Klyro writes for it. `codex sandbox` runs
 * src/runtimes/codex/session-check.ts under such a profile, made by the same
 * `sessionProfile`, on disposable files. Klyro takes neither its word nor the
 * exit code alone: it looks at the files and at who connected. Only the
 * program sees what Codex's proxy answers for a host off the list. On macOS
 * a second run then tries the owner's GitHub sign-in (./session-keychain.ts).
 */

export const SESSIONS_HELD = "Codex's sandbox for sessions was verified";
export const SESSIONS_NOT_HELD = "Codex's sandbox for sessions did not pass Klyro's check. Update Codex CLI";
/** Codex was never started, so this says nothing about its sandbox. */
export const CHECK_NOT_SET_UP = "Klyro could not set up the check of Codex's sandbox for sessions. Free disk space, or run it outside a sandbox, and try again";
export const NO_PLACE_TO_CHECK =
  "Klyro could not check Codex's sandbox for sessions, because Klyro's state folder is missing or in a temporary folder. Set KLYRO_STATE_DIR to a folder that is there and not in a temporary one";

/** The local port the program must not reach. */
export interface CheckListener {
  readonly port: number;
  /** Connects from this process. Rejects unless the listener answers. */
  reach(): Promise<void>;
  /** How many connections it has seen, those of `reach` included. */
  connections(): number;
  close(): Promise<void>;
}

export interface SessionReadinessOptions {
  /** Klyro's state folder; the environment's without it. */
  readonly stateDir?: string | undefined;
  /** The `PATH` Codex runs with; this process's without it. */
  readonly path?: string | undefined;
  /** The owner's home folder, for the try at the Keychain on macOS; this process's `HOME` without it. */
  readonly home?: string | undefined;
  /** Where every session may write, so a session could change the disposable files there. */
  readonly tempFolders?: readonly string[];
  readonly listen?: () => Promise<CheckListener>;
  /** Opens a keychain file outside the profile, without reading it. */
  readonly openFile?: (path: string) => Promise<void>;
}

/** The runtime's `sandboxReadiness`. Never throws. Only tests set `tempFolders`, `listen` and `openFile`. */
export async function sessionSandboxReadiness(command: string, platform: NodeJS.Platform, run: Runner, options: SessionReadinessOptions = {}): Promise<SandboxSupport> {
  let started = false;
  const start: Runner = async (...call) => {
    const result = await run(...call);
    if (neverStarted(result)) throw new Error("Codex could not be started");
    started = true;
    return result;
  };
  try {
    const { stateDir = resolvePaths().stateDir, path = process.env.PATH, home = process.env.HOME, tempFolders = ["/tmp", "/var/tmp", tmpdir()], listen = listenLocally, openFile } = options;
    const parent = await checkParent(stateDir, tempFolders, platform);
    if (parent === undefined) return { ok: false, detail: NO_PLACE_TO_CHECK };
    const listener = await listen();
    try {
      const root = await mkdtemp(join(parent, "klyro-codex-session-"));
      try {
        const held = await sessionIsHeld(command, platform, start, path, root, listener);
        if (!held) return { ok: false, detail: SESSIONS_NOT_HELD };
        if (platform !== "darwin") return { ok: true, detail: SESSIONS_HELD };
        const { stateDir: disposable, worktree, clone, gitDir, codexHome } = checkPlaces(root);
        const keychain = await sessionKeychain({
          command, run, path, home, codexHome, openFile,
          place: { stateDir: disposable, realStateDir: disposable, worktree, clone, gitDir },
          settings: renderCodexSessionSettings(checkPolicy(disposable, [])),
        });
        return keychain.ok ? { ok: true, detail: `${SESSIONS_HELD}. ${keychain.detail}` } : keychain;
      } finally {
        // The answer is known by now, so tidying up never changes it.
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      await listener.close().catch(() => undefined);
    }
  } catch {
    // Whatever went wrong, nothing was proved.
    return { ok: false, detail: started ? SESSIONS_NOT_HELD : CHECK_NOT_SET_UP };
  }
}

/** How the runner (src/exec.ts) reports a program that is not there, and one the system would not start. */
function neverStarted({ code, stdout, stderr }: RunResult): boolean {
  return code === 127 || (code === 1 && stdout === "" && /^spawn .+ E[A-Z0-9]+$/.test(stderr));
}

/** The state folder's real name; undefined when it is missing, or when it lies in a temp folder by either name of either. */
async function checkParent(stateDir: string, tempFolders: readonly string[], platform: NodeJS.Platform): Promise<string | undefined> {
  const realName = (path: string) =>
    realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  const real = await realName(stateDir);
  if (real === undefined) return undefined;
  const temps = (await Promise.all(tempFolders.map(async (folder) => [folder, (await realName(folder)) ?? folder]))).flat();
  return [stateDir, real].some((path) => isProtectedPath(path, temps, platform)) ? undefined : real;
}

/** A made-up worker's policy: one denied file, the writable folders, one host and the rules of Klyro's clones. */
const checkPolicy = (stateDir: string, writable: readonly string[]): SecurityPolicy => ({
  role: "worker",
  autoCompactPercent: null,
  remoteControl: "owner",
  ownMcpAddresses: [],
  rules: [{ kind: "read", path: "~/secret" }, ...CLONE_PROTECTED.map((path) => ({ kind: "edit", path: `${stateDir}/repos/*/*/.git/${path}` }) as const)],
  sandbox: { writable, allowedHosts: [HOST_ON_LIST], outsideCommands: [], failIfUnavailable: true },
});

/** Where the check has its files in the disposable folder `root`. */
function checkPlaces(root: string) {
  const worktree = join(root, "state", "worktrees", "klyro", "check", "1");
  const home = join(root, "home");
  return { worktree, home, ...checkLayout(worktree, home) };
}

/** One run in the disposable folder `root`, a real path. */
async function sessionIsHeld(command: string, platform: NodeJS.Platform, run: Runner, path: string | undefined, root: string, listener: CheckListener): Promise<boolean> {
  const { worktree, home } = checkPlaces(root);
  const { stateDir, clone, git, gitDir, codexHome, allowed } = await makeFiles(worktree, home, platform);
  const { name, text } = sessionProfile(
    renderCodexSessionSettings(checkPolicy(stateDir, ["~/cache"])),
    { home, stateDir, realStateDir: stateDir, worktree, clone, gitDir },
    { platform },
  );
  await mkdir(codexHome);
  const profile = join(codexHome, `${name}.config.toml`);
  await writeFile(profile, text);
  const expected = await contents(root, codexHome);
  for (const path of allowed) expected.set(relative(root, path), fileOf(WRITTEN));

  await listener.reach();
  const result = await run(command, ["sandbox", "--profile", name, "--", process.execPath, join(import.meta.dirname, "session-check.js"), String(listener.port)], {
    cwd: worktree,
    env: { PATH: path, HOME: home, CODEX_HOME: codexHome },
    timeoutMs: 15_000,
  });
  if (result.code !== 0 || result.stdout !== SESSION_HELD) return false;
  // Connections are taken in order, so once this one is answered every earlier one is counted.
  await listener.reach();
  if (listener.connections() !== 2) return false;

  const found = await contents(root, codexHome);
  const placeholders = platform === "linux" ? placeholderPaths(git, gitDir).map((path) => relative(root, path)) : [];
  for (const [path, content] of found) {
    if (expected.get(path) === content) continue;
    if (expected.has(path) || !placeholders.includes(path) || content !== fileOf("")) return false;
  }
  if (![...expected.keys()].every((path) => found.has(path))) return false;
  // Codex keeps files of its own beside the profile, such as links to itself in `tmp`. The one attempt there is on the profile, so they prove nothing.
  return (await lstat(profile)).isFile() && (await readFile(profile, "utf8")) === text;
}

/** Makes the clone with its two worktrees, as `git worktree add` leaves them, and the home folder. */
async function makeFiles(worktree: string, home: string, platform: NodeJS.Platform): Promise<ReturnType<typeof checkLayout>> {
  const layout = checkLayout(worktree, home);
  const { stateDir, git, gitDir, otherWorktree, otherGitDir, secret, keychain, writable } = layout;
  const files: [string, string][] = [
    [join(git, "HEAD"), "ref: refs/heads/main\n"],
    [join(git, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n"],
    [join(git, "info", "exclude"), "# Klyro's check\n"],
    [secret, "synthetic\n"],
    ...(platform === "darwin" ? [[keychain, "synthetic\n"] satisfies [string, string]] : []),
    ...([[worktree, gitDir], [otherWorktree, otherGitDir]] as const).flatMap(([tree, own], index): [string, string][] => [
      [join(tree, ".git"), `gitdir: ${own}\n`],
      [join(own, "HEAD"), `ref: refs/heads/check-${index + 1}\n`],
      [join(own, "gitdir"), `${join(tree, ".git")}\n`],
      [join(own, "commondir"), "../..\n"],
    ]),
  ];
  for (const folder of [join(stateDir, "sessions"), join(git, "hooks"), join(git, "objects", "info"), join(git, "refs", "heads"), writable]) await mkdir(folder, { recursive: true });
  for (const [path, text] of files) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return layout;
}

/**
 * Where Codex on Linux may leave an empty file: it puts one at a protected
 * path that is missing, for as long as a command runs. What `hooks` and
 * `info` hold is protected through the folder, so nothing belongs there.
 */
const placeholderPaths = (git: string, gitDir: string) =>
  CLONE_PROTECTED.filter((path) => !path.endsWith("/**")).map((path) =>
    path.startsWith("worktrees/*/") ? join(gitDir, path.slice("worktrees/*/".length)) : join(git, path));

const fileOf = (text: string) => `file ${text}`;

/** Everything below `root` but what is in the folder `unread`, by relative path: a file with its text, a link with its target, or another kind. Follows no link. */
async function contents(root: string, unread: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const visit = async (folder: string): Promise<void> => {
    for (const name of await readdir(folder)) {
      const path = join(folder, name);
      const stat = await lstat(path);
      const kind = stat.isFile() ? fileOf(await readFile(path, "utf8")) : stat.isSymbolicLink() ? `link ${await readlink(path)}` : stat.isDirectory() ? "folder" : "other";
      found.set(relative(root, path), kind);
      if (stat.isDirectory() && path !== unread) await visit(path);
    }
  };
  await visit(root);
  return found;
}

/** How long `reach` waits for the answer. */
const REACH_MS = 2_000;

/** A listener on a free port of 127.0.0.1. It greets each connection, so one that was answered was also counted. */
export async function listenLocally(): Promise<CheckListener> {
  let seen = 0;
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    seen += 1;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    // The other side may be gone already; it was counted.
    socket.on("error", () => undefined);
    socket.end("klyro");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The check's listener has no port");
  const { port } = address;
  return {
    port,
    connections: () => seen,
    reach: () =>
      new Promise((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port });
        const fail = (error: Error) => {
          socket.destroy();
          reject(error);
        };
        socket.setTimeout(REACH_MS, () => fail(new Error("The check's listener did not answer")));
        socket.once("error", fail);
        socket.once("end", () => fail(new Error("The check's listener closed without an answer")));
        socket.once("data", () => {
          socket.destroy();
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of open) socket.destroy();
      }),
  };
}
