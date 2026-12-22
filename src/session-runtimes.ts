import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RUNTIME_ID } from "./config.js";
import { PRIVATE_FILE_MODE } from "./fsutil.js";

/**
 * `<state>/session-runtimes.jsonl`: which runtime each fresh session start
 * used, for the cost reports only (klyro-sh/klyro#386). A session can write to
 * it too, so nothing in it is trusted: a wrong line only mislabels a row.
 */
export function sessionRuntimesFile(stateDir: string): string {
  return join(stateDir, "session-runtimes.jsonl");
}

/** The most the reports read, from the file's end, so the newest sessions are always read. */
export const SESSION_RUNTIMES_READ_BYTES = 4 * 1024 * 1024;

const startSchema = z.object({ at: z.number(), cwd: z.string(), runtime: z.string().regex(RUNTIME_ID) });

export type SessionStart = Readonly<z.infer<typeof startSchema>>;

/**
 * Appends one start. It never follows a symlink and never blocks on a FIFO;
 * anything but a regular file in the file's place is an error, and nothing is
 * written.
 */
export async function recordSessionRuntime(stateDir: string, start: SessionStart): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(sessionRuntimesFile(stateDir), flags, PRIVATE_FILE_MODE);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("it is not a regular file");
    await handle.writeFile(`${JSON.stringify({ at: start.at, cwd: start.cwd, runtime: start.runtime })}\n`);
  } finally {
    await handle.close();
  }
}

/** The valid starts in the file's last part, in file order; none when it is not a regular file that can be read. */
export async function readSessionRuntimes(stateDir: string): Promise<SessionStart[]> {
  const starts: SessionStart[] = [];
  for (const line of (await readTail(sessionRuntimesFile(stateDir)).catch(() => "")).split("\n")) {
    try {
      const parsed = startSchema.safeParse(JSON.parse(line));
      if (parsed.success) starts.push(parsed.data);
    } catch {
      // An empty or torn line: skip it.
    }
  }
  return starts;
}

async function readTail(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "";
    const length = Math.min(info.size, SESSION_RUNTIMES_READ_BYTES);
    const start = info.size - length;
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const text = buffer.subarray(0, got).toString("utf8");
    // Unless the file's start was read, the first line may be cut.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
}
