import { lstat, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { type Clock, systemClock } from "../clock.js";
import { type KlyroConfig, loadConfig, RUNTIME_ID } from "../config.js";
import { type ContextDeps, sessionRegistry } from "../context.js";
import { callingSession, type CallingSession, type HelperDeps, helperPaths, MAX_HELPER_PROMPT_BYTES, readOnlyHelper, runHelperAgent } from "../helper.js";
import { type HelperRun, helperRunsFile, recordHelperRun } from "../helper-runs.js";
import type { InstallDeps } from "../install.js";
import { isInside } from "../paths-inside.js";
import { pluginDir } from "../plugin/hooks.js";
import { Refusal } from "../refusal.js";
import { HELPER_FILES_DIR } from "../roles.js";
import { helperRuntime } from "../runtimes/catalog.js";
import { protectedReadPathsFor, readNamedFile } from "../sessions/protected-paths.js";
import { safeText } from "../text.js";

/** `runHelperAgent`'s deps, with the config read only once the folders are checked, and the process's own ends. */
export interface HelperCommandDeps extends Omit<HelperDeps, "config" | "signal"> {
  readonly config: () => Promise<KlyroConfig>;
  /** Times the run for its record. */
  readonly clock: Pick<Clock, "now">;
  /** Standard input; `read` returns at most `maxBytes` and reads no further. */
  readonly stdin: { readonly isTTY: boolean; read(maxBytes: number): Promise<Buffer> };
  /** Calls `handler` on SIGTERM and SIGINT until the function it returns is called. */
  readonly onSignal: (handler: () => void) => () => void;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly exit: (code: number) => void;
}

/** `klyro helper`'s deps from this process. The home folder is the account's, never `$HOME`, and read only when the command runs. */
export function helperCommandDeps(deps: ContextDeps & Pick<HelperCommandDeps, "out">, { bin, node }: Pick<InstallDeps, "bin" | "node">): HelperCommandDeps {
  const { stateDir, configDir, configFile } = deps.paths;
  let reading = false;
  return {
    run: deps.run,
    config: async () => (await loadConfig(configFile)).config,
    clock: deps.clock ?? systemClock,
    env: deps.env,
    get home() {
      return userInfo().homedir;
    },
    stateDir,
    configDir,
    pluginDir: deps.pluginDir ?? pluginDir(),
    bin,
    node,
    cwd: () => deps.cwd ?? process.cwd(),
    sessions: sessionRegistry(deps.paths),
    stdin: {
      get isTTY() {
        return process.stdin.isTTY === true;
      },
      read: async (maxBytes) => {
        reading = true;
        const chunks: Buffer[] = [];
        let length = 0;
        // Leaving the loop closes standard input, so an endless one is not read further.
        for await (const chunk of process.stdin) {
          chunks.push(chunk as Buffer);
          length += (chunk as Buffer).length;
          if (length >= maxBytes) break;
        }
        return Buffer.concat(chunks).subarray(0, maxBytes);
      },
    },
    onSignal: (handler) => {
      process.on("SIGTERM", handler);
      process.on("SIGINT", handler);
      return () => {
        process.off("SIGTERM", handler);
        process.off("SIGINT", handler);
      };
    },
    out: deps.out,
    err: (text) => process.stderr.write(text),
    exit: (code) => {
      process.exitCode = code;
      // After a signal the read may still wait on standard input, which would keep the process alive.
      if (reading) process.stdin.destroy();
    },
  };
}

/** `klyro helper <name>`: runs a read-only helper agent as its own process and prints its reply (SPEC "Helper agents on another runtime"). */
export function registerHelperCommand(program: Command, deps: HelperCommandDeps): void {
  program
    .command("helper <name>")
    .description("Run a read-only helper agent as its own process, from inside a Klyro session, and print its reply")
    .option("--runtime <id>", "the runtime to run it on; without it, the one sessions.agentRuntimes.<name> binds the helper to, else the calling session's. A worker's helper runs on no other")
    .option("--file <path>", "a file in the session's folder with the prompt; without it, the prompt is read from standard input. A worker always names a file in its worktree, and runs klyro helper <name> --file <path> as its own command, with no pipe or redirect")
    .action(async (name: string, options: { runtime?: string; file?: string }) => {
      const stop = new AbortController();
      const { signal } = stop;
      const stopped = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Refusal(`${name} was stopped`)), { once: true });
      });
      stopped.catch(() => undefined);
      const removeHandler = deps.onSignal(() => stop.abort());
      try {
        // A signal ends the wait for the prompt too. The runner sees the same signal and kills the helper.
        const result = await Promise.race([runCommand(deps, name, options, signal), stopped]);
        if (!result.ok) throw new Refusal(`${name} failed: ${result.error}`);
        deps.out(result.reply);
        deps.exit(0);
      } catch (error) {
        deps.err(`klyro helper: ${safeText(error instanceof Error ? error.message : String(error))}\n`);
        deps.exit(1);
      } finally {
        removeHandler();
      }
    });
}

async function runCommand(deps: HelperCommandDeps, name: string, options: { runtime?: string; file?: string }, signal: AbortSignal): ReturnType<typeof runHelperAgent> {
  const trusted = helperPaths(deps.env, deps.home);
  if (resolve(deps.stateDir) !== trusted.stateDir) throw new Refusal(`Klyro's state folder is ${deps.stateDir}, not ${trusted.stateDir}`);
  if (resolve(deps.configDir) !== trusted.configDir) throw new Refusal(`Klyro's config folder is ${deps.configDir}, not ${trusted.configDir}`);
  // Both are checked before the prompt is read, and once: the run uses the same record.
  const helper = await readOnlyHelper(deps, name);
  const session = await callingSession(deps, name);
  const prompt = options.file !== undefined ? await promptFile(deps, session, options.file) : await promptInput(deps);
  const config = await deps.config();
  const runtime = options.runtime ?? helperRuntime(config, name, session.record.role);
  const at = deps.clock.now();
  const record = (result: HelperRun["result"]) => recordRun(deps, session, { at, helper: name, runtime, result });
  let result: Awaited<ReturnType<typeof runHelperAgent>>;
  try {
    result = await runHelperAgent({ ...deps, config, signal }, { helper, session, runtime, prompt });
  } catch (error) {
    // runHelperAgent throws only with nothing started. After a signal that is no refusal, so it leaves no record.
    if (!signal.aborted) await record("refused");
    throw error;
  }
  await record(result.ok ? "ok" : signal.aborted ? "stopped" : "failed");
  return result;
}

/** Records the run for the owner's reports. A record that cannot be written costs one line on standard error, never the reply. */
async function recordRun(deps: HelperCommandDeps, { record }: CallingSession, run: Pick<HelperRun, "at" | "runtime" | "result"> & { readonly helper: string }): Promise<void> {
  if (!RUNTIME_ID.test(run.runtime)) return;
  try {
    await recordHelperRun(deps.stateDir, { ...run, ms: Math.max(0, deps.clock.now() - run.at), session: record.name, role: record.role, ref: record.ref });
  } catch (error) {
    deps.err(`klyro helper: this run is not recorded in ${safeText(helperRunsFile(deps.stateDir))}: ${safeText((error as Error).message)}\n`);
  }
}

/** `--file`: only inside the session's recorded folder, since its text goes to a model provider. */
async function promptFile(deps: HelperCommandDeps, session: CallingSession, file: string): Promise<string> {
  const folder = await realpath(session.record.cwd);
  const path = resolve(deps.cwd(), file);
  const list = await protectedReadPathsFor({ stateDir: deps.stateDir, configDir: deps.configDir, home: deps.home });
  const read = (from: string) =>
    readNamedFile(from, list, {
      command: "klyro helper",
      owns: "files in the session's folder",
      maxBytes: MAX_HELPER_PROMPT_BYTES,
      limit: `${MAX_HELPER_PROMPT_BYTES} bytes`,
      expects: "a prompt up to that size",
      refuse: (real) => (isInside(folder, real) ? undefined : new Refusal(`${from} is outside the session's folder ${session.record.cwd}; klyro helper reads only a file inside it`)),
    });
  const files = join(folder, HELPER_FILES_DIR);
  const real = (of: string) => realpath(of).catch(() => of);
  if (isInside(await real(files), await real(path))) await requireIgnored(files, read);
  return read(path);
}

/**
 * Refuses while the folder of the helpers' files has no `.gitignore` of `*`:
 * git would add the prompts and briefs in it to the session's PR. Git follows
 * no linked `.gitignore`, and a space or tab before the `*` is part of the
 * pattern, so neither counts. The folder may be no link either: git would add
 * the link, and the files where it leads.
 */
async function requireIgnored(files: string, read: (path: string) => Promise<string>): Promise<void> {
  const ignore = join(files, ".gitignore");
  const isLink = (path: string) => lstat(path).then((s) => s.isSymbolicLink(), () => false);
  const linked = (await isLink(files)) ? files : (await isLink(ignore)) ? ignore : undefined;
  const why = linked !== undefined ? `${linked} is a link` : await read(ignore).then((text) => (/^\*(\r?\n)*$/.test(text) ? undefined : `${ignore} holds something else`), (error: unknown) => (error as Error).message);
  if (why !== undefined) throw new Refusal(`write a .gitignore that holds only * in ${HELPER_FILES_DIR}/ first, so git never adds the files there (${why})`);
}

async function promptInput(deps: HelperCommandDeps): Promise<string> {
  if (deps.stdin.isTTY) throw new Refusal("no prompt: give --file <path>, or pipe the prompt to standard input");
  const input = await deps.stdin.read(MAX_HELPER_PROMPT_BYTES + 1);
  if (input.length > MAX_HELPER_PROMPT_BYTES) throw new Refusal(`the prompt on standard input is over ${MAX_HELPER_PROMPT_BYTES} bytes`);
  return input.toString("utf8");
}
