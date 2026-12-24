/**
 * The last callers of refs read through TicketRef: the MCP server, `klyro finding
 * promote` and `klyro finding add`. Their answers, stored records and GitHub
 * writes were captured on main, before those callers moved, in
 * test/fixtures/state-287/golden/; the move keeps them byte for byte.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { klyroFiles } from "../src/context.js";
import type { DecisionView, Inbox } from "../src/decisions/inbox.js";
import { parseDecision, type PublicDecision } from "../src/decisions/model.js";
import type { DecisionStore } from "../src/decisions/store.js";
import { findingsFile, type LoggedFinding } from "../src/findings.js";
import { promotedBody, sha256 } from "../src/findings-promote.js";
import { createMcpServer, type McpServices } from "../src/mcp/server.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { TrackService } from "../src/tracks/service.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const GOLDEN = join(import.meta.dirname, "fixtures", "state-287", "golden");
const RLO = "‮";
const NOW = "2026-12-10T12:00:00.000Z";

// The MCP server.

function ticket(n: number): Ticket {
  return {
    ref: parseTicketRef(`o/r#${n}`),
    title: `Ticket ${n}`,
    url: `https://github.com/o/r/issues/${n}`,
    closed: false,
    status: "ready",
    labels: ["klyro:ready"],
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
  };
}

const TRACK: Track = {
  ref: parseTicketRef("o/r#1"),
  title: "The track",
  url: "https://github.com/o/r/issues/1",
  closed: false,
  labelled: true,
  tickets: [ticket(2)],
  ticketsTruncated: false,
  fetchedAt: NOW,
};

/** A decision as test/mcp.test.ts builds one, its posted refs set after parsing, which refuses bad ones. */
function decision(id: string, refs: { track: string; ticket?: string; pr?: string }): PublicDecision {
  const posted = { ...sampleDecision({ id }), id, kind: "decision", important: false };
  const { rawPosted: _raw, ...rest } = parseDecision({ version: 1, status: "open", postedAt: NOW, digest: "x", posted });
  const { ticket: _ticket, pr: _pr, ...kept } = rest.posted;
  return { ...rest, posted: { ...kept, ...refs } } as PublicDecision;
}

const D1 = decision("d1", { track: "O/R#1", ticket: "https://github.com/O/R/issues/2", pr: `o/-r#5${RLO}` });
const D2 = decision("d2", { track: "not a ref", ticket: `o/-r#5${RLO}` });

interface Answer {
  readonly structuredContent?: unknown;
  readonly error?: unknown;
}

async function mcpWorld() {
  const reads: string[] = [];
  const filters: unknown[] = [];
  const seen = (ref: TicketRef) => reads.push(formatTicketRef(ref));
  const tracks: Pick<TrackService, "read" | "readTicket" | "readBrief"> = {
    read: async (ref) => {
      seen(ref);
      return { track: TRACK, fresh: true };
    },
    readTicket: async (ref) => {
      seen(ref);
      return { ticket: ticket(2), parent: TRACK.ref };
    },
    readBrief: async (ref) => {
      seen(ref);
      return { status: "new" };
    },
  };
  const store = {
    list: async (filter: unknown) => {
      filters.push(filter);
      return [D1, D2].map((d) => ({ ...d, rawPosted: {} }));
    },
  } as unknown as DecisionStore;
  const inbox: Pick<Inbox, "view" | "store"> = {
    view: async (): Promise<DecisionView> => ({ decision: D1, needsSignature: false, signOnPage: false, signature: { state: "unsigned" }, settled: false }),
    store,
  };
  const services: McpServices = {
    registry: { list: async () => [] },
    tracks: async () => tracks,
    inbox: async () => inbox,
    addFinding: () => Promise.reject(new Error("no writes in this test")),
    addFriction: () => Promise.reject(new Error("no writes in this test")),
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(services).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>): Promise<Answer> => {
    const result = (await client.callTool({ name, arguments: args })) as { structuredContent?: unknown; content: Array<{ text: string }>; isError?: boolean };
    if (result.isError === true) {
      const { code, field, retryable, message } = (JSON.parse(result.content[0]?.text ?? "{}") as { error: Record<string, unknown> }).error;
      return { error: { code, field, retryable, message } };
    }
    return { structuredContent: result.structuredContent };
  };
  return { call, reads, filters };
}

describe("the MCP server's refs, against the state-287 golden", () => {
  it("reads, refuses and escapes refs as on main", async () => {
    const { call, reads, filters } = await mcpWorld();
    const answers: Array<{ tool: string; args: Record<string, unknown>; answer: Answer }> = [];
    const ask = async (tool: string, args: Record<string, unknown>) => answers.push({ tool, args, answer: await call(tool, args) });
    for (const track of ["https://github.com/O/R/issues/1", "O/R#1", "o/-r#1"]) await ask("track_show", { track });
    for (const ticketText of ["https://github.com/O/R/issues/2", "O/R#2", "not a ref"]) await ask("ticket_show", { ticket: ticketText });
    for (const track of ["https://github.com/O/R/issues/1", "O/R#1", "o/-r#1"]) await ask("decisions_list", { track, all: true });
    await ask("decisions_list", { all: true });
    await ask("decision_show", { id: "d1" });
    const text = `${JSON.stringify({ answers, reads, filters }, null, 2)}\n`;
    expect(text).not.toContain(RLO);
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "mcp.json"));
  });
});

// `klyro finding promote` and `klyro finding add`, on test/findings-promote.test.ts's world.

/** Lock retries yield instead of moving time, so a run that waits on another never times out. */
class YieldClock extends FakeClock {
  override async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const idOf = (out: string) => /N-[0-9a-f]{6}/.exec(out)?.[0] ?? "";

async function setup() {
  const gh = new FakeGitHub();
  for (const ref of ["o/r#1", "o/r#3", "o/r#7", "x/y#1"]) gh.addIssue(ref, { labels: ["klyro:track"] });
  const paths = await tempPaths();
  const clock = new YieldClock();
  const registry = new TrackRegistry(klyroFiles.tracks(paths.configDir));
  for (const ref of ["o/r#1", "o/r#3", "x/y#1"]) await registry.add(parseTicketRef(ref), new Date(clock.now()));
  const as = (env: Record<string, string>) => async (...argv: string[]) => {
    let out = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: "t", ...env },
      paths,
      clock,
      run: fakeRunner(() => undefined).run,
      out: (text) => {
        out += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: gh.fetch.bind(gh) as typeof globalThis.fetch, throttle: false },
    });
    await program.parseAsync(["node", "klyro", "finding", ...argv]);
    return out;
  };
  const manager = as({ KLYRO_SESSION: "m1", KLYRO_ROLE: "manager" });
  const add = async (what: string, env: Record<string, string> = { KLYRO_SESSION: "w1" }) =>
    idOf(await as(env)("add", "o/r", "--priority", "low", "--where", "src/a.ts:12", what));
  const file = findingsFile(paths.stateDir);
  const stored = async () => (JSON.parse(await readFile(file, "utf8")) as { findings: LoggedFinding[] }).findings;
  const find = async (id: string) => {
    const finding = (await stored()).find((f) => f.id === id);
    if (finding === undefined) throw new Error(`no ${id}`);
    return finding;
  };
  /** An unfinished promotion as a run that stopped would leave it, as test/findings-promote.test.ts writes one. */
  const unfinished = async (id: string, fields: Partial<NonNullable<LoggedFinding["promoted"]>>) => {
    const all = await stored();
    const finding = all.find((f) => f.id === id);
    if (finding === undefined) throw new Error(`no ${id}`);
    const body = promotedBody(finding);
    finding.promoted = { track: "o/r#1", by: "m1", startedAt: NOW, body, bodyHash: sha256(body), ...fields };
    await writeFile(file, JSON.stringify({ version: 1, findings: all }, null, 2));
  };
  return { gh, manager, add, find, unfinished };
}

type World = Awaited<ReturnType<typeof setup>>;

/** One promote in a fresh world: what it printed or refused, its stored record, and the issues it made. Finding ids are random, so they read as <id>. */
async function promoteCase(track: string, prepare: (k: World, id: string) => Promise<void> = async () => {}) {
  const k = await setup();
  const id = await k.add("the comment about retries is stale");
  await prepare(k, id);
  const result = await k.manager("promote", id, "--track", track).then(
    (out) => ({ out }),
    (error: Error) => ({ error: error.message }),
  );
  const promoted = (await k.find(id)).promoted;
  const record = promoted === undefined ? null : { ...promoted, bodyHash: promoted.bodyHash === sha256(promoted.body) ? "<sha256 of body>" : promoted.bodyHash };
  return JSON.parse(JSON.stringify({ track, result, promoted: record, created: k.gh.created }).replaceAll(id, "<id>")) as unknown;
}

const subIssue = (k: World, parent: string, child: string) => {
  k.gh.addIssue(child);
  k.gh.issue(parent).subIssues.push(child);
};

describe("klyro finding promote and add, against the state-287 golden", () => {
  it("promotes, refuses and finishes as on main", async () => {
    const recordOn9 = (k: World, id: string) => k.unfinished(id, { track: "o/r#1", issue: "o/r#9" });
    const cases = {
      "1 new, short form": await promoteCase("O/R#1"),
      "2 new, link": await promoteCase("https://github.com/o/r/issues/1"),
      "3 another repo's track": await promoteCase("x/y#1"),
      "4 not a ref": await promoteCase("o/-r#1"),
      "5a unfinished, already linked, short form": await promoteCase("O/R#1", async (k, id) => {
        subIssue(k, "o/r#1", "o/r#9");
        await recordOn9(k, id);
      }),
      "5b unfinished, already linked, link": await promoteCase("https://github.com/O/R/issues/1", async (k, id) => {
        subIssue(k, "o/r#1", "o/r#9");
        await recordOn9(k, id);
      }),
      "6 unfinished, no parent": await promoteCase("O/R#1", async (k, id) => {
        k.gh.addIssue("o/r#9");
        await recordOn9(k, id);
      }),
      "7 unfinished, another parent": await promoteCase("O/R#1", async (k, id) => {
        subIssue(k, "o/r#7", "o/r#8");
        await k.unfinished(id, { track: "o/r#1", issue: "o/r#8" });
      }),
    };
    const k = await setup();
    const added: Record<string, unknown> = {};
    for (const ref of ["https://github.com/O/R/issues/5", "o/-r#5"]) {
      const id = await k.add(`noticed while on ${ref}`, { KLYRO_SESSION: "w1", KLYRO_ROLE: "worker", KLYRO_REF: ref });
      added[ref] = (await k.find(id)).seen.map((s) => ({ ticket: s.ticket ?? null }));
    }
    await expect(`${JSON.stringify({ promote: cases, findingAdd: added }, null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "promote.json"));
  });
});
