/**
 * A ticket's brief: what it must do and how it is checked, kept in the issue
 * body between a `<!-- klyro:brief -->` line and a `<!-- /klyro:brief -->`
 * line (SPEC "GitHub model"). Text outside the markers belongs to whoever
 * wrote the issue and is never changed.
 */

import { createHash } from "node:crypto";
import { dropUnsafe } from "../text.js";
import { ticketIdentity, type TicketRef } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";

export const BRIEF_START = "<!-- klyro:brief -->";
export const BRIEF_END = "<!-- /klyro:brief -->";
/**
 * The line Klyro puts right after BRIEF_START when the brief was reviewed:
 * the sha256 of the brief text the review covered (see briefHash). A brief
 * edited after its review no longer matches, so it counts as not reviewed.
 */
const REVIEWED = /^<!-- klyro:reviewed sha256=([0-9a-f]{64}) -->$/;
const REVIEWED_PREFIX = "<!-- klyro:reviewed";
/**
 * The line `klyro brief write` adds when it writes a brief that is already in
 * the body word for word: the time makes the body differ, so GitHub records
 * the owner as its last editor.
 */
const AFFIRMED = /^<!-- klyro:affirmed at=\S+ -->$/;
const AFFIRMED_PREFIX = "<!-- klyro:affirmed";

export const SECTIONS = ["Goal", "Acceptance", "Scenario", "Security", "Out of scope", "Accepted edge cases"] as const;
export type SectionName = (typeof SECTIONS)[number];

/** Sections every brief needs to be read. Security is required only to write (see parseBrief). */
const REQUIRED: readonly SectionName[] = ["Goal", "Acceptance", "Out of scope", "Accepted edge cases"];
/** Sections left out of the rendered brief when empty. */
const OPTIONAL: readonly SectionName[] = ["Scenario", "Security"];

/**
 * What a `## Security` section names, one labelled list item each, such as
 * `- Inputs: …`. Briefs written before the section existed have none; they
 * stay readable, and their next write adds it.
 */
export const SECURITY_TOPICS = [
  { label: "Inputs", aliases: ["inputs", "input"], placeholder: "what the change reads, and who controls it." },
  { label: "Trust boundaries", aliases: ["trust boundaries", "trust boundary"], placeholder: "where data crosses from a less trusted side, or none." },
  { label: "Secrets", aliases: ["secrets", "secrets and credentials", "credentials"], placeholder: "credentials or tokens touched, and where they must never appear." },
  { label: "Authorization", aliases: ["authorization", "authz", "who may do what"], placeholder: "who may do what, and what stops anyone else." },
  { label: "Data at risk", aliases: ["data at risk"], placeholder: "what could be lost, leaked or corrupted." },
  { label: "Threats", aliases: ["threats"], placeholder: "what the change must hold against; each gets an acceptance check." },
] as const;

/** The `## Security` list as the template prints it; written back unchanged it is refused. */
export const SECURITY_TEMPLATE = SECURITY_TOPICS.map((t) => `- ${t.label}: ${t.placeholder}`).join("\n");

/**
 * `read` accepts every brief a worker can deliver, including ones written
 * before `## Security` existed, so the runner, the clerk and the views never
 * break on them. `write` is what `klyro brief write` and readying a ticket
 * need: a specific `## Security` section and checkable acceptance items.
 */
export type BriefMode = "read" | "write";

export interface Brief {
  /** Each section's text as the manager wrote it; a missing Scenario or Security is "". */
  readonly sections: Readonly<Record<SectionName, string>>;
  /** The acceptance checks, one per list item, for reading; the text above is what is published. */
  readonly acceptance: readonly string[];
  /**
   * From a `size: small` line before the first section: the brief names every
   * file and every edit. Undefined without the line, or with `size: large`.
   */
  readonly size?: "small";
  /**
   * From a `risk: medium` or `risk: high` line before the first section,
   * stored lowercase: the PR needs a `## Rollback` section and the merge
   * question names the risk. Undefined without the line (low risk).
   */
  readonly risk?: "medium" | "high";
  /**
   * From a `ships: none` line before the first section: the ticket opens no
   * PR, and its result is an issue comment the owner accepts in the inbox.
   * Undefined without the line.
   */
  readonly ships?: "none";
  /**
   * From a `secrets: <name>, <name>` line before the first section, sorted:
   * the secrets the ticket's worker needs, by name and never by value (see
   * brief-secrets.ts). Undefined without the line.
   */
  readonly secrets?: readonly string[];
}

export { RESULT_MARKER } from "./result-marker.js";

/**
 * A brief line: `size:`, `risk:`, `ships:` or `secrets:`, before the first
 * `##` heading and outside a code fence, read in both modes. Any value but
 * those a key takes is refused, so a line is never silently ignored.
 */
// The value must start with a non-space, so `\\s*` and the value never match the same spaces:
// overlapping, a long run of spaces before a character `.` cannot match backtracks quadratically.
const BRIEF_LINE = /^\s*(size|risk|ships|secrets)\s*:\s*(\S.*)?$/i;
/** How many characters of a brief line's value a refusal quotes. */
const MAX_ECHO = 40;

/**
 * A brief line's value as a refusal quotes it. The issue body is editable by
 * others, so characters `safeText` would escape are removed and the value is
 * cut to MAX_ECHO characters.
 */
function echo(value: string): string {
  const chars = [...dropUnsafe(value)];
  return chars.length > MAX_ECHO ? `${chars.slice(0, MAX_ECHO).join("")}…` : chars.join("");
}

/** A key BRIEF_LINE matches, lowercased. */
type BriefLineKey = "size" | "risk" | "ships" | "secrets";

/** How many secrets a brief names at most. */
const MAX_BRIEF_SECRETS = 50;
/** A part of a name between hyphens that only a key has: 16 characters or more, one of them a digit. */
const KEY_PART = /^(?=.*\d).{16,}$/;
const UUID = /(?:^|-)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-|$)/;
/** Repeats nothing of the line: a secret may have been typed in its place. */
const SECRETS_PROBLEM =
  '"secrets:" takes 1 to 50 different names of secrets, separated by commas, never a value; ' +
  "a name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter, and one that looks like a key is refused";

function looksLikeKey(name: string): boolean {
  return UUID.test(name) || name.split("-").some((part) => KEY_PART.test(part));
}

/** The names a `secrets:` line gives, sorted; undefined when it is refused. */
function secretNames(value: string): readonly string[] | undefined {
  const names = value.split(",").map((name) => name.trim());
  if (names.length > MAX_BRIEF_SECRETS || new Set(names).size !== names.length) return undefined;
  return names.every((name) => SECRET_NAME.test(name) && !looksLikeKey(name)) ? names.sort() : undefined;
}

/** Why a brief line is refused, or undefined when it is accepted. */
function briefLineProblem(key: BriefLineKey, value: string): string | undefined {
  if (key === "secrets") return secretNames(value) === undefined ? SECRETS_PROBLEM : undefined;
  const quoted = `"${key}: ${echo(value)}"`;
  const lower = value.toLowerCase();
  if (key === "size") {
    if (lower === "small" || lower === "large") return undefined;
    return `${quoted} is not a size; write "size: small" (the brief names every file and edit) or "size: large", or leave the line out`;
  }
  if (key === "risk") {
    if (lower === "medium" || lower === "high") return undefined;
    return `${quoted} is not a risk; write "risk: medium" or "risk: high", or leave the line out for low risk`;
  }
  if (key === "ships") {
    if (lower === "none") return undefined;
    return `${quoted} is not valid; the only value is "ships: none", for a ticket that opens no PR`;
  }
  // A key BRIEF_LINE gains without a branch here fails to compile.
  const unknown: never = key;
  return `"${String(unknown)}:" is not a brief line`;
}

export class BriefError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`the brief is not complete:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "BriefError";
  }
}

/**
 * Tracks code fences line by line. A fence closes only with the same
 * character it opened with, as in CommonMark.
 */
export class Fences {
  private openMark: { char: string; length: number } | undefined;
  /** True when this line is a fence line or inside a fence. */
  step(line: string): boolean {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (this.openMark === undefined) {
      if (fence === undefined || fence === null) return false;
      const marks = fence[1] ?? "";
      const info = fence[2] ?? "";
      // A backtick fence's info string cannot hold a backtick: that line is inline code.
      if (marks.startsWith("`") && info.includes("`")) return false;
      this.openMark = { char: marks[0] ?? "`", length: marks.length };
      return true;
    }
    // Closes only with the same character, at least as long, and nothing after it.
    const marks = fence?.[1] ?? "";
    if (marks[0] === this.openMark.char && marks.length >= this.openMark.length && (fence?.[2] ?? "").trim() === "") {
      this.openMark = undefined;
    }
    return true;
  }
  get open(): boolean {
    return this.openMark !== undefined;
  }
}

/** Where the brief sits in a body, as line indexes of its two marker lines. */
type Block = { readonly start: number; readonly end: number } | { readonly start: number; readonly end?: undefined };

/**
 * Finds the marker lines. A marker counts only as a line of its own, outside
 * code fences, so a marker quoted in prose or an example is ignored.
 */
export function findBlock(lines: readonly string[]): Block | undefined {
  const fences = new Fences();
  let start: number | undefined;
  for (const [i, line] of lines.entries()) {
    if (fences.step(line)) continue;
    const text = line.trim();
    if (start === undefined && text === BRIEF_START) start = i;
    else if (start !== undefined && text === BRIEF_END) return { start, end: i };
  }
  return start === undefined ? undefined : { start };
}

export type ExtractedBrief =
  | { readonly kind: "none" }
  | { readonly kind: "unterminated" }
  | { readonly kind: "found"; readonly text: string; readonly reviewed?: string };

/** The text between the markers, and the hash of the reviewed brief when Klyro recorded a review. */
export function extractBrief(body: string): ExtractedBrief {
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) return { kind: "none" };
  if (block.end === undefined) return { kind: "unterminated" };
  const inner = lines.slice(block.start + 1, block.end);
  const affirmed = inner.findIndex((line) => line.trim() !== "");
  if (affirmed !== -1 && AFFIRMED.test((inner[affirmed] ?? "").trim())) inner.splice(affirmed, 1);
  const first = inner.findIndex((line) => line.trim() !== "");
  const reviewed = first === -1 ? undefined : REVIEWED.exec((inner[first] ?? "").trim())?.[1];
  if (reviewed === undefined) return { kind: "found", text: inner.join("\n").trim() };
  return { kind: "found", text: inner.slice(first + 1).join("\n").trim(), reviewed };
}

/** A body without its brief: whether one was left out, and whether its end marker was missing. */
export interface BodyWithoutBrief {
  readonly briefLeftOut: "no" | "yes" | "no-end-marker";
  readonly text: string;
}

/**
 * The body without its brief block, markers included, found as `extractBrief`
 * finds it, and without blank lines at the start and end of what remains.
 * Without an end marker everything from the start marker on is left out: any
 * of it may be brief. A body with no block is given as it is.
 */
export function withoutBrief(body: string): BodyWithoutBrief {
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) return { briefLeftOut: "no", text: body };
  const rest = [...lines.slice(0, block.start), ...(block.end === undefined ? [] : lines.slice(block.end + 1))];
  const hasText = (line: string) => line.trim() !== "";
  const text = rest.slice(Math.max(0, rest.findIndex(hasText)), rest.findLastIndex(hasText) + 1).join("\n");
  return { briefLeftOut: block.end === undefined ? "no-end-marker" : "yes", text };
}

/**
 * The sha256 of the brief as Klyro writes it into `ref`; a review record
 * names it, and the issue body keeps it. The issue is part of the input, so
 * a reviewed block copied into another issue does not match there.
 */
export function briefHash(brief: Brief, ref: TicketRef): string {
  return createHash("sha256").update(`${ticketIdentity(ref)}\n${renderBrief(brief)}`).digest("hex");
}

/**
 * Reads a brief from markdown with `## <Section>` headings, in any order.
 * Throws BriefError listing every problem, so one fix pass covers them all.
 * `mode` says how strict to be (see BriefMode).
 */
export function parseBrief(text: string, mode: BriefMode = "read"): Brief {
  const sections = new Map<SectionName, string>();
  const problems: string[] = [];
  if (text.includes(BRIEF_START) || text.includes(BRIEF_END) || text.includes(REVIEWED_PREFIX) || text.includes(AFFIRMED_PREFIX)) {
    problems.push("the brief must not contain Klyro's markers; write them as `klyro:brief` without the comment");
  }
  let current: SectionName | undefined;
  let seenHeading = false;
  let lines: string[] = [];
  let size: "small" | undefined;
  let risk: "medium" | "high" | undefined;
  let ships: "none" | undefined;
  let secrets: readonly string[] | undefined;
  const briefLines = new Set<string>();
  const close = () => {
    if (current === undefined) return;
    if (sections.has(current)) problems.push(`"## ${current}" appears twice`);
    sections.set(current, lines.join("\n").trim());
  };
  const fences = new Fences();
  for (const line of text.split(/\r?\n/)) {
    const fenced = fences.step(line);
    const heading = fenced ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    const briefLine = fenced || seenHeading ? null : BRIEF_LINE.exec(line);
    if (heading !== null) {
      close();
      seenHeading = true;
      const name = SECTIONS.find((s) => s.toLowerCase() === (heading[1] ?? "").toLowerCase());
      if (name === undefined) problems.push(`"## ${heading[1]}" is not a brief section; use ${SECTIONS.join(", ")}`);
      current = name;
      lines = [];
    } else if (current !== undefined) {
      lines.push(line);
    } else if (briefLine !== null) {
      const key = (briefLine[1] ?? "").toLowerCase() as BriefLineKey;
      const value = (briefLine[2] ?? "").trim();
      if (briefLines.has(key)) {
        problems.push(`"${key}:" appears twice`);
        continue;
      }
      briefLines.add(key);
      const problem = briefLineProblem(key, value);
      if (problem !== undefined) problems.push(problem);
      else if (key === "size" && value.toLowerCase() === "small") size = "small";
      else if (key === "risk") risk = value.toLowerCase() as "medium" | "high";
      else if (key === "ships") ships = "none";
      else if (key === "secrets") secrets = secretNames(value);
    } else if (!seenHeading && line.trim() !== "") {
      if (!problems.some((p) => p.startsWith("text before"))) problems.push("text before the first section would be lost; put it under a section");
    }
  }
  close();
  if (fences.open) problems.push("a code fence is never closed; close it, or the brief cannot be found in the issue later");
  for (const name of REQUIRED) {
    if ((sections.get(name) ?? "") === "") problems.push(`"## ${name}" is missing or empty`);
  }
  const acceptance = listItems(sections.get("Acceptance") ?? "");
  if ((sections.get("Acceptance") ?? "") !== "" && acceptance.length === 0) {
    problems.push(`"## Acceptance" must list each check as a list item ("- " or "1. ")`);
  }
  if (ships === "none" && (sections.get("Scenario") ?? "") !== "") {
    problems.push(`"ships: none" cannot have a "## Scenario": a scenario runs against a PR; put the checks in "## Acceptance"`);
  }
  if (mode === "write") {
    problems.push(...securityProblems(sections.get("Security") ?? ""));
    problems.push(...acceptanceProblems(acceptance));
    const scenario = sections.get("Scenario") ?? "";
    if (scenario !== "" && numberedSteps(scenario) === 0) {
      problems.push(`"## Scenario" must number its steps ("1. ", "2. ") at the start of the line, so a run can be checked for every step; or leave the section out`);
    }
  }
  if (problems.length > 0) throw new BriefError(problems);
  const all = Object.fromEntries(SECTIONS.map((name) => [name, sections.get(name) ?? ""])) as Record<SectionName, string>;
  return { sections: all, acceptance, ...(size !== undefined ? { size } : {}), ...(risk !== undefined ? { risk } : {}), ...(ships !== undefined ? { ships } : {}), ...(secrets !== undefined ? { secrets } : {}) };
}

/** Why a `## Security` section would not tell a worker and a reviewer what the change must hold against. */
function securityProblems(text: string): string[] {
  if (text === "") {
    return [
      `"## Security" is missing or empty; list ${SECURITY_TOPICS.map((t) => t.label).join(", ")} as "- <topic>: …" items, or write "None: <why this change has no security surface>"`,
    ];
  }
  const none = /^(none|n\/a|na)\b(?!\s+of\b)\s*([\s\S]*)$/i.exec(text);
  if (none !== null) {
    const rest = (none[2] ?? "").trim();
    if (rest === "" || rest === "." || rest === ":") return [`"## Security" says none without a reason; write "None: <why this change has no security surface>"`];
    if (!rest.startsWith(":")) return [`"## Security": None needs a colon and a reason; write "None: <why this change has no security surface>"`];
    const reason = rest.slice(1).trim();
    if (words(reason) < 4 || TRIVIAL_REASON.test(reason)) {
      return [`"## Security" gives no real reason for none ("${reason}"); say why nothing here crosses a trust boundary, touches a secret or changes who may do what`];
    }
    return [];
  }
  const found = new Map<string, string>();
  for (const item of listItems(text)) {
    const labelled = /^([^:]+):\s*(.*)$/.exec(item.replace(/\*\*|__/g, "").trim());
    if (labelled === null) continue;
    const label = (labelled[1] ?? "").trim().toLowerCase();
    const topic = SECURITY_TOPICS.find((t) => (t.aliases as readonly string[]).includes(label));
    if (topic !== undefined) found.set(topic.label, (labelled[2] ?? "").trim());
  }
  const problems: string[] = [];
  const missing = SECURITY_TOPICS.filter((t) => !found.has(t.label)).map((t) => t.label);
  if (missing.length > 0) problems.push(`"## Security" does not cover ${missing.join(", ")}; add a "- <topic>: …" item for each`);
  for (const [label, value] of found) {
    const placeholder = SECURITY_TOPICS.find((t) => t.label === label)?.placeholder ?? "";
    if (PLACEHOLDER.test(value)) problems.push(`"## Security" leaves "${label}" without an answer ("${value}"); say what applies, or "none" and why`);
    else if (normal(value) === normal(placeholder)) problems.push(`"## Security" still has the template's text for "${label}"; say what applies to this change`);
  }
  return problems;
}

function normal(text: string): string {
  return text.trim().toLowerCase().replace(/[.\s]+$/, "");
}

/** A reason for "None" that says nothing. */
const TRIVIAL_REASON = /^(n\/?a|none|nothing|not applicable|no (security )?(impact|surface|risk|issues?|concerns?)( here)?)\.?$/i;
/** A security item value that is a placeholder, not an answer. */
const PLACEHOLDER = /^(|n\/?a|tbd|todo|\?+|-+|\.{3}|…)\.?$/i;

/**
 * Acceptance wording no test could check: vague praise of the result. An
 * item that names something observable (code, a number, a quoted string, a
 * printed or refused result, a condition such as "when …" or "twice") is
 * never flagged; the review helper judges the rest. Words that are checkable
 * under a condition ("stable", "safe", "correct", "handles errors") are left
 * to the review helper.
 */
const VAGUE =
  /\b(?:works?|working|runs?)\s+(?:well|correctly|properly|fine|as expected|smoothly|great|nicely|ok(?:ay)?)\b|\b(?:is|are|be|stays?|feels?)\s+(?:fast|faster|quick|secure|robust|clean|good|better|performant|scalable|intuitive|user[- ]friendly|nice|maintainable|readable)\b|\bhandles?\s+(?:all\s+)?(?:edge cases|everything)\b|\bno\s+regressions?\b|\bas expected\b|\blooks?\s+(?:good|fine|right|nice)\b/i;
const OBSERVABLE =
  /[`"\d<>]|\b(?:prints?|returns?|exits?|shows?|displays?|refuses?|rejects?|throws?|contains?|equals?|matches|logs?|writes?|creates?|deletes?|removes?|lists?|responds?|status code|error message|within|less than|more than|at most|at least|when|whenever|after|before|across|if|unless|while|once|twice|times|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand)\b/i;

export type AcceptanceFault = "too-short" | "vague";

/** Why code obviously cannot check an acceptance item; undefined when it may. A brief and a track's draft are held to this one rule. */
export function acceptanceFault(item: string): AcceptanceFault | undefined {
  if (words(item) < 2 && !item.includes("`")) return "too-short";
  return VAGUE.test(item) && !OBSERVABLE.test(item) ? "vague" : undefined;
}

/** Acceptance items that are obviously not checkable by code, each with why. */
function acceptanceProblems(items: readonly string[]): string[] {
  const problems: string[] = [];
  for (const item of items) {
    const fault = acceptanceFault(item);
    if (fault === "too-short") {
      problems.push(`acceptance item "${item}" is too short to check; say what is run and what it must see`);
    } else if (fault === "vague") {
      problems.push(`acceptance item "${item}" is not checkable by a test; name the command, input or measure and the result it must show`);
    }
  }
  return problems;
}

function words(text: string): number {
  return text.split(/\s+/).filter((w) => w !== "").length;
}

/**
 * The brief as it goes between the markers: the brief lines when set, one
 * per line (`size: small`, then `risk: <level>`, then `ships: none`, then
 * `secrets: <names>`), a blank line, then each section's text as written. `size: large` renders as no line.
 */
export function renderBrief(brief: Brief): string {
  const lines = [
    ...(brief.size === "small" ? ["size: small"] : []),
    ...(brief.risk !== undefined ? [`risk: ${brief.risk}`] : []),
    ...(brief.ships === "none" ? ["ships: none"] : []),
    ...(brief.secrets !== undefined ? [`secrets: ${brief.secrets.join(", ")}`] : []),
  ];
  return (lines.length > 0 ? `${lines.join("\n")}\n\n` : "") + SECTIONS.filter((name) => !OPTIONAL.includes(name) || brief.sections[name] !== "")
    .map((name) => `## ${name}\n\n${brief.sections[name]}`)
    .join("\n\n");
}

export class BriefMarkerError extends Error {
  constructor() {
    super(`the issue body has a ${BRIEF_START} line without a ${BRIEF_END} line after it; fix the body on GitHub first, so no text is lost`);
    this.name = "BriefMarkerError";
  }
}

/**
 * Puts `brief` into `body`: replaces the existing brief in place, or appends
 * one after the issue's own text. Text outside the markers is kept as it is.
 * Refuses a body with a start marker but no end marker. `reviewed`, the
 * brief's hash from a matching review record, is kept as a marker line; a
 * write without one drops any old marker. `affirmedAt` adds the line that
 * makes an unchanged brief an edit (see AFFIRMED).
 */
export function withBrief(body: string, brief: Brief, reviewed?: string, affirmedAt?: string): string {
  const blockLines = [BRIEF_START, ...(affirmedAt !== undefined ? [`${AFFIRMED_PREFIX} at=${affirmedAt} -->`] : []), ...(reviewed !== undefined ? [`${REVIEWED_PREFIX} sha256=${reviewed} -->`] : []), renderBrief(brief), BRIEF_END];
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) {
    const block = blockLines.join("\n");
    return checked(body.trim() === "" ? `${block}\n` : `${body.trimEnd()}\n\n${block}\n`);
  }
  if (block.end === undefined) throw new BriefMarkerError();
  return checked([...lines.slice(0, block.start), ...blockLines, ...lines.slice(block.end + 1)].join("\n"));
}

/** Refuses a body whose brief could not be found again, such as one after an unclosed code fence. */
function checked(body: string): string {
  if (extractBrief(body).kind !== "found") {
    throw new Error("the brief would not be readable in this issue body: the issue's own text has an unclosed code fence; close it on GitHub first");
  }
  return body;
}

/** The scenario's numbered steps at the left margin, code blocks aside. */
export function numberedSteps(scenario: string): number {
  const fences = new Fences();
  return scenario.split(/\r?\n/).filter((line) => !fences.step(line) && /^\d+[.)]\s+\S/.test(line)).length;
}

function listItems(text: string): string[] {
  const items: string[] = [];
  const fences = new Fences();
  for (const line of text.split(/\r?\n/)) {
    if (fences.step(line)) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (item?.[1] !== undefined) items.push(item[1].trim());
    // A wrapped line continues the item above it.
    else if (line.trim() !== "" && items.length > 0 && /^\s+/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}
