import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { type Clock, systemClock } from "../../clock.js";
import { type KeyRelay, startKeyRelay } from "../../key-relay/relay.js";
import { PROGRAM_NOT_STARTED, runSandboxedWithServer, SANDBOX_NOT_FOUND, type SandboxedRun, SERVER_FAILED, SERVER_RUN_FAILURES } from "../../platform/process-sandbox.js";
import { withRunFolder } from "../../run-folder.js";
import { safeText } from "../../text.js";
import type { AskResult } from "../types.js";
import { openCodeReply } from "./events.js";
import { openCodeLaunch, type OpenCodeLaunchInput, openCodeTools } from "./launch.js";
import { saysSandboxMissing } from "./sandbox-missing.js";

/**
 * One OpenCode run, from the prompt to the answer (SPEC.md "OpenCode"): the
 * key relay outside the sandbox, OpenCode's server and the run that asks it
 * inside. An ask and a helper's run of the `opencode` runtime (./index.ts)
 * start it. No real OpenCode has run it.
 *
 * What differs between macOS and Linux here (the managed paths, the relay's
 * address, the ports) is about OpenCode, so it stays in this file and not in
 * src/platform/.
 */

export interface OpenCodeRunInput extends Pick<OpenCodeLaunchInput, "api" | "model" | "system"> {
  /** The absolute path of OpenCode's own program file. The caller has checked its version. */
  readonly command: string;
  /** The owner's API key. Only the relay gets it. */
  readonly key: string;
  readonly prompt: string;
  /** Null for an answer without tools, or the folder the model may read, the program file `rg` and the libraries the sandbox must open for it, all absolute paths. */
  readonly read: (NonNullable<OpenCodeLaunchInput["read"]> & { readonly libraries: readonly string[] }) | null;
  /** Where the sandbox's own program is looked for: a `PATH` without the folders a session can write, "" when nothing is left. */
  readonly path: string;
  /** Klyro's state folder, where the run's folder is made. */
  readonly stateDir: string;
  /** For everything from the call to the answer. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** What a test replaces. */
export interface OpenCodeRunDeps {
  readonly startRelay?: typeof startKeyRelay;
  readonly runSandbox?: typeof runSandboxedWithServer;
  readonly freePort?: () => Promise<number>;
  readonly clock?: Pick<Clock, "now">;
  readonly platform?: NodeJS.Platform;
  readonly managedPaths?: (platform: System) => readonly string[];
}

type System = "darwin" | "linux";

const READY_MS = 60_000;
/** The output holds every file the model read. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** In the empty network of the Linux sandbox any two numbers are free. */
const LINUX_PORTS = { relay: 4_101, own: 4_102 };

const failed = (error: string): AskResult => ({ ok: false, error });
const seconds = (ms: number) => `${ms / 1000} s`;

/**
 * Answers one prompt with OpenCode, and leaves no folder, process or listener
 * behind. Never rejects. An error is in Klyro's own words and never holds the
 * key, the relay's token, the server's password, a prompt or OpenCode's
 * `stderr`.
 */
export async function runOpenCode(input: OpenCodeRunInput, deps: OpenCodeRunDeps = {}): Promise<AskResult> {
  const { signal } = input;
  const { clock = systemClock, platform = process.platform, managedPaths = openCodeManagedPaths } = deps;
  const deadline = clock.now() + input.timeoutMs;
  try {
    signal?.throwIfAborted();
    if (platform !== "darwin" && platform !== "linux") throw new Error(`Klyro has no sandbox for ${platform}`);
    if (input.prompt.trim() === "") throw new Error("the prompt is empty");
    await refuseManaged(() => managedPaths(platform));
    const command = await realPathOf(input.command);
    const read =
      input.read === null
        ? null
        : { folder: await realPathOf(input.read.folder), ripgrep: await realPathOf(input.read.ripgrep), libraries: await Promise.all(input.read.libraries.map(realPathOf)) };
    return await withRunFolder(input.stateDir, "opencode", (folder) => runIn(folder, { ...input, command, read }, { ...deps, clock, platform }, deadline));
  } catch (error) {
    // Whatever was thrown, the sandbox's run did not begin, or the signal had aborted by its end.
    if (signal?.aborted === true) return failed("OpenCode was stopped");
    return failed(`OpenCode was not started: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The run in its own folder, with real paths. Throws when it could not start or was stopped. */
async function runIn(
  folder: string,
  { command, api, key, model, system, prompt, read, path, timeoutMs, signal }: OpenCodeRunInput,
  { startRelay = startKeyRelay, runSandbox = runSandboxedWithServer, freePort = findFreePort, clock, platform }: OpenCodeRunDeps & { readonly clock: Pick<Clock, "now">; readonly platform: System },
  deadline: number,
): Promise<AskResult> {
  // Directly in the run folder, so in no folder OpenCode can write.
  const socket = join(folder, "relay.sock");
  const relay = await startRelay({ provider: api, key, model, listen: platform === "darwin" ? { port: 0 } : { socket } });
  try {
    const ports = platform === "darwin" ? await macPorts(relay, freePort) : LINUX_PORTS;
    const password = randomBytes(32).toString("base64url");
    // The libraries are the sandbox's business alone.
    const launchRead = read === null ? null : { folder: read.folder, ripgrep: read.ripgrep };
    const launch = openCodeLaunch({ base: folder, port: ports.own, password, relay: { port: ports.relay, basePath: relay.basePath }, api, model, system, read: launchRead });
    for (const path of launch.folders) await mkdir(path, { mode: 0o700 });
    await writeFile(launch.configFile.path, launch.configFile.content, { mode: 0o600, flag: "wx" });

    signal?.throwIfAborted();
    const left = deadline - clock.now();
    if (left <= 0) throw new Error(`the time limit of ${seconds(timeoutMs)} passed before it could start`);
    const run = await runSandbox(
      {
        read: [launch.configFile.path, ...(read === null ? [] : [read.folder])],
        write: launch.folders,
        // Klyro's Node starts the server and the run inside: runSandboxedWithServer refuses a policy without it.
        execute: [command, process.execPath, ...(read === null ? [] : [read.ripgrep, ...read.libraries])],
        services: [{ port: ports.relay, socket }],
        ownPort: ports.own,
      },
      {
        program: command,
        args: launch.runArgs,
        cwd: launch.startFolder,
        env: launch.env,
        input: prompt,
        timeoutMs: left,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(signal === undefined ? {} : { signal }),
      },
      { program: command, args: launch.serveArgs, readyLine: `server listening on http://127.0.0.1:${ports.own}`, readyMs: READY_MS },
      { path },
    );
    // Before the relay closes: an abort from here on changes nothing.
    signal?.throwIfAborted();
    return resultOf(run, timeoutMs, openCodeTools(read));
  } finally {
    // What the run gave matters more than a failed close.
    await relay.close().catch(() => undefined);
  }
}

/** What the sandbox's run means. `stderr` is only compared with Klyro's own texts, since it can hold the provider's or the model's. */
function resultOf(run: SandboxedRun, timeoutMs: number, tools: readonly string[]): AskResult {
  if (run.timedOut) return failed(`OpenCode took longer than ${seconds(timeoutMs)}`);
  const reason = sandboxFailure(run);
  return reason === undefined ? openCodeReply(run, tools) : failed(`OpenCode gave no answer: ${reason}`);
}

function sandboxFailure({ code, stderr }: SandboxedRun): string | undefined {
  const reason = Object.values(SERVER_RUN_FAILURES).find((why) => `\n${stderr}`.endsWith(`\nKlyro: ${why}\n`));
  if (reason !== undefined && (code === SERVER_FAILED || code === PROGRAM_NOT_STARTED)) return reason;
  return code === SANDBOX_NOT_FOUND && saysSandboxMissing(stderr) ? "the sandbox's own program was not found" : undefined;
}

/**
 * Where OpenCode looks for a configuration of the whole system, which it puts
 * above every other and which nothing turns off. As OpenCode does, it leaves
 * out the user's own list when the name could lead elsewhere. Throws when the
 * system does not know the user.
 */
export function openCodeManagedPaths(platform: System, userName: () => string = () => userInfo().username): readonly string[] {
  if (platform === "linux") return ["/etc/opencode"];
  const preferences = "/Library/Managed Preferences";
  const list = "ai.opencode.managed.plist";
  const user = userName();
  const usable = !["", ".", ".."].includes(user) && !user.includes("/");
  return ["/Library/Application Support/opencode", `${preferences}/${list}`, ...(usable ? [`${preferences}/${user}/${list}`] : [])];
}

/** Throws when a managed configuration exists, whose rules the run would not see or would change it, or when Klyro cannot tell. It reads none. */
export async function refuseManaged(managedPaths: () => readonly string[]): Promise<void> {
  const unclear = (cause: unknown) => new Error("Klyro cannot tell whether a managed configuration of OpenCode exists", { cause });
  let paths: readonly string[];
  try {
    paths = managedPaths();
  } catch (error) {
    throw unclear(error);
  }
  for (const path of paths) {
    const there = await lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw unclear(error);
      },
    );
    if (there) throw new Error(`${safeText(path)} holds a managed configuration of OpenCode, which Klyro cannot turn off`);
  }
}

/** The path with its links resolved, since OpenCode compares paths as text. */
async function realPathOf(path: string): Promise<string> {
  return realpath(path).catch((cause: unknown) => {
    throw new Error(`${safeText(path)} does not exist or cannot be opened`, { cause });
  });
}

/** The relay listens already, so the free port is another one. Another program can still take it before OpenCode does. */
async function macPorts(relay: KeyRelay, freePort: () => Promise<number>): Promise<{ readonly relay: number; readonly own: number }> {
  if (relay.port === undefined) throw new Error("the key relay gave no port");
  return { relay: relay.port, own: await freePort() };
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("the system gave no free port"))));
    });
  });
}
