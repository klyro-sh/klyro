import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * The suites that start a real HTTP server, which the worker sandbox refuses
 * to bind. `./zuke proof` (build.ts) leaves them out; `./zuke test` and CI
 * still run them. Not a test file itself: it only names the list.
 */
export const LOCAL_PORT_SUITES_FILE = join(import.meta.dirname, "local-port-suites.json");

const suitesSchema = z.array(z.string().min(1));

/** Reads test/local-port-suites.json: the listed suites, or an error that says what to fix. */
export async function readLocalPortSuites(): Promise<string[]> {
  const text = await readFile(LOCAL_PORT_SUITES_FILE, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = suitesSchema.safeParse(raw);
  if (!parsed.success) throw new Error("test/local-port-suites.json must be a JSON array of test file paths");
  return parsed.data;
}

/** The vitest arguments that leave the listed suites out: one `--exclude` per suite. */
export function proofExcludeArgs(suites: readonly string[]): string[] {
  return suites.flatMap((f) => ["--exclude", f]);
}
