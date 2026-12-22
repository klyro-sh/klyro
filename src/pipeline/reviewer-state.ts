import type { FindingComment, FindingThreadsRead } from "../codehost/codehost.js";

/**
 * The AI reviewer's stored state, read from its own PR comment: the hidden
 * `zuke-ai-state` blocks `@zuke/ai` writes (state.js, panel.js and
 * report.js of that package). This is an internal format of a dev
 * dependency, so everything here fails closed: what does not validate is
 * left out, and test/held-findings.test.ts pins the format with fixtures.
 * The held-finding flow (held-findings.ts) reads it through `reviewerStates`.
 */

export const SEVERITIES = ["none", "low", "medium", "high", "critical"] as const;
export type FindingSeverity = (typeof SEVERITIES)[number] | "unknown";
export const SAFE_PATH = /^[A-Za-z0-9._/-]{1,300}$/;

export function sameLogin(a: string, b: string): boolean {
  return a !== "" && a.toLowerCase() === b.toLowerCase();
}

export function time(at: string): number {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

const STATE_STATUSES = ["open", "upheld", "dismissed", "accepted", "fixed", "refuted"] as const;
export type StateStatus = (typeof STATE_STATUSES)[number];

/** One finding as a reviewer's state block stores it, after validation. */
export interface StateFinding {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly status: StateStatus;
  readonly path?: string;
  /** The reviewer's reason for its verdict: model text, data only. */
  readonly rationale?: string;
}

/** The newest state one AI reviewer stored in its PR comment. */
export interface ReviewerState {
  /** The name the comment's marker gives. */
  readonly reviewer: string;
  /** The comment's author: a Bot login. */
  readonly by: string;
  /** The comment's time: when it was last edited, or else posted. */
  readonly at: string;
  /** The accept command's mention, from the comment's last Commands block. */
  readonly mention?: string;
  readonly findings: readonly StateFinding[];
}

/** The reviewer comment's marker, the whole first line (hosts/types.js:64-80 of `@zuke/ai`). */
const REVIEW_MARKER = /^<!-- zuke-ai-review:([^\n]{1,100}) -->$/;
/** A state block, untagged or tagged with base64 of a reviewer's name (state.js:111-114 of `@zuke/ai`). */
const STATE_BLOCK = /<!-- zuke-ai-state(?:@([A-Za-z0-9+\/=]+))?:([A-Za-z0-9+\/=]+) -->/g;
const COMMANDS_START = "<details><summary>Commands</summary>";
const COMMANDS_END = "</details>";
/** The Commands table's accept row, anchored to the row's start so a finding title in another table cannot plant one. */
const COMMANDS_ACCEPT = /^\| `(@[A-Za-z0-9][A-Za-z0-9-]{0,38}) accept <id> <reason>` \|/;
const STATE_ID = /^[0-9a-z]{1,16}$/;

/** The body's lines, split on "\n" only, each without one trailing "\r". */
function rawLines(body: string): string[] {
  return body.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** The name a block's tag decodes to, only when the tag is that name's canonical base64; else undefined. */
function tagName(tag: string): string | undefined {
  try {
    const name = utf8(Buffer.from(tag, "base64"));
    return Buffer.from(name, "utf8").toString("base64") === tag ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The mention in the last Commands block's accept row, or undefined. */
function commandsMention(text: readonly string[]): string | undefined {
  const start = text.lastIndexOf(COMMANDS_START);
  if (start < 0) return undefined;
  const end = text.indexOf(COMMANDS_END, start + 1);
  if (end < 0) return undefined;
  let mention: string | undefined;
  for (const line of text.slice(start + 1, end)) mention = COMMANDS_ACCEPT.exec(line)?.[1] ?? mention;
  return mention;
}

/** The findings of one state block, validated field by field; undefined when the block does not decode. */
function stateFindings(block: string): StateFinding[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8(Buffer.from(block, "base64")));
  } catch {
    return undefined;
  }
  const list = (parsed as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list)) return undefined;
  const out: StateFinding[] = [];
  for (const item of list as unknown[]) {
    if (item === null || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    if (typeof f["id"] !== "string" || !STATE_ID.test(f["id"]) || typeof f["title"] !== "string") continue;
    const status = f["status"];
    if (typeof status !== "string" || !(STATE_STATUSES as readonly string[]).includes(status)) continue;
    const severity = f["severity"];
    const file = f["file"];
    const rationale = f["rationale"];
    out.push({
      id: f["id"],
      title: f["title"],
      severity: typeof severity === "string" && (SEVERITIES as readonly string[]).includes(severity) ? (severity as FindingSeverity) : "unknown",
      status: status as StateStatus,
      ...(typeof file === "string" && SAFE_PATH.test(file) ? { path: file } : {}),
      ...(typeof rationale === "string" ? { rationale } : {}),
    });
  }
  return out;
}

/** A panel's marker name: `panel:` and its members' names, joined by ` + ` (panel.js `panelHas` of `@zuke/ai`). */
const PANEL_PREFIX = "panel:";
const PANEL_SEPARATOR = " + ";

/** Whether no one but its own Bot author edited the comment; an edit whose editor GitHub does not name counts as someone else's. */
function editedOnlyByAuthor(comment: FindingComment): boolean {
  if (comment.editedAt === undefined && comment.editedBy === undefined) return true;
  return comment.editedBy !== undefined && comment.editedByBot === true && sameLogin(comment.editedBy, comment.author);
}

/**
 * The newest stored state of each AI reviewer on the PR, from the newest Bot
 * comment that opens with each marker. A newest comment someone else edited
 * gives no state. A single reviewer's state is the last block that is
 * untagged or tagged with the marker's name. A panel's comment
 * (`panel:<a> + <b>`) holds one state per member: the last block tagged with
 * that member's name, as that member's state. Anything that does not validate
 * is left out. Pure.
 */
export function reviewerStates(read: FindingThreadsRead): ReviewerState[] {
  // One newest comment per reviewer name, across its own marker and any panel it sits on: a newer panel
  // comment without a member's block means that member has no state, not a reason to look further back.
  const newestByReviewer = new Map<string, { comment: FindingComment; at: string; panel: boolean }>();
  for (const comment of read.comments) {
    if (!comment.bot) continue;
    const name = REVIEW_MARKER.exec(rawLines(comment.body)[0] ?? "")?.[1];
    if (name === undefined) continue;
    const panel = name.startsWith(PANEL_PREFIX);
    const at = comment.editedAt ?? comment.at;
    for (const reviewer of panel ? name.slice(PANEL_PREFIX.length).split(PANEL_SEPARATOR) : [name]) {
      if (reviewer === "") continue;
      const seen = newestByReviewer.get(reviewer);
      if (seen === undefined || time(at) >= time(seen.at)) newestByReviewer.set(reviewer, { comment, at, panel });
    }
  }
  const states: ReviewerState[] = [];
  for (const [reviewer, { comment, at, panel }] of newestByReviewer) {
    // A newest comment someone else edited gives no state: falling back to an older one could revive a stale ruling.
    if (!editedOnlyByAuthor(comment)) continue;
    const block = [...comment.body.matchAll(STATE_BLOCK)].filter((m) => (m[1] === undefined ? !panel : tagName(m[1]) === reviewer)).at(-1);
    const findings = block === undefined ? undefined : stateFindings(block[2] ?? "");
    if (findings === undefined) continue;
    const mention = commandsMention(rawLines(comment.body));
    states.push({ reviewer, by: comment.author, at, ...(mention !== undefined ? { mention } : {}), findings });
  }
  return states;
}
