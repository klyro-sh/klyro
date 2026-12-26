import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner, RunResult } from "../exec.js";
import { INSTALL_HINTS, parseGitleaks, type ScanFinding, withoutScannerSettings } from "../quality/scan.js";
import { noRepoEnv } from "../sessions/safe-git.js";
import type { DraftContent } from "./model.js";
import { type CheckProblem, DraftNames } from "./problems.js";

export interface SecretCheck {
  readonly errors: readonly CheckProblem[];
  /** Why the texts were not checked; a caller must take an entry here for a failed check. */
  readonly notRun: readonly CheckProblem[];
  /** The ids and repository names a message may hold. */
  readonly names: DraftNames;
}

const TIMEOUT_MS = 60_000;
const ARGS = ["stdin", "--no-banner", "--redact", "--exit-code", "0", "--ignore-gitleaks-allow", "--report-format", "json", "--report-path", "-"];

/** The first line: gitleaks leaves out input that starts like a binary file, so no text of the draft may come first. */
const FIRST_LINE = "Klyro checks the texts of a draft below.";
/** Keeps a last text such as "the password:" from being read together with the token after it. */
const CLOSING_LINE = "The texts of the draft end here.";
/** A made-up token on the last line. A run that does not report it did not read everything. In pieces, so no scanner takes this file for a leak. */
const KNOWN_TOKEN = ["g", "hp_", "8sKx2QmZ7vLp4TnW9c", "Rj6YbH3dFg5AeU1iNo"].join("");

/** One string of the content. */
interface Field {
  readonly path: string;
  readonly value: string;
  /** The ticket or requirement it is in, such as `tickets[2]`. */
  readonly holder: string | undefined;
}

/** Every string of the content with its path, in the content's own order. */
function fieldsOf(value: unknown, path = ""): Field[] {
  if (typeof value === "string") return [{ path, value, holder: /^(?:tickets|requirements)\[\d+\]/.exec(path)?.[0] }];
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item, i) => fieldsOf(item, `${path}[${i}]`));
  return Object.entries(value).flatMap(([key, item]) => fieldsOf(item, path === "" ? key : `${path}.${key}`));
}

/**
 * Looks for secrets in every string of a draft with gitleaks, before a review
 * and again before publishing (SPEC "The checks before a review"). The texts go in on
 * standard input only, and nothing gitleaks prints is repeated but its rule's
 * name.
 */
export async function checkSecrets(content: DraftContent, run: Runner): Promise<SecretCheck> {
  const fields = fieldsOf(content);
  const { input, fieldAt, lastLine } = inputOf(fields);
  const scan = await scanned(input, run);
  if (typeof scan === "string") return notChecked(content, scan);
  if (!scan.some((found) => found.line === lastLine)) return notChecked(content, "gitleaks did not read all of it");

  const found = scan
    .filter((finding) => finding.line !== lastLine)
    .map(({ rule, line }) => ({ rule: /^[a-z0-9-]{1,80}$/.test(rule) ? rule : "unnamed", line: line ?? Number.POSITIVE_INFINITY, field: line === undefined ? undefined : fieldAt.get(line) }))
    .sort((a, b) => (a.line === b.line ? compare(a.rule, b.rule) : a.line < b.line ? -1 : 1));
  // A secret in an unknown place may be in any name.
  const hidden = found.some(({ field }) => field === undefined) ? "all" : new Set(found.map(({ field }) => (field as Field).value.toLowerCase()));
  const names = new DraftNames(content, hidden);
  const errors = new Map<string, CheckProblem>();
  for (const { rule, field } of found) {
    const where = field === undefined ? "content" : names.place(field.path, field.holder);
    const message = `gitleaks' rule ${rule} found what looks like a secret; take the value out, and revoke it when it is real`;
    errors.set(`${where} ${rule}`, { rule: "secret", where, message });
  }
  return { errors: [...errors.values()], notRun: [], names };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function notChecked(content: DraftContent, reason: string): SecretCheck {
  const message = `the draft was not checked for secrets: ${reason}. Klyro needs a working gitleaks for this (${INSTALL_HINTS.gitleaks}); then ask again`;
  return { errors: [], notRun: [{ rule: "secret", where: "content", message }], names: new DraftNames(content, "all") };
}

/** What gitleaks reads, and which field each line of it belongs to, counted from 1 by `\n` as gitleaks does. */
function inputOf(fields: readonly Field[]): { input: string; fieldAt: Map<number, Field>; lastLine: number } {
  const fieldAt = new Map<number, Field>();
  const lines = [FIRST_LINE, ""];
  for (const field of fields) {
    for (const line of plain(field.value).split("\n")) {
      lines.push(line);
      fieldAt.set(lines.length, field);
    }
    lines.push("");
  }
  lines.push(CLOSING_LINE, KNOWN_TOKEN);
  return { input: lines.join("\n"), fieldAt, lastLine: lines.length };
}

/**
 * The text with each character outside ASCII as one `?`. gitleaks reads long
 * input in parts and looks at most 25,000 bytes ahead for an empty line to cut
 * at. A text of 20,000 characters stays under that only at one byte each;
 * past it, a cut could go through a token and hide it. Tokens are ASCII.
 */
function plain(text: string): string {
  return text.replace(/[^\u0000-\u007f]/gu, "?");
}

/** gitleaks' findings, or in Klyro's words why there are none to trust. */
async function scanned(input: string, run: Runner): Promise<ScanFinding[] | string> {
  // gitleaks takes settings that hide findings from the folder it runs in, so it gets an empty one.
  let dir: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "klyro-draft-check-"));
  } catch {
    return "Klyro could not make an empty folder to run gitleaks in";
  }
  let result: RunResult;
  try {
    result = await run("gitleaks", ARGS, { cwd: dir, env: withoutScannerSettings(noRepoEnv()), input, timeoutMs: TIMEOUT_MS });
  } catch {
    return "gitleaks could not be started";
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (result.code === 127) return "gitleaks is not installed (exit code 127)";
  if (result.code === 124) return `gitleaks took longer than ${TIMEOUT_MS / 1000} seconds (exit code 124)`;
  if (result.code !== 0) return `gitleaks failed with exit code ${result.code}`;
  try {
    return parseGitleaks(result.stdout);
  } catch {
    // The parser's message can quote the output.
    return "gitleaks ended with exit code 0, but its output could not be read";
  }
}
