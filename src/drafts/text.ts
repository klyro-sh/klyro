import { canonicalJson } from "../decisions/model.js";
import { othersLines } from "../text.js";
import { contentSchema, type DraftContent, type DraftRevision, type DraftTicket } from "./model.js";

/**
 * A draft as text for a person to read: the Markdown of one revision, and the
 * difference between two contents. Neither is ever parsed back. Every stored
 * text is other people's: control and hidden characters print as escapes, and
 * no text can pose as a line Klyro wrote.
 */

/** A stored text in a fenced block of its own, whose fence is longer than any run of backticks in it. */
function block(text: string): string[] {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [fence, ...othersLines(text), fence, ""];
}

const NONE = ["None.", ""];

/** Klyro's own word for a text, then the text. */
function labelled(label: string, text: string): string[] {
  return text === "" ? [`${label}: none`, ""] : [`${label}:`, "", ...block(text)];
}

function labelledList(label: string, texts: readonly string[]): string[] {
  return texts.length === 0 ? [`${label}: none`, ""] : [`${label}:`, "", ...texts.flatMap(block)];
}

/** Ids need no block: their pattern leaves nothing that could pose as anything else. */
const idList = (label: string, ids: readonly string[]): string[] => [`${label}: ${ids.length === 0 ? "none" : ids.join(", ")}`, ""];

function section<T>(heading: string, items: readonly T[], print: (item: T, index: number) => string[]): string[] {
  return [`## ${heading}`, "", ...(items.length === 0 ? NONE : items.flatMap(print))];
}

const prose = (heading: string, text: string): string[] => [`## ${heading}`, "", ...(text === "" ? NONE : block(text))];

function ticketMarkdown(ticket: DraftTicket): string[] {
  return [
    `### Ticket ${ticket.id}`,
    "",
    ...labelled("Title", ticket.title),
    ...labelled("Repository", ticket.repository),
    ...labelled("Problem", ticket.problem),
    ...labelled("Outcome", ticket.outcome),
    ...labelledList("Acceptance", ticket.acceptance),
    ...labelledList("Out of scope", ticket.outOfScope),
    ...idList("Covers", ticket.covers),
    ...idList("Depends on", ticket.dependsOn),
  ];
}

/** One revision as Markdown, every field and ticket under a heading of its own. */
export function draftMarkdown(revision: DraftRevision): string {
  const { content, author } = revision;
  const lines = [
    `# Draft ${revision.draft}, revision ${revision.number}`,
    "",
    `Hash: ${revision.hash}`,
    "",
    `Time: ${revision.at}`,
    "",
    ...(author.kind === "owner" ? ["Author: the owner", ""] : labelled("Author, a session", author.session)),
    ...labelled("Summary", revision.summary),
    ...prose("Title", content.title),
    ...prose("Objective", content.objective),
    ...prose("Background", content.background),
    ...prose("Approach", content.approach),
    ...section("Requirements", content.requirements, (r) => [`### Requirement ${r.id}`, "", ...block(r.text)]),
    ...section("Non-goals", content.nonGoals, block),
    ...section("Assumptions", content.assumptions, block),
    ...section("Repositories", content.repositories, block),
    ...section("Repositories only read", content.references, block),
    ...section("Decisions", content.decisions, (d, i) => [
      `### Decision ${i + 1}`,
      "",
      ...labelled("Decision", d.decision),
      ...labelled("Reason", d.reason),
      ...d.alternatives.flatMap((a, j) => [...labelled(`Alternative ${j + 1}`, a.option), ...labelled("Why not", a.whyNot)]),
    ]),
    ...section("Risks", content.risks, (r, i) => [`### Risk ${i + 1}`, "", ...labelled("Risk", r.risk), ...labelled("Mitigation", r.mitigation)]),
    ...section("Open questions", content.openQuestions, (q, i) => [`### Question ${i + 1}`, "", `Blocking: ${q.blocking ? "yes" : "no"}`, "", ...block(q.question)]),
    ...section("Evidence", content.evidence, (e, i) => [
      `### Evidence ${i + 1}`,
      "",
      ...labelled("Repository", e.repository),
      ...labelled("Commit", e.commit),
      ...labelled("Path", e.path),
      ...(e.line === undefined ? [] : [`Line: ${e.line}`, ""]),
      ...labelled("Note", e.note),
    ]),
    ...section("Tickets", content.tickets, ticketMarkdown),
  ];
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Lines under a first line that starts with `first`, the rest indented as far. */
function hang(first: string, lines: readonly string[]): string[] {
  return lines.map((line, i) => `${i === 0 ? first : " ".repeat(first.length)}${line}`);
}

/**
 * A value as lines: each list item behind `* `, each key at its object's own
 * indent, and a text's further lines deeper than its key, so that no line of
 * a text can pose as another item or key.
 */
function valueLines(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(itemLines);
  if (value === null || typeof value !== "object") return othersLines(String(value));
  return Object.entries(value).flatMap(([key, inner]) => {
    if (Array.isArray(inner)) return [`${key}:`, ...valueLines(inner).map((line) => `  ${line}`)];
    const [first = "", ...rest] = valueLines(inner);
    return [`${key}: ${first}`, ...rest.map((line) => `  ${line}`)];
  });
}

const itemLines = (item: unknown): string[] => hang("* ", valueLines(item));

/** The items of `items` that `others` does not hold, a repeated one as often as it is missing there. */
function missingFrom(others: readonly unknown[], items: readonly unknown[]): { missing: unknown[]; kept: string[] } {
  const left = new Map<string, number>();
  for (const other of others) left.set(canonicalJson(other), (left.get(canonicalJson(other)) ?? 0) + 1);
  const missing: unknown[] = [];
  const kept: string[] = [];
  for (const item of items) {
    const key = canonicalJson(item);
    const count = left.get(key) ?? 0;
    if (count === 0) missing.push(item);
    else {
      left.set(key, count - 1);
      kept.push(key);
    }
  }
  return { missing, kept };
}

const removed = (lines: readonly string[]): string[] => lines.map((line) => `- ${line}`);
const added = (lines: readonly string[]): string[] => lines.map((line) => `+ ${line}`);

/** One field's change under its name, or nothing when it did not change. */
function fieldDiff(name: string, older: unknown, newer: unknown): string[] {
  if (canonicalJson(older) === canonicalJson(newer)) return [];
  if (!Array.isArray(older) || !Array.isArray(newer)) return [name, ...removed(valueLines(older)), ...added(valueLines(newer))];
  const gone = missingFrom(newer, older);
  const come = missingFrom(older, newer);
  const moved = canonicalJson(gone.kept) !== canonicalJson(come.kept);
  if (gone.missing.length === 0 && come.missing.length === 0) return [`${name}: only the order changed`];
  return [moved ? `${name}: the order changed too` : name, ...removed(gone.missing.flatMap(itemLines)), ...added(come.missing.flatMap(itemLines))];
}

const hasRepeatedId = (tickets: readonly DraftTicket[]): boolean => new Set(tickets.map((t) => t.id)).size !== tickets.length;

function ticketsDiff(older: readonly DraftTicket[], newer: readonly DraftTicket[]): string[] {
  // An id that two tickets share names neither, so the tickets are compared whole.
  if (hasRepeatedId(older) || hasRepeatedId(newer)) return fieldDiff("tickets", older, newer);
  const before = new Map(older.map((t) => [t.id, t]));
  const after = new Map(newer.map((t) => [t.id, t]));
  const order = (tickets: readonly DraftTicket[], other: ReadonlyMap<string, DraftTicket>) => tickets.filter((t) => other.has(t.id)).map((t) => t.id);
  return [
    ...(canonicalJson(order(older, after)) === canonicalJson(order(newer, before)) ? [] : ["tickets: the order changed"]),
    ...older.filter((t) => !after.has(t.id)).flatMap((t) => [`ticket ${t.id}: removed`, ...removed(valueLines(t))]),
    ...newer.flatMap((ticket) => {
      const old = before.get(ticket.id);
      if (old === undefined) return [`ticket ${ticket.id}: added`, ...added(valueLines(ticket))];
      return (Object.keys(ticket) as Array<keyof DraftTicket>).flatMap((key) => fieldDiff(`ticket ${ticket.id}: ${key}`, old[key], ticket[key]));
    }),
  ];
}

/**
 * What changed from one content to the other, as lines of plain text by
 * field: the field's name, its old lines behind `- ` and its new ones behind
 * `+ `. A list's items and a draft's tickets show whole or not at all. No
 * lines when nothing changed.
 */
export function draftDiff(older: DraftContent, newer: DraftContent): string[] {
  return (Object.keys(contentSchema.shape) as Array<keyof DraftContent>).flatMap((field) =>
    field === "tickets" ? ticketsDiff(older.tickets, newer.tickets) : fieldDiff(field, older[field], newer[field]),
  );
}
