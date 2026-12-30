/** An in-memory Linear for tests of the Linear tracker and of what runs on it. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { type LinearSetup, mappingSchema } from "../src/linear/config.js";
import { operations } from "../src/linear/operations.js";
import { linearRef } from "../src/linear/refs.js";
import { commentId, LinearTracker } from "../src/linear/tracker.js";
import { type TicketRef, ticketShortId } from "../src/refs.js";
import type { OutgoingCheck } from "../src/secret-store/outgoing.js";
import { marksFor } from "../src/tracker/marks.js";
import type { SeedTicket, TrackerWorld } from "./tracker-contract.js";

export const mapping = mappingSchema.parse({ team: "11111111-1111-4111-8111-111111111111", prefix: "APP", workspace: "example", repo: "Zed/App" });
export const owner = "owner";
export const marks = marksFor("linear");
export const page = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
export const named = (name: string) => ({ id: name, name });
/** Linear shows a user by a display name, which is not the id `owner()` gives. */
export const shownName = (login: string) => `${login} by name`;
export const issueId = (key: string) => "APP-" + key.split("#")[1];

export function issue(identifier: string, seed: SeedTicket, index: number) {
  const statuses = seed.statuses ?? [];
  const labels = statuses.slice(0, -1).map(s => marks.status(s));
  if (seed.track) labels.push(marks.track);
  if (seed.askBeforeMerge) labels.push(marks.askBeforeMerge);
  const updatedAt = "2026-02-01T00:00:00.000Z";
  return {
    id: identifier, identifier, team: { id: mapping.team }, title: seed.title ?? identifier,
    description: seed.body ?? "", creator: { id: seed.author ?? owner }, createdAt: updatedAt, updatedAt,
    history: page(seed.editedBy ? [{ descriptionUpdatedBy: [{ id: seed.editedBy }] }] : []),
    documentContent: { id: identifier, updatedAt }, subIssueSortOrder: index,
    state: named(marks.status(seed.closed ? "done" : statuses.at(-1) ?? "new")),
    labels: page(labels.map(named)), parent: null as { identifier: string } | null,
    inverseRelations: page([] as Array<{ type: string; issue: { identifier: string; state: { type: string } } }>),
  };
}

/** Linear's API in memory, behind the real tracker. */
export async function linearWorld() {
  const dir = await mkdtemp(join(tmpdir(), "linear-contract-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const issues = new Map<string, ReturnType<typeof issue>>();
  const comments: Array<{ id: string; url: string; body: string; createdAt: string; user: { id: string; displayName: string } | null; botActor: { name: string | null } | null; externalUser: { displayName: string } | null; editedAt: string | null; issueId: string }> = [];
  const teamLabels = [marks.track];
  const createdLabels: string[] = [];
  const updates: unknown[] = [];
  /** The inputs of the issues Klyro created. */
  const creations: unknown[] = [];
  let tick = 0;
  const time = () => new Date(Date.UTC(2026, 2, 1, 0, 0, ++tick)).toISOString();
  function seed(key: string, data: SeedTicket = {}) {
    const id = issueId(key);
    const row = issue(id, data, issues.size);
    const blockers = (data.blockedBy ?? []).map(issueId);
    for (let i = 0; i < (data.hiddenBlockers ?? 0); i++) blockers.push("OTHER-" + (i + 1));
    row.inverseRelations.nodes = blockers.map(identifier => ({
      type: "blocks", issue: { identifier, state: { type: issues.get(identifier)?.state.name === "Done" ? "completed" : "started" } },
    }));
    issues.set(id, row);
    return linearRef(mapping, id);
  }
  function addComment(issueId: string, login: string, body: string) {
    const id = String(comments.length + 1);
    const row: (typeof comments)[number] = { issueId, id, url: "https://linear.app/example/comment/" + id, body, user: { id: login, displayName: shownName(login) }, botActor: null, externalUser: null, editedAt: null, createdAt: time() };
    comments.push(row);
    return row;
  }
  /** Puts a relation from one issue to another in place, as Linear lists it on the second. */
  function relate(from: string, type: string, to: string) {
    issues.get(to)!.inverseRelations.nodes.push({ type, issue: { identifier: from, state: { type: "started" } } });
  }
  const sent: string[] = [];
  /** What the read of a conversation answers for the cursor it was asked for, in place of the comments above. */
  const pages: { answer?: (after: string | null) => Response } = {};
  /** What an operation answers in place of the fake; undefined goes on with the fake. */
  const instead = new Map<string, () => Response | undefined>();
  /** The inputs of the relations Klyro created. */
  const relations: unknown[] = [];
  /** One relation per page, so that every read of two relations takes two. */
  const single = <T>(all: T[], after: string | null) => {
    const at = Number(after ?? 0);
    return { nodes: all.slice(at, at + 1), pageInfo: { hasNextPage: at + 1 < all.length, endCursor: String(at + 1) } };
  };
  const request: typeof fetch = async (_, options) => {
    const { query, variables: { id, input, filter, after } } = JSON.parse(String(options?.body));
    sent.push(query);
    const ok = (data: unknown) => Response.json({ data });
    const row = issues.get(id)!;
    const other = instead.get(query)?.();
    if (other !== undefined) return other;
    switch (query) {
      case operations.viewer.query: return ok({ viewer: { id: owner } });
      case operations.detail.query: return ok({ issue: row ?? null });
      case operations.children.query: return ok({ issue: { children: page([...issues.values()].filter(i => i.parent?.identifier === id)) } });
      case operations.labels.query: return ok({ team: { labels: page(teamLabels.map(named)) } });
      case operations.createLabel.query:
        teamLabels.push(input.name);
        createdLabels.push(input.name);
        return ok({ issueLabelCreate: { success: true, issueLabel: { id: input.name } } });
      case operations.states.query: return ok({ team: { states: { nodes: ["Backlog", "Todo", "In Progress", "In Review", "Done"].map(named) } } });
      case operations.createIssue.query: {
        creations.push(input);
        const ref = seed("Zed/App#" + (issues.size + 1), { title: input.title, body: input.description });
        const created = issues.get(ticketShortId(ref))!;
        if (input.parentId) created.parent = { identifier: input.parentId };
        created.labels.nodes.push(...(input.labelIds ?? []).map(named));
        return ok({ issueCreate: { success: true, issue: created } });
      }
      case operations.relationsTo.query:
        return ok({ issue: { inverseRelations: single(row.inverseRelations.nodes.map((r) => ({ type: r.type, issue: { id: r.issue.identifier } })), after) } });
      case operations.relationsFrom.query: {
        const from = [...issues.values()].flatMap((i) => i.inverseRelations.nodes.filter((r) => r.issue.identifier === id).map((r) => ({ type: r.type, relatedIssue: { id: i.id } })));
        return ok({ issue: { relations: single(from, after) } });
      }
      case operations.createRelation.query:
        relations.push(input);
        relate(input.issueId, input.type, input.relatedIssueId);
        return ok({ issueRelationCreate: { success: true } });
      case operations.updateIssue.query:
        updates.push(input);
        if (input.stateId) row.state = named(input.stateId);
        if (input.parentId) row.parent = { identifier: input.parentId };
        if (input.addedLabelIds) row.labels.nodes.push(...input.addedLabelIds.map(named));
        if (input.removedLabelIds) row.labels.nodes = row.labels.nodes.filter(l => !input.removedLabelIds.includes(l.id));
        if (input.description !== undefined) {
          row.description = input.description;
          row.documentContent.updatedAt = time();
          row.history.nodes.unshift({ descriptionUpdatedBy: [{ id: owner }] });
        }
        return ok({ issueUpdate: { success: true, issue: row } });
      case operations.issuesSince.query:
        return ok({ issues: page([...issues.values()].filter(i => i.creator.id === filter.creator.id.eq && i.createdAt >= filter.createdAt.gte)) });
      case operations.createComment.query: return ok({ commentCreate: { success: true, comment: addComment(input.issueId, owner, input.body) } });
      case operations.comments.query: return ok({ issue: { comments: page(comments.filter(c => c.issueId === id)) } });
      case operations.conversation.query:
        return pages.answer?.(after) ?? ok({ issue: { comments: page(comments.filter(c => c.issueId === id).reverse()) } });
      default: throw new Error("Unexpected operation");
    }
  };
  /** The check of what the tracker sends; none until a test sets one. */
  const sending: { check?: OutgoingCheck } = {};
  const setup: LinearSetup = {
    mapping: () => mapping,
    key: () => "fixture",
    cacheDir: dir,
    get outgoing() {
      return sending.check;
    },
  };
  return {
    sending, request, comments,
    tracker: new LinearTracker(setup, request), owner, seed, issues, dir, teamLabels, createdLabels, updates, creations, sent, pages, shownName, instead, relations, relate,
    // Linear gives no text per edit.
    hasBodyHistory: false,
    editBodyAs(ref: TicketRef, login: string, body: string) {
      const row = issues.get(ticketShortId(ref))!;
      row.description = body;
      row.documentContent.updatedAt = time();
      row.history.nodes.unshift({ descriptionUpdatedBy: [{ id: login }] });
    },
    commentAs(ref: TicketRef, login: string, body: string) {
      return { id: commentId(addComment(ticketShortId(ref), login, body).id) };
    },
    editCommentAs(ref: TicketRef, id: number, _login: string, body: string) {
      const row = comments.find(c => c.issueId === ticketShortId(ref) && commentId(c.id) === id)!;
      row.body = body;
      row.editedAt = time();
    },
  } satisfies TrackerWorld & Record<string, unknown>;
}
