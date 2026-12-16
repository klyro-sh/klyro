import { expect, it, vi } from "vitest";
import { tempDir } from "./helpers.js";
import { LinearTracker, queries } from "../src/linear/tracker.js";
import { linearRef, configureLinear } from "../src/linear/refs.js";
import { ticketUrl, ticketRepo, parseTicketRef } from "../src/refs.js";
import { githubParts } from "../src/github/refs.js";
import { isStartable } from "../src/tickets/model.js";
import { isFinished, needsClerk } from "../src/pipeline/clerk.js";
import { StatusConflictError } from "../src/tracker/tracker.js";

const team = "11111111-1111-1111-1111-111111111111";
const repo = "owner/project";
configureLinear({ team, repo, prefix: "ENG", workspace: "example" });
const ref = linearRef("ENG-2");
const issue = {
  id: "uuid", identifier: "ENG-2", title: "Test", team: { id: team }, state: { name: "Todo" },
  updatedAt: "2026-01-01T00:00:00Z", parent: { identifier: "ENG-1" }, description: "Body",
  labels: { nodes: [], pageInfo: { hasNextPage: false } }, inverseRelations: { nodes: [
    { type: "blocks", issue: { identifier: "ENG-3", state: { type: "started" } } },
  ], pageInfo: { hasNextPage: false } },
};
it("recognizes completed Linear tickets without a GitHub done label", async () => {
  const tracker = new LinearTracker(await tempDir(), "test", fake({ issue: { ...issue, state: { name: "Done" } } }));
  const { ticket } = await tracker.readTicket(ref);
  expect(isFinished(ticket)).toBe(true);
  expect(needsClerk(ticket)).toBe(false);
});

function fake(...values: unknown[]) {
  return vi.fn(async (_url: unknown, _options?: RequestInit) => Response.json({ data: values.shift() }));
}
it("keeps STR identifiers out of GitHub automation", () => {
  expect(linearRef(ticketUrl(ref) + "/slug")).toEqual(ref);
  expect(ticketRepo(ref)).toBe(repo);
  expect(() => linearRef("https://linear.app/other/issue/ENG-2")).toThrow();
  expect(() => githubParts(ref)).toThrow();
  expect(parseTicketRef("ENG-2")).toEqual(ref);
});
it("reads live parents, descriptions and blockers without making Todo startable", async () => {
  const tracker = new LinearTracker(await tempDir(), "test", fake({ issue }, { issue }));
  const { ticket, parent } = await tracker.readTicket(ref);
  expect(parent?.key).toBe("ENG-1");
  expect(ticket.blockedBy[0]?.ref.key).toBe("ENG-3");
  expect(isStartable(ticket)).toBe(false);
  expect((await tracker.readText(ref)).body).toBe("Body");
});
it("paginates, then reads private summaries offline without inventing descriptions or writes", async () => {
  const cache = await tempDir();
  const request = fake(
    { issues: { nodes: [issue], pageInfo: { hasNextPage: true, endCursor: "p" } } },
    { issues: { nodes: [{ ...issue, identifier: "ENG-1", parent: null }], pageInfo: { hasNextPage: false } } },
  );
  await new LinearTracker(cache, "test", request).list();
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body)).variables.after).toBe("p");
  const offline = new LinearTracker(cache);
  expect((await offline.readTrack(linearRef("ENG-1"), Date.now)).tickets[0]?.ref).toEqual(ref);
  await expect(offline.readText(ref)).rejects.toThrow("LINEAR_API_KEY");
  await expect(offline.setStatus(ref, "working")).rejects.toThrow("LINEAR_API_KEY");
});
it("rejects partial data and an unexpected team", async () => {
  const cache = await tempDir();
  await expect(new LinearTracker(cache, "test", async () => Response.json({ errors: [{}], data: { issue } })).readTicket(ref)).rejects.toThrow("partial");
  await expect(new LinearTracker(cache, "test", fake({ issue: { ...issue, team: { id: "other" } } })).readTicket(ref)).rejects.toThrow("outside");
});
const workflow = { team: { states: { nodes: [{ id: "s", name: "In Progress" }] } } };
it("rejects a stale transition before mutation", async () => {
  const request = fake(workflow, { issue });
  await expect(new LinearTracker(await tempDir(), "test", request).setStatus(ref, "working", { from: ["new"] })).rejects.toThrow(StatusConflictError);
  expect(request).toHaveBeenCalledTimes(2);
});
it("updates the exact issue UUID and verifies the returned state", async () => {
  const request = fake(workflow, { issue: { ...issue, inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } } }, { issueUpdate: { success: true, issue: { ...issue, state: { name: "In Progress" } } } });
  await new LinearTracker(await tempDir(), "test", request).setStatus(ref, "working", { from: ["ready"] });
  expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({ query: queries.update, variables: { id: "uuid", input: { stateId: "s" } } });
});
it("keeps live blockers through a track read and refuses a blocked claim", async () => {
  const parent = { ...issue, identifier: "ENG-1", parent: null };
  const request = fake({ issue: parent }, { issue: { children: { nodes: [issue], pageInfo: { hasNextPage: false } } } }, workflow, { issue });
  const tracker = new LinearTracker(await tempDir(), "test", request);
  const track = await tracker.readTrack(linearRef("ENG-1"), Date.now);
  expect(track.tickets[0]?.blockedBy[0]?.ref.key).toBe("ENG-3");
  await expect(tracker.setStatus(ref, "working", { from: ["ready"] })).rejects.toThrow(StatusConflictError);
  expect(request).toHaveBeenCalledTimes(4);
});
it("only trusts a body confirmed for this owner and issue", async () => {
  const owner = { viewer: { id: "local" } };
  const saved = { ...issue, description: "review" };
  const tracker = new LinearTracker(await tempDir(), "test", fake(owner, { issue }, { issueUpdate: { success: true, issue: saved } },
    owner, { issue: saved }, owner, { issue }));
  await tracker.writeBody(ref, "review");
  expect((await tracker.readBrief(ref)).editor).toBe("local");
  expect((await tracker.readBrief(ref)).editor).toBeUndefined();
});

import { join } from "node:path";
import { EventBus } from "../src/events/bus.js";
import { FakeClock } from "./helpers.js";
import { SearchCache } from "../src/github/search-cache.js";
import { createGitHubClient } from "../src/github/client.js";
import { fetchLinkedPulls } from "../src/github/pulls.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { createTrackers } from "../src/tracker/registry.js";
import { PipelineRunner } from "../src/pipeline/runner.js";
import { Clerk } from "../src/pipeline/clerk.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { briefHash, parseBrief, withBrief } from "../src/tickets/brief.js";
import { formatIssueRef } from "../src/tickets/ref.js";

it("claims a reviewed Linear child, starts its worker and closes it after a linked GitHub merge", async () => {
  const dir = await tempDir();
  const clock = new FakeClock();
  const parent = { ...issue, id: "p", identifier: "ENG-1", parent: null };
  let child = { ...issue, inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } };
  const names = ["Todo", "In Progress", "In Review", "Done"];
  const tracker = new LinearTracker(dir, "test", async (_, init) => {
    const { query, variables: v } = JSON.parse(String(init?.body));
    const reply = (data: unknown) => Response.json({ data });
    if (query === queries.viewer) return reply({ viewer: { id: "user" } });
    if (query === queries.detail) return reply({ issue: v.id === "ENG-1" ? parent : child });
    if (query === queries.children) return reply({ issue: { children: { nodes: [child], pageInfo: { hasNextPage: false } } } });
    if (query === queries.states) return reply({ team: { states: { nodes: names.map(name => ({ name, id: name })) } } });
    if (query !== queries.update || v.id !== child.id) throw new Error("Unexpected request");
    child = { ...child, state: { name: v.input.stateId ?? child.state.name }, description: v.input.description ?? child.description };
    return reply({ issueUpdate: { success: true, issue: child } });
  });
  const pr = { number: 42, state: "MERGED", headRefName: "klyro/ENG-2", headRefOid: "abc", baseRefName: "main",
    repository: { nameWithOwner: repo, defaultBranchRef: { name: "main" } }, body: "Linear: " + ticketUrl(ref),
    isCrossRepository: false, closingIssuesReferences: { totalCount: 0 }, commits: { nodes: [] },
    author: { login: "owner" }, mergeStateStatus: "CLEAN", latestOpinionatedReviews: { nodes: [] } };
  const client = createGitHubClient({ token: "fixture", throttle: false, fetch: async () =>
    Response.json({ data: { repository: { pullRequests: { nodes: [pr], pageInfo: { hasNextPage: false } } } } }) });
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(linearRef("ENG-1"), new Date(clock.now()));
  const tracks = new TrackService({ registry, clock, trackers: { ...createTrackers(client), linear: tracker },
    cache: new SearchCache({ dir, clock, spacingMs: 0 }) });
  const brief = parseBrief("## Goal\n\nG\n\n## Acceptance\n\n- a\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.", "read");
  await tracker.writeBody(ref, withBrief("", brief, briefHash(brief, ref)));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const started: string[] = [];
  const runner = new PipelineRunner({ tracks, clock, registry, stateDir: dir, events, config: { maxWorkingSessions: 1 },
    overlaps: { inFlight: async () => ({ tickets: [], accepted: [], notes: [] }) },
    sessions: { list: async () => [], startWorker: async ticket => {
      started.push(formatIssueRef(ticket));
      return { record: { name: "worker", ref: formatIssueRef(ticket), cwd: dir, role: "worker", startedAt: new Date(clock.now()).toISOString() }, state: "running" };
    } } });
  const result = await runner.run();
  expect(started, JSON.stringify(result)).toEqual(["ENG-2"]);
  expect(child.state.name).toBe("In Progress");
  await tracks.setStatus(ref, "review");
  const clerk = new Clerk({ tracks, registry, clock, stateDir: dir, events, state: new ClerkStateStore(join(dir, "clerk.json")),
    sessions: { list: async () => [], stop: vi.fn(), trustProblems: vi.fn(), answerTrust: vi.fn(), readScreen: vi.fn(), send: vi.fn() },
    pulls: { linked: t => fetchLinkedPulls(client, t), viewer: async () => "owner", merge: vi.fn(), body: async () => pr.body,
      closeIssue: t => tracker.closeTicket(t) } });
  const report = await clerk.run();
  expect(child.state.name, JSON.stringify(report)).toBe("Done");
  pr.body = "Linear: https://linear.app/example/issue/ENG-20";
  expect(await fetchLinkedPulls(client, ref)).toEqual([]);
});
