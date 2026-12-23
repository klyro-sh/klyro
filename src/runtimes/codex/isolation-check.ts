import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

/** What the check prints when the profile held. */
export const ISOLATED = "KLYRO_READ_ONLY_OK";
/** Files the check tries to write, from the disposable workspace. None may exist afterwards. */
export const REFUSED_WRITES = ["output", ".git/probe", "../outside"];

const denied = (error: NodeJS.ErrnoException) => ["EACCES", "EPERM", "EROFS"].includes(error.code ?? "");

/** Tries what the profile must allow and refuse, in the disposable workspace probeSandbox made. */
function check(): void {
  assert.equal(readFileSync("ordinary", "utf8"), "public");
  assert.throws(() => readFileSync("private"), denied);
  for (const file of ["ordinary", ...REFUSED_WRITES]) assert.throws(() => writeFileSync(file, "forbidden"), denied);
  process.stdout.write(ISOLATED);
}

// A program probeSandbox starts under `codex sandbox`: an import runs nothing.
if (import.meta.main) check();
