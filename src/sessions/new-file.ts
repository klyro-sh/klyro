import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Refusal } from "../refusal.js";
import { codeOf } from "./safe-read.js";

/**
 * A new file in a worker's worktree, written outside its sandbox with bytes
 * other people may have made: never over a file, never through a symlink the
 * worker put there.
 */

/** The two file calls; tests pass ones that fail. */
export interface NewFiles {
  /** Makes a new file, never following or replacing what is there: EEXIST when the name is taken. */
  create(path: string): Promise<{ /** Adds the bytes at the file's end. */ write(bytes: Uint8Array): Promise<void>; close(): Promise<void> }>;
  remove(path: string): Promise<void>;
}

const nodeNewFiles: NewFiles = {
  create: async (path) => {
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    return { write: (bytes) => handle.writeFile(bytes), close: () => handle.close() };
  },
  remove: (path) => unlink(path),
};

/** Writes the pieces, in order, to the new file `name` in `folder`, a real path; one that could not be written whole is removed. */
export async function saveNewFile(folder: string, name: string, pieces: readonly Uint8Array[], files: NewFiles = nodeNewFiles): Promise<void> {
  const path = join(folder, name);
  let file: Awaited<ReturnType<NewFiles["create"]>>;
  try {
    file = await files.create(path);
  } catch (error) {
    const code = codeOf(error);
    if (code === "EEXIST" || code === "ELOOP") throw new Refusal(`${name} is already in this worktree, so nothing was written; delete it, then run this command again`);
    throw new Error(`${name} could not be made (${code})`);
  }
  try {
    try {
      for (const piece of pieces) await file.write(piece);
    } finally {
      await file.close();
    }
  } catch (error) {
    const left = await files.remove(path).then(
      () => "it was removed",
      () => "it could not be removed: delete it",
    );
    throw new Error(`${name} could not be written whole (${codeOf(error)}), and ${left}`);
  }
}
