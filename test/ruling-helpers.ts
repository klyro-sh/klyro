import { readFile } from "node:fs/promises";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import { memoryFile } from "../src/memory.js";
import type { KlyroPaths } from "../src/paths.js";
import { fakeRunner } from "./helpers.js";

/** Shared by the owner-ruling suites, with a server (test/remote-full.test.ts) and without (test/remote-rulings.test.ts). */

/**
 * The four Memory requests an owner ruling needs a passkey for, by handler and
 * by path. `id` names the stored ruling to retire; `assertion` goes with the
 * new ruling, and the retirement has none.
 */
export const rulingRequests = (id: string, assertion: unknown) =>
  [
    { route: "postMemoryRulingChallenge", path: "/api/v1/memory/ruling/challenge", body: { repo: "o/r", text: "A new ruling" } },
    { route: "postMemoryRuling", path: "/api/v1/memory/ruling", body: { repo: "o/r", id: "M-0000aa", text: "A new ruling", at: "2026-12-10T12:00:00.000Z", assertion } },
    { route: "postMemoryForgetChallenge", path: "/api/v1/memory/forget/challenge", body: { repo: "o/r", id, reason: "stale" } },
    { route: "postMemoryForget", path: "/api/v1/memory/forget", body: { repo: "o/r", id, reason: "stale" } },
  ] as const;

/** One run of the CLI: what it printed, and whether it set a failing exit code. Throws where `klyro` prints an error. */
export async function runCli(paths: KlyroPaths, clock: Clock, args: readonly string[]): Promise<{ out: string; failed: boolean }> {
  let out = "";
  let failed = false;
  const program = buildProgram({ env: {}, paths, clock, run: fakeRunner(() => undefined).run, out: (text) => void (out += text), fail: () => void (failed = true), interactive: async () => 0 });
  program.exitOverride();
  await program.parseAsync(["node", "klyro", ...args]);
  return { out, failed };
}

/** The memory file of `o/r` as it is on disk, to show that a refused request wrote nothing. */
export const savedMemory = (stateDir: string) => readFile(memoryFile(stateDir, "o/r"), "utf8").catch(() => "none");
