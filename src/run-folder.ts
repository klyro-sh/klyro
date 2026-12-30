import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";

/** Who a short-lived folder is for; its name starts with this. */
export type RunFolderName = "pi" | "claude-ask" | "draft-check" | "release" | "verify" | "codex-ask" | "codex-probe" | "codex-local" | "codex-check" | "codex-session" | "opencode" | "sbom";

/** The folder could not be made, so `use` never ran. */
export class RunFolderError extends Error {
  constructor(cause: unknown) {
    super(`Klyro could not make a folder of its own in its state folder: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "RunFolderError";
  }
}

/**
 * Runs `use` with the real path of a new folder in `<state>/run` that only the
 * owner can open, and removes the folder afterwards. Throws RunFolderError
 * when it cannot be made; an error of `use` comes through as it is.
 */
export async function withRunFolder<T>(stateDir: string, name: RunFolderName, use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await makeFolder(join(stateDir, "run"), name).catch((error: unknown) => {
    throw new RunFolderError(error);
  });
  try {
    return await use(dir);
  } finally {
    // What `use` gave or threw matters more than a folder left behind. A program that was just stopped may still write there.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

async function makeFolder(parent: string, name: RunFolderName): Promise<string> {
  // ensurePrivateDir follows a link and would change the mode of its target.
  const there = await lstat(parent).catch((error: unknown) => {
    if (isNotFound(error)) return undefined;
    throw error;
  });
  if (there !== undefined && !there.isDirectory()) throw new Error(`${parent} is not a folder`);
  await ensurePrivateDir(parent);
  // mkdtemp makes the folder with mode 0700.
  return mkdtemp(join(await realpath(parent), `${name}-`));
}
