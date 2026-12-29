import { lstat } from "node:fs/promises";
import type { z } from "zod";
import { isNotFound, readTail } from "./fsutil.js";

/** The most the reports read, from the file's end, so the newest runs are always read. */
const RUNS_READ_BYTES = 4 * 1024 * 1024;
const DAY = 24 * 60 * 60_000;

/**
 * The lines of a run record that `schema` takes and whose `at` is in the
 * `days` days up to `now`, from the file's last part and in file order. Only
 * a missing file means none: anything else that cannot be read is an error
 * that names the file.
 */
export async function readRunLines<Run extends { readonly at: number }>(file: string, schema: z.ZodType<Run>, now: number, days: number): Promise<Run[]> {
  let text: string;
  try {
    // readTail gives no text for a folder or a FIFO, which would read as no runs.
    if (!(await lstat(file)).isFile()) throw new Error("it is not a regular file");
    text = await readTail(file, RUNS_READ_BYTES);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw new Error(`${file} cannot be read: ${(error as Error).message}`);
  }
  const runs: Run[] = [];
  for (const line of text.split("\n")) {
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data.at >= now - days * DAY && parsed.data.at <= now) runs.push(parsed.data);
    } catch {
      // An empty or torn line: skip it.
    }
  }
  return runs;
}
