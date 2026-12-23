import { join } from "node:path";
import { z } from "zod";
import { RUNTIME_ID } from "./config.js";
import { appendPrivateLine, readTail } from "./fsutil.js";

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

/** Appends one start (appendPrivateLine). */
export function recordSessionRuntime(stateDir: string, start: SessionStart): Promise<void> {
  return appendPrivateLine(sessionRuntimesFile(stateDir), JSON.stringify({ at: start.at, cwd: start.cwd, runtime: start.runtime }));
}

/** The valid starts in the file's last part, in file order; none when it is not a regular file that can be read. */
export async function readSessionRuntimes(stateDir: string): Promise<SessionStart[]> {
  const starts: SessionStart[] = [];
  for (const line of (await readTail(sessionRuntimesFile(stateDir), SESSION_RUNTIMES_READ_BYTES).catch(() => "")).split("\n")) {
    try {
      const parsed = startSchema.safeParse(JSON.parse(line));
      if (parsed.success) starts.push(parsed.data);
    } catch {
      // An empty or torn line: skip it.
    }
  }
  return starts;
}
