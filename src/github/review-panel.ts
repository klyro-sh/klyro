/**
 * What a stuck PR's review says, read when the Now page is built: who holds
 * the change request and, when that is the repo's AI reviewer, the open
 * findings of its last `@zuke/ai` panel comment. This read takes only
 * whether each review thread is resolved, never its text, so the panel's state
 * lines are the one place it finds a finding named.
 *
 * Every string here comes from GitHub, where any commenter can write, so it
 * is data: a panel counts only from the Bot that holds the change request,
 * the body is parsed field by field with a size cap, and every text is
 * escaped and cut before it reaches the page.
 */
import { z } from "zod";
import type { ChangeRef } from "../refs.js";
import { cut, safeText } from "../text.js";
import type { GitHubClient } from "./codehost.js";
import { githubParts } from "./refs.js";

/** One open finding of the AI reviewer's last panel. */
export interface ReviewFinding {
  readonly id: string;
  readonly severity: string;
  readonly title: string;
  readonly file: string;
  readonly line?: number;
  /** The worker argued it and the reviewer upheld it. */
  readonly contested: boolean;
}

/**
 * One GraphQL read of a PR's review state. Every text in it is display-ready:
 * text from GitHub went through `shown`, a login through `loginOf` and a
 * severity through `severityOf`. Each cleaner returns its own output
 * unchanged, so a caller that cleans again (views.ts does) shows the same text.
 */
export interface ReviewDetail {
  readonly title: string;
  readonly headSha: string;
  readonly reviewDecision: string | null;
  /** The newest change request by a writer, if any. */
  readonly requester?: { readonly login: string; readonly bot: boolean; readonly commit: string | null };
  /** The open findings of the requester's last panel; undefined when no panel was read. */
  readonly findings?: readonly ReviewFinding[];
  readonly panelFound: boolean;
  /** How many panels the requester posted, of the last 50 comments. */
  readonly rounds: number;
  readonly openThreads: number;
}

/** The longest panel body read, in UTF-16 units. */
const MAX_BODY = 65_536;
/** The most findings read from one reviewer's state line. */
const MAX_FINDINGS = 50;
/** The longest text shown from GitHub, in UTF-16 units. */
const MAX_SHOWN = 200;

const PANEL_MARKER = /^<[!]-- zuke-ai-review:panel/;
const STATE_LINE = /^<[!]-- zuke-ai-state@([A-Za-z0-9+/]+={0,2}):([A-Za-z0-9+/]+={0,2}) -->$/;
const FINDING_ID = /^[a-z0-9]{1,40}$/;

/** Text from GitHub, escaped and cut for the page. */
export function shown(text: string): string {
  return cut(safeText(text), MAX_SHOWN);
}

/** A severity word, or `unrated`. */
export function severityOf(text: string): string {
  return /^[a-z]{1,16}$/.test(text) ? text : "unrated";
}

/** A GitHub login, or `a reviewer`. */
export function loginOf(text: string): string {
  return /^[A-Za-z0-9-]{1,39}$/.test(text) ? text : "a reviewer";
}

const blockSchema = z.object({ findings: z.array(z.unknown()) });
const findingSchema = z.object({ id: z.string(), title: z.string(), severity: z.string(), status: z.string(), file: z.string() });

/**
 * The open findings of a panel body, or undefined when no state line passes.
 * Only the trailing run of state lines counts, so a line pasted mid-body is
 * ignored. For a repeated id the first one wins.
 */
export function parsePanel(body: string): ReviewFinding[] | undefined {
  if (body.length > MAX_BODY) return undefined;
  const lines = body.split("\n").map((line) => line.replace(/\r$/, ""));
  let end = lines.length;
  while (end > 0 && lines[end - 1]?.trim() === "") end -= 1;
  const states: string[] = [];
  for (let i = end - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!STATE_LINE.test(line)) break;
    states.unshift(line);
  }
  const locations = tableLocations(lines);
  const seen = new Set<string>();
  const out: ReviewFinding[] = [];
  let passed = false;
  for (const stateLine of states) {
    const data = STATE_LINE.exec(stateLine)?.[2];
    if (data === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    } catch {
      continue;
    }
    const block = blockSchema.safeParse(parsed);
    if (!block.success) continue;
    passed = true;
    for (const raw of block.data.findings.slice(0, MAX_FINDINGS)) {
      const f = findingSchema.safeParse(raw);
      if (!f.success) continue;
      const { id, title, severity, status, file } = f.data;
      if (!FINDING_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      if (status !== "open" && status !== "upheld") continue;
      const lineNumber = locations.get(`${id}\n${file}`);
      out.push({
        id,
        severity: severityOf(severity),
        title: shown(title),
        file: shown(file),
        ...(lineNumber !== undefined ? { line: lineNumber } : {}),
        contested: status === "upheld",
      });
    }
  }
  return passed ? out : undefined;
}

/**
 * Line numbers from the panel's tables: a row whose last two cells are a
 * `<file>:<n>` location and a `` `<id>` `` cell, keyed by id and file, so a
 * row naming another file gives no line. The first row wins.
 */
function tableLocations(lines: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    // A row starts and ends with a pipe, which leaves an empty cell at each end.
    const id = /^`([a-z0-9]{1,40})`$/.exec(cells.at(-2) ?? "")?.[1];
    const location = /^(.+):(\d{1,9})$/.exec(cells.at(-3) ?? "");
    if (id === undefined || location?.[1] === undefined || location[2] === undefined) continue;
    const key = `${id}\n${location[1]}`;
    if (!out.has(key)) out.set(key, Number(location[2]));
  }
  return out;
}

const REVIEW_QUERY = `
query KlyroReviewDetail($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      title headRefOid reviewDecision
      latestOpinionatedReviews(first: 20, writersOnly: true) { nodes { state submittedAt author { __typename login } commit { oid } } }
      reviewThreads(first: 100) { nodes { isResolved } }
      comments(last: 50) { nodes { author { __typename login } body } }
    }
  }
}`;

const authorSchema = z.object({ __typename: z.string(), login: z.string() }).nullable();
const responseSchema = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          title: z.string(),
          headRefOid: z.string(),
          reviewDecision: z.string().nullable(),
          latestOpinionatedReviews: z.object({
            nodes: z.array(z.object({ state: z.string(), submittedAt: z.string().nullable(), author: authorSchema, commit: z.object({ oid: z.string() }).nullable() }).nullable()),
          }),
          reviewThreads: z.object({ nodes: z.array(z.object({ isResolved: z.boolean() }).nullable()) }),
          comments: z.object({ nodes: z.array(z.object({ author: authorSchema, body: z.string() }).nullable()) }),
        })
        .nullable(),
    })
    .nullable(),
});

/** Reads a PR's review state in one GraphQL query, and the requester's last panel when the requester is a bot. */
export async function fetchReviewDetail(client: GitHubClient, pr: ChangeRef): Promise<ReviewDetail> {
  const parsed = responseSchema.safeParse(await client.graphql<unknown>(REVIEW_QUERY, { ...githubParts(pr) }));
  if (!parsed.success) throw new Error("GitHub answered the review read in an unexpected shape");
  const pull = parsed.data.repository?.pullRequest;
  if (pull === null || pull === undefined) throw new Error("GitHub has no such pull request");
  let newest: { login: string; bot: boolean; commit: string | null; at: string } | undefined;
  for (const review of pull.latestOpinionatedReviews.nodes) {
    if (review?.state !== "CHANGES_REQUESTED") continue;
    const at = review.submittedAt ?? "";
    if (newest !== undefined && at <= newest.at) continue;
    newest = { login: review.author?.login ?? "", bot: review.author?.__typename === "Bot", commit: review.commit?.oid ?? null, at };
  }
  const openThreads = pull.reviewThreads.nodes.filter((thread) => thread !== null && !thread.isResolved).length;
  const base = { title: shown(pull.title), headSha: shown(pull.headRefOid), reviewDecision: pull.reviewDecision === null ? null : shown(pull.reviewDecision), openThreads };
  if (newest === undefined) return { ...base, panelFound: false, rounds: 0 };
  const requester = { login: loginOf(newest.login), bot: newest.bot, commit: newest.commit === null ? null : shown(newest.commit) };
  // A panel counts only from a bot whose login needed no cleaning.
  if (!requester.bot || requester.login !== newest.login) return { ...base, requester, panelFound: false, rounds: 0 };
  const login = newest.login.toLowerCase();
  // The last 50 comments come oldest first.
  const panels = pull.comments.nodes.filter(
    (c) => c !== null && c.author?.__typename === "Bot" && c.author.login.toLowerCase() === login && PANEL_MARKER.test(c.body),
  );
  const last = panels.at(-1);
  const findings = last === undefined || last === null ? undefined : parsePanel(last.body);
  return findings === undefined
    ? { ...base, requester, panelFound: false, rounds: panels.length }
    : { ...base, requester, findings, panelFound: true, rounds: panels.length };
}
