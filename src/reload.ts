import { type ChildProcess, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Loaded by bin.ts before the rest of the CLI, so it imports only node's own
 * modules: it must work while `klyro update` has dist/ or node_modules/ half
 * swapped. For the same reason it spawns the rerun itself and not through the
 * Runner (src/exec.ts), which would load more of dist/ and captures output.
 */

/** Set on the rerun, so a command reruns at most once. */
export const RELOADED_ENV = "KLYRO_RELOADED";
/** Where `klyro update` keeps the replaced dist/ and node_modules/ while it swaps the new ones in; it exists only then. */
export const SWAP_DIR = ".klyro-previous";
/** How long a command waits for a swap to finish before it reruns anyway. */
export const SWAP_WAIT_MS = 30_000;
export const SWAP_POLL_MS = 250;

export interface ReloadDeps {
  readonly env: NodeJS.ProcessEnv;
  /** Whether `klyro update` is swapping the build in right now. */
  readonly swapping: () => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Runs this same command again in a new process, with `env`; resolves to its exit code. */
  readonly rerun: (env: NodeJS.ProcessEnv) => Promise<number>;
}

export type Loaded<T> = { readonly module: T } | { readonly exitCode: number };

/**
 * Whether `error` is node failing to find a module or package while it loads
 * one: what a process sees when `klyro update` renames dist/ or node_modules/
 * while it is still reading them (friction F-c6840c, F-128f09, F-8cf62b).
 */
export function isMissingModule(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND";
}

/**
 * Imports the CLI's code with `load`. When a module is missing, nothing of the
 * failed module graph has run yet, so it is safe to start over: it waits until
 * any update swap is done (at most SWAP_WAIT_MS), then runs the same command
 * once more in a new process, which loads the whole new build. Any other
 * error, and a missing module on the rerun itself, is thrown as before.
 */
export async function importOrRerun<T>(load: () => Promise<T>, deps: ReloadDeps): Promise<Loaded<T>> {
  try {
    return { module: await load() };
  } catch (error) {
    if (!isMissingModule(error) || deps.env[RELOADED_ENV] === "1") throw error;
  }
  for (let waited = 0; waited < SWAP_WAIT_MS && (await deps.swapping()); waited += SWAP_POLL_MS) {
    await deps.sleep(SWAP_POLL_MS);
  }
  return { exitCode: await deps.rerun({ ...deps.env, [RELOADED_ENV]: "1" }) };
}

/**
 * The rerun's exit code, once it ends. A scheduler may stop only this process,
 * so SIGTERM and SIGHUP are passed on: the rerun never outlives the job. A
 * terminal sends Ctrl-C to both, so SIGINT is only outlived here: passed on
 * too, the rerun would get it twice and die in the middle of its own cleanup.
 */
export function exitOf(child: Pick<ChildProcess, "kill"> & Pick<NodeJS.EventEmitter, "on">, self: Pick<NodeJS.EventEmitter, "on" | "off"> = process): Promise<number> {
  const forward = (signal: NodeJS.Signals) => void child.kill(signal);
  const ignore = () => undefined;
  self.on("SIGTERM", forward).on("SIGHUP", forward).on("SIGINT", ignore);
  return new Promise<number>((resolve) => {
    child.on("error", () => resolve(1));
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve(code ?? 128 + (signal !== null ? (constants.signals[signal] ?? 0) : 0)));
  }).finally(() => self.off("SIGTERM", forward).off("SIGHUP", forward).off("SIGINT", ignore));
}

/** The real dependencies: the clone is two folders up from dist/reload.js. */
export function processReloadDeps(): ReloadDeps {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  return {
    env: process.env,
    swapping: () => stat(join(root, SWAP_DIR)).then(
      () => true,
      () => false,
    ),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    rerun: (env) => exitOf(spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit", env })),
  };
}
