/**
 * What the issues of a published draft say (SPEC "Publishing a draft"): the
 * title and body of the parent and of each ticket, and the approved section of
 * a ticket, found again and hashed. A draft's texts may be shaped by text
 * nobody trusts, so each goes out as data: one code span per line, with every
 * hidden character shown. Nothing here reads a file or calls anything.
 */
import { createHash } from "node:crypto";
import { BRIEF_START, Fences, findBlock } from "../tickets/brief.js";
import { LINE_END } from "../text.js";
import { type DraftContent, type DraftRevision, type DraftTicket, LOCAL_ID } from "./model.js";

/** The longest title an issue may have, in UTF-16 units as every length here. */
export const MAX_ISSUE_TITLE = 256;
/** The longest body the parent may have: what GitHub takes. */
export const MAX_PARENT_BODY = 65_536;
/** The longest body a ticket may have when it is opened: 20,000 less, for the brief a manager writes into it later. */
export const MAX_TICKET_BODY = MAX_PARENT_BODY - 20_000;

const APPROVED_START = "<!-- klyro:approved -->";
const APPROVED_END = "<!-- /klyro:approved -->";

export interface IssueText {
  readonly title: string;
  readonly body: string;
}

export interface TicketIssueText extends IssueText {
  /** The ticket's id in the draft. */
  readonly id: string;
  /** The hash of its approved section, as `approvedSection` gives it for the body. */
  readonly sectionHash: string;
}

export interface IssueTexts {
  readonly parent: IssueText;
  /** In the draft's order. */
  readonly tickets: readonly TicketIssueText[];
}

/** The texts of the issues that publishing this revision opens. It throws for no content the schema accepts, repeated and unknown ids included. */
export function issueTexts({ draft, number, hash, content }: Pick<DraftRevision, "draft" | "number" | "hash" | "content">): IssueTexts {
  const origin = `Klyro published this from the draft ${draft}, revision ${number}, sha256 ${hash}.`;
  const parent = [issueMarker(draft), "", ...parentParts(content), origin];
  const requirements = new Map<string, string>();
  for (const { id, text } of content.requirements) if (!requirements.has(id)) requirements.set(id, text);
  return {
    parent: { title: titleText(content.title), body: parent.join("\n") },
    tickets: content.tickets.map((ticket) => {
      const section = ["", ...ticketParts(ticket, requirements)];
      const body = [issueMarker(draft, ticket.id), "", APPROVED_START, ...section, APPROVED_END, "", origin];
      return { id: ticket.id, title: titleText(ticket.title), body: body.join("\n"), sectionHash: hashOf(section) };
    }),
  };
}

/** The first line of an issue's body: the parent's, or a ticket's. The one place where a text of the draft stands as it is, so an id that could end the comment is refused here too, whatever the schema lets through. */
export function issueMarker(draft: string, id?: string): string {
  if (id === undefined) return `<!-- klyro:draft ${draft} -->`;
  if (!LOCAL_ID.test(id)) throw new Error("a ticket's id is not one a draft may hold, so it cannot go into the marker of its issue");
  return `<!-- klyro:draft ${draft} ticket ${id} -->`;
}

const objectivePart = ({ objective }: DraftContent): string[] => part("## Objective", dataLines(objective));
const nonGoalsPart = ({ nonGoals }: DraftContent): string[] => part("## Out of scope", nonGoals.flatMap((text) => item(dataLines(text))));

/** The objective and what is out of scope for the whole track, as the parent issue holds them. */
export const trackScope = (content: DraftContent): string[] => [...objectivePart(content), ...nonGoalsPart(content)];

function parentParts(content: DraftContent): string[] {
  return [
    ...objectivePart(content),
    ...part("## Requirements", content.requirements.flatMap(({ id, text }) => requirementItem(id, text))),
    ...nonGoalsPart(content),
    ...part("## Repositories to change", content.repositories.flatMap((name) => item(dataLines(name)))),
    ...part("## Repositories only read", content.references.flatMap((name) => item(dataLines(name)))),
    ...part("## Approach", dataLines(content.approach)),
    ...group("## Decisions", content.decisions.flatMap(({ decision, reason, alternatives }) => [
      ...part("### Decision", dataLines(decision)),
      ...part("#### Reason", dataLines(reason)),
      ...(alternatives.length === 0 ? part("#### Alternatives", []) : []),
      ...alternatives.flatMap(({ option, whyNot }) => [...part("#### Alternative", dataLines(option)), ...part("#### Why not", dataLines(whyNot))]),
    ])),
    ...group("## Risks", content.risks.flatMap(({ risk, mitigation }) => [...part("### Risk", dataLines(risk)), ...part("#### Mitigation", dataLines(mitigation))])),
  ];
}

function ticketParts(ticket: DraftTicket, requirements: ReadonlyMap<string, string>): string[] {
  return [
    ...part("## Problem", dataLines(ticket.problem)),
    ...part("## Outcome", dataLines(ticket.outcome)),
    ...part("## Acceptance criteria", ticket.acceptance.flatMap((text) => item(dataLines(text)))),
    ...part("## Out of scope", ticket.outOfScope.flatMap((text) => item(dataLines(text)))),
    ...part("## Requirements it covers", [...new Set(ticket.covers)].flatMap((id) => requirementItem(id, requirements.get(id)))),
  ];
}

const NONE = "None";

/** A heading and its lines, or "None" when there are none, with an empty line after each. */
function part(heading: string, lines: readonly string[]): string[] {
  return [heading, "", ...(lines.length === 0 ? [NONE] : lines), ""];
}

/** A heading over parts that end with their own empty line. */
function group(heading: string, parts: readonly string[]): string[] {
  return parts.length === 0 ? part(heading, []) : [heading, "", ...parts];
}

/** A list item of `lines`; none when there are none, so that no list mark stands alone. */
function item(lines: readonly string[]): string[] {
  return lines.map((line, i) => (line === "" ? "" : `${i === 0 ? "- " : "  "}${line}`));
}

/** A requirement's id with its text below; the id alone when the draft has no such requirement. */
function requirementItem(id: string, text: string | undefined): string[] {
  const lines = text === undefined ? [] : dataLines(text);
  return [...item([...dataLines(id), ...lines]), ...(text !== undefined && lines.length === 0 ? [NONE] : [])];
}

/**
 * The one way a text of the draft goes into a body: a code span for each of
 * its lines, so that nothing in it mentions, links, closes or poses as a line
 * of Klyro's. The first line and the last are never empty.
 */
function dataLines(text: string): string[] {
  const lines = text.split(LINE_END);
  const filled = (line: string) => line !== "";
  return lines.slice(Math.max(0, lines.findIndex(filled)), lines.findLastIndex(filled) + 1).map((line) => (line === "" ? "" : codeSpan(visible(line))));
}

/** The delimiter is longer than every run of backticks in the line, so nothing in it ends the span. */
function codeSpan(line: string): string {
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const delimiter = "`".repeat(longest + 1);
  return `${delimiter} ${line} ${delimiter}`;
}

/** A title with its hidden characters shown, that names no one and links no issue. */
function titleText(title: string): string {
  return visible(title).replaceAll("@", "＠").replaceAll("#", "＃");
}

/** The characters `web/src/visible-text.ts` counts as unseen, and lone surrogates; a test holds the two sets together. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}\p{Cs}\u2800\u{16FE4}\u{1D159}\u{13441}\u{13442}]/gu;

/** `line` with each unseen character as its escape, as the approval page shows it; a plain space stays. */
function visible(line: string): string {
  return line.replace(UNSEEN, (char) => {
    if (char === " ") return char;
    const code = (char.codePointAt(0) ?? 0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}

const hashOf = (section: readonly string[]): string => bodyHash(section.join("\n"));

/** The hash the record of publishing keeps of an issue's body, as it was sent. */
export function bodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export type ApprovedSection =
  | { readonly kind: "found"; readonly hash: string }
  | { readonly kind: "none" }
  /** A marker stands twice, alone or in the wrong order, a brief starts and does not end, or one starts inside the section. */
  | { readonly kind: "unclear" };

/** Finds the approved section of a ticket's body and hashes the lines strictly between its markers, joined with U+000A. */
export function approvedSection(body: string): ApprovedSection {
  const section = findSection(body);
  return section.kind === "found" ? { kind: "found", hash: hashOf(section.lines) } : section;
}

/** The lines that `approvedSection` hashes; undefined when it finds none. */
export function approvedSectionLines(body: string): readonly string[] | undefined {
  const section = findSection(body);
  return section.kind === "found" ? section.lines : undefined;
}

/**
 * The one rule by which the section is found. A marker counts as a brief's does:
 * on a line of its own, outside code fences. One inside the brief block counts
 * for nothing, so a brief never changes the section. A section with a brief in
 * it is unclear: Klyro's next write of that brief would change its lines.
 */
function findSection(body: string): { readonly kind: "found"; readonly lines: readonly string[] } | Exclude<ApprovedSection, { kind: "found" }> {
  const lines = body.split(/\r?\n/);
  const brief = findBlock(lines);
  if (brief !== undefined && brief.end === undefined) return { kind: "unclear" };
  const fences = new Fences();
  const starts: number[] = [];
  const ends: number[] = [];
  const briefs: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (fences.step(line) || (brief !== undefined && i > brief.start && i < brief.end)) continue;
    const text = line.trim();
    if (text === APPROVED_START) starts.push(i);
    else if (text === APPROVED_END) ends.push(i);
    else if (text === BRIEF_START) briefs.push(i);
  }
  const [start, end] = [starts[0], ends[0]];
  if (start === undefined && end === undefined) return { kind: "none" };
  if (start === undefined || end === undefined || starts.length > 1 || ends.length > 1 || end < start) return { kind: "unclear" };
  if (briefs.some((i) => i > start && i < end)) return { kind: "unclear" };
  return { kind: "found", lines: lines.slice(start + 1, end) };
}

/** Whether two bodies have their section in the same state: found with one hash, both none, or both unclear. */
export function sameSection(a: ApprovedSection, b: ApprovedSection): boolean {
  return a.kind === "found" && b.kind === "found" ? a.hash === b.hash : a.kind === b.kind;
}
