/**
 * A brief that names the secrets its worker needs (klyro-sh/klyro#1191): which
 * problems Klyro finds, and which writes and moves to ready they stop.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { ContextDeps } from "../src/context.js";
import { EnvironmentStore } from "../src/environments/store.js";
import { createGitHubClient } from "../src/github/client.js";
import { SearchCache } from "../src/github/search-cache.js";
import { portalActions } from "../src/web/actions.js";
import { parseTicketRef } from "../src/refs.js";
import { briefHash, parseBrief, withBrief } from "../src/tickets/brief.js";
import { type BriefSecretsCheck, briefSecretsCheck } from "../src/tickets/brief-secrets.js";
import { createTrackers } from "../src/tracker/registry.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { entry } from "./egress-serve-fakes.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { signedEnvironments } from "./signed-environments.js";

const TRACK = parseTicketRef("acme/app#1");
const TICKET = "acme/app#2";
const PLAIN = `## Goal

Make the thing.

## Acceptance

- \`x --y\` prints Z

## Security

None: the change only rewords a help line.

## Out of scope

None.

## Accepted edge cases

None.
`;
const NAMING = `secrets: openai\n\n${PLAIN}`;

const NOT_THERE = "openai is not in the environment prod";
const NO_VALUE = "openai of prod has no value stored";
const NOT_COUNTING = "openai of prod does not count; the Environments page says why";
const UNBOUND = "no environment is bound to the ticket's track or repo";
const BINDING = "the binding of the ticket's track or repo does not count; the Environments page says why";
const NO_TRACK = "the ticket is on no track here, so its worker gets no secrets";
const unread = (what: string) => `Klyro cannot tell which secrets there are: ${what} cannot be read`;
const listed = (...problems: string[]) => `Its worker would not get these secrets:\n${problems.map((p) => `- ${p}\n`).join("")}`;
const refusal = (...problems: string[]) =>
  `${TICKET} cannot be ready. ${listed(...problems)}` +
  "Ask the owner with a decision (they add a secret on the Environments page and store its value with klyro secret set), or take the name out of the brief's secrets: line.";

/** An entry whose every part would show in an output that says too much. */
const MARKED = entry("marker-secret", { hosts: ["marker-host.example.com"], header: "X-Marker-Header", variable: "MARKER_VARIABLE" });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the check of a brief's secrets", () => {
  /** The environment `prod`, bound to the track, and a secret store that can only list its names. */
  async function world(names: readonly string[] = ["openai", "stripe"]) {
    const owner = await signedEnvironments(await tempPaths());
    for (const name of ["prod", "test"]) await owner.store.create(name);
    await owner.bind("prod");
    const list = vi.fn(async () => [...names]);
    const check = briefSecretsCheck({ environments: owner.store, store: { list } });
    return { ...owner, list, problems: (...asked: string[]) => check(TRACK, "acme/app", asked) };
  }

  it("finds no problem when each secret counts and has a value", async () => {
    const w = await world();
    for (const name of ["openai", "stripe"]) await w.put("prod", entry(name));
    expect(await w.problems("openai", "stripe")).toEqual([]);
  });

  it("gives one problem per secret, and none for one that is there", async () => {
    const w = await world(["openai"]);
    for (const name of ["openai", "resend", "stripe"]) await w.put("prod", entry(name));
    await w.edit((json) => (json.environments.prod.secrets.stripe.header = "X-Other"));
    expect(await w.problems("absent", "openai", "resend", "stripe")).toEqual([
      "absent is not in the environment prod",
      "resend of prod has no value stored",
      "stripe of prod does not count; the Environments page says why",
    ]);
  });

  it("says when nothing is bound, also on purpose, and when the binding does not count", async () => {
    const w = await world();
    await w.edit((json) => (json.tracks["acme/app#1"].environment = "test"));
    expect(await w.problems("openai", "stripe")).toEqual([BINDING]);
    await w.store.bindNone(TRACK);
    expect(await w.problems("openai", "stripe")).toEqual([UNBOUND]);
    await w.store.unbind({ kind: "track", target: "acme/app#1" });
    expect(await w.problems("openai")).toEqual([UNBOUND]);
    expect(w.list).not.toHaveBeenCalled();
  });

  it("takes the track's binding before the repo's", async () => {
    const w = await world();
    await w.put("test", entry("openai"));
    await w.bind("test", { kind: "repo", target: "acme/app" });
    expect(await w.problems("openai")).toEqual([NOT_THERE]);
    await w.bind("test");
    expect(await w.problems("openai")).toEqual([]);
    await w.edit((json) => delete json.tracks["acme/app#1"]);
    expect(await w.problems("openai", "stripe")).toEqual(["stripe is not in the environment test"]);
  });

  it("counts a secret that a broker command that counts uses, also when its own entry does not", async () => {
    const w = await world(["openai"]);
    const command = { command: "report", program: "/opt/homebrew/bin/psql", args: ["--no-psqlrc"], variables: [{ variable: "DB_USER", secret: "resend" }, { variable: "PGPASSWORD", secret: "openai" }] };
    await w.putCommand("prod", command);
    expect(await w.problems("openai", "resend")).toEqual(["resend of prod has no value stored"]);
    await w.put("prod", entry("openai"));
    await w.edit((json) => (json.environments.prod.secrets.openai.header = "X-Other"));
    expect(await w.problems("openai")).toEqual([]);
    await w.edit((json) => (json.environments.prod.commands.report.args = []));
    expect(await w.problems("openai", "resend")).toEqual([NOT_COUNTING, "resend is not in the environment prod"]);
  });

  it("names no other secret that has the same variable", async () => {
    const w = await world();
    await w.put("prod", { ...MARKED, variable: "SHARED_KEY" });
    let other: unknown;
    await w.edit((json) => (other = json.environments.prod.secrets["marker-secret"]));
    await w.store.removeSecret("prod", "marker-secret");
    await w.put("prod", entry("openai", { variable: "SHARED_KEY" }));
    await w.edit((json) => (json.environments.prod.secrets["marker-secret"] = other));
    const got = await w.store.forTicket(TRACK, "acme/app");
    expect(got.kind === "environment" && got.refused).toContainEqual({ secret: "openai", why: "the secret marker-secret has the same variable" });
    expect(await w.problems("openai")).toEqual([NOT_COUNTING]);
  });

  it("gives a problem without the error when the environments or the store cannot be read", async () => {
    const w = await world();
    await w.put("prod", entry("openai"));
    w.list.mockRejectedValueOnce(new Error("MARKER"));
    expect(await w.problems("openai")).toEqual([unread("the secret store")]);
    await writeFile(w.store.file, "MARKER");
    expect(await w.problems("openai")).toEqual([unread("the environments")]);
  });
});

/** A track with one ticket on a fake GitHub, and the owner's environment `prod` with one secret the brief does not name. */
async function tracker({ status = "new", registered = true, body = "As a user I want X." }: { status?: string; registered?: boolean; body?: string } = {}) {
  const gh = new FakeGitHub();
  gh.repoLabels.set("acme/app", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((name) => `klyro:${name}`)));
  gh.addIssue("acme/app#1", { title: "Track", subIssues: [TICKET] });
  gh.addIssue(TICKET, { title: "Ticket", labels: [`klyro:${status}`], body });
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
  if (registered) await registry.add(TRACK, new Date(0));
  let parentFails = false;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    parentFails && String(init?.body).includes("query KlyroTicket")
      ? new Response(JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "MARKER" }] }), { status: 200, headers: { "content-type": "application/json" } })
      : gh.fetch(input, init)) as typeof globalThis.fetch;
  return {
    gh,
    paths,
    registry,
    fetch,
    failParent: () => {
      parentFails = true;
    },
    /** Every request that changes something. */
    writes: () => gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql"),
    parentReads: () => gh.requests.filter((r) => r.operation === "KlyroTicket"),
  };
}

const reviewed = (text: string) => withBrief("", parseBrief(text, "write"), briefHash(parseBrief(text, "write"), parseTicketRef(TICKET)));

describe("the commands and the page", () => {
  async function world(options: Parameters<typeof tracker>[0] = {}) {
    const t = await tracker(options);
    const owner = await signedEnvironments(t.paths);
    await owner.store.create("prod");
    await owner.put("prod", MARKED);
    await owner.bind("prod");
    const secrets = new FakeSecretStore();
    await secrets.write("marker-secret", "MARKER-value-of-a-secret");
    const deps = {
      env: { GITHUB_TOKEN: "t" },
      paths: t.paths,
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined)).run,
      clock: new FakeClock(),
      github: { fetch: t.fetch, throttle: false },
      secretStore: secrets,
    } satisfies ContextDeps;
    /** What the command printed, its error, and whether it exits 1. Whatever it says holds nothing the brief does not name. */
    const klyro = async (text: string, ...argv: string[]) => {
      let out = "";
      let failed = false;
      const program = buildProgram({ ...deps, out: (printed) => void (out += printed), fail: () => void (failed = true), interactive: async () => 0, stdin: async () => text });
      program.exitOverride();
      const error = await program.parseAsync(["node", "klyro", ...argv]).then(
        () => undefined,
        (e: Error) => e.message,
      );
      expect(`${out}${error}`).not.toMatch(/marker/i);
      return { out, error, failed: failed || error !== undefined };
    };
    const write = async (text: string, ...more: string[]) => {
      const record = join(t.paths.stateDir, "..", "review.json");
      await writeFile(record, JSON.stringify({ briefSha256: briefHash(parseBrief(text, "write"), parseTicketRef(TICKET)), premise: [], findings: [] }));
      return klyro(text, "brief", "write", TICKET, "--file", "-", "--reviewed", record, ...more);
    };
    return {
      ...t,
      ...owner,
      secrets,
      klyro,
      write,
      page: portalActions(deps),
      /** The owner adds the secret the brief names. */
      give: async () => {
        await owner.put("prod", entry("openai"));
        await secrets.write("openai", "a-value-of-the-secret");
      },
    };
  }

  it("refuse --ready before anything is written while a secret is missing, and take it once it is there", async () => {
    const w = await world();
    expect(await w.write(NAMING, "--ready")).toEqual({ out: "", error: refusal(NOT_THERE), failed: true });
    expect(w.writes()).toEqual([]);
    await w.put("prod", entry("openai"));
    expect((await w.write(NAMING, "--ready")).error).toBe(refusal(NO_VALUE));
    expect(w.writes()).toEqual([]);
    await w.give();
    expect(await w.write(NAMING, "--ready")).toEqual({ out: `Wrote the brief of ${TICKET}; it is ready.\n`, error: undefined, failed: false });
    expect(w.gh.issue(TICKET).labels).toEqual(["klyro:ready"]);
    expect(w.gh.issue(TICKET).body).toContain("secrets: openai\n\n## Goal");
  });

  it("name every problem in one refusal, one per line", async () => {
    const w = await world();
    expect((await w.write(`secrets: stripe, openai\n\n${PLAIN}`, "--ready")).error).toBe(refusal(NOT_THERE, "stripe is not in the environment prod"));
  });

  it("refuse a revision of a ready ticket in the same way", async () => {
    const w = await world({ status: "ready", body: reviewed(PLAIN) });
    expect((await w.write(NAMING, "--note", "needs a key")).error).toBe(refusal(NOT_THERE));
    expect(w.writes()).toEqual([]);
    await w.give();
    expect(await w.write(NAMING, "--note", "needs a key")).toMatchObject({ out: `Revised the brief of ${TICKET}.\n`, failed: false });
  });

  it.each(["new", "working"])("write the brief of a %s ticket without --ready, and print the problem", async (status) => {
    const w = await world({ status });
    expect(await w.klyro(NAMING, "brief", "write", TICKET, "--file", "-")).toEqual({ out: `Wrote the brief of ${TICKET}.\n${listed(NOT_THERE)}`, error: undefined, failed: false });
    expect(w.gh.issue(TICKET).body).toContain("secrets: openai");
    expect(w.gh.issue(TICKET).labels).toEqual([`klyro:${status}`]);
  });

  it.each(["new", "held"])("move a %s ticket to ready only when its worker gets the secrets", async (status) => {
    const w = await world({ status, body: reviewed(NAMING) });
    expect((await w.klyro("", "ticket", "status", TICKET, "ready")).error).toBe(refusal(NOT_THERE));
    await expect(w.page.setTicketStatus(TICKET, "ready")).rejects.toThrow(refusal(NOT_THERE));
    expect(w.writes()).toEqual([]);
    await w.give();
    expect((await w.klyro("", "ticket", "status", TICKET, "ready")).failed).toBe(false);
    expect(w.gh.issue(TICKET).labels).toEqual(["klyro:ready"]);
    w.gh.issue(TICKET).labels = [`klyro:${status}`];
    await w.page.setTicketStatus(TICKET, "ready");
    expect(w.gh.issue(TICKET).labels).toEqual(["klyro:ready"]);
  });

  it("refuse a new ticket whose brief is not reviewed for that first", async () => {
    const w = await world({ body: withBrief("", parseBrief(NAMING, "write")) });
    const { error } = await w.klyro("", "ticket", "status", TICKET, "ready");
    expect(error).toContain("brief is not reviewed");
    expect(error).not.toContain("openai");
    expect(w.parentReads()).toEqual([]);
  });

  it.each(["new", "working"])("check the brief of a %s ticket: exit 1 with a problem, 0 without", async (status) => {
    const w = await world({ status, body: reviewed(NAMING) });
    const line = `${TICKET}: the brief is complete; reviewed.\n`;
    expect(await w.klyro("", "brief", "check", TICKET)).toEqual({ out: `${line}${listed(NOT_THERE)}`, error: undefined, failed: true });
    await w.give();
    expect(await w.klyro("", "brief", "check", TICKET)).toEqual({ out: line, error: undefined, failed: false });
  });

  it("say that a ticket on no track here gets no secrets", async () => {
    const w = await world({ registered: false });
    expect((await w.write(NAMING, "--ready")).error).toBe(refusal(NO_TRACK));
  });

  it.each<[string, (w: Awaited<ReturnType<typeof world>>) => unknown]>([
    ["the environments", (w) => writeFile(w.store.file, "MARKER")],
    ["the ticket's track", (w) => w.failParent()],
  ])("refuse --ready while %s cannot be read, and write without it", async (what, breaks) => {
    const w = await world();
    await w.give();
    await breaks(w);
    expect((await w.write(NAMING, "--ready")).error).toBe(refusal(unread(what)));
    expect(w.writes()).toEqual([]);
    expect(await w.klyro(NAMING, "brief", "write", TICKET, "--file", "-")).toEqual({ out: `Wrote the brief of ${TICKET}.\n${listed(unread(what))}`, error: undefined, failed: false });
    expect(w.gh.issue(TICKET).body).toContain("secrets: openai");
  });

  it("refuse --ready while the secret store cannot be read, and any other write as before", async () => {
    const w = await world();
    await w.give();
    w.secrets.data.listFailure = "MARKER";
    expect((await w.write(NAMING, "--ready")).error).toBe(refusal(unread("the secret store")));
    expect((await w.klyro(NAMING, "brief", "write", TICKET, "--file", "-")).error).toContain("This was not sent to GitHub, since its text could not be checked for stored secrets");
    expect(w.gh.issue(TICKET).body).toBe("As a user I want X.");
  });

  it("read neither the parent nor the environments for a brief without the line", async () => {
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
    const w = await world();
    await writeFile(w.store.file, "MARKER");
    expect((await w.write(PLAIN, "--ready")).out).toBe(`Wrote the brief of ${TICKET}; it is ready.\n`);
    expect((await w.write(PLAIN, "--note", "again")).failed).toBe(false);
    expect((await w.klyro("", "brief", "check", TICKET)).failed).toBe(false);
    w.gh.issue(TICKET).labels = ["klyro:held"];
    expect((await w.klyro("", "ticket", "status", TICKET, "ready")).failed).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    expect(w.parentReads()).toEqual([]);
  });
});

describe("TrackService", () => {
  async function world(briefSecrets: BriefSecretsCheck | undefined, options: Parameters<typeof tracker>[0] = {}) {
    const t = await tracker(options);
    const clock = new FakeClock();
    const service = new TrackService({
      trackers: createTrackers(createGitHubClient({ outgoing: undefined, token: "t", fetch: t.fetch, throttle: false, onWarn: () => {} })),
      registry: t.registry,
      cache: new SearchCache({ dir: await tempDir(), clock, spacingMs: 0 }),
      clock,
      ...(briefSecrets !== undefined ? { briefSecrets } : {}),
    });
    return { ...t, service };
  }
  const ref = parseTicketRef(TICKET);
  const review = (text: string) => ({ briefSha256: briefHash(parseBrief(text, "write"), ref), premise: [], findings: [] });

  it("asks about the ticket's own track and repo, and the names of the brief", async () => {
    const check = vi.fn<BriefSecretsCheck>(async () => []);
    const w = await world(check);
    await w.service.writeBrief(ref, NAMING, { ready: true, review: review(NAMING) });
    expect(check.mock.calls).toEqual([[TRACK, "acme/app", ["openai"]]]);
  });

  it("never asks for a brief without the line", async () => {
    const check = vi.fn<BriefSecretsCheck>(async () => ["a problem"]);
    const w = await world(check);
    await w.service.writeBrief(ref, PLAIN, { ready: true, review: review(PLAIN) });
    await w.service.setStatusChecked(ref, "ready");
    expect(await w.service.secretProblems(ref, parseBrief(PLAIN))).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses ready without the check, and only for a brief with the line", async () => {
    const w = await world(undefined);
    const missing = refusal("Klyro cannot tell which secrets there are: it has no check for them here");
    await expect(w.service.writeBrief(ref, NAMING, { ready: true, review: review(NAMING) })).rejects.toThrow(missing);
    w.gh.issue(TICKET).body = reviewed(NAMING);
    await expect(w.service.setStatusChecked(ref, "ready")).rejects.toThrow(missing);
    expect(w.writes()).toEqual([]);
    w.gh.issue(TICKET).body = reviewed(PLAIN);
    expect(await w.service.setStatusChecked(ref, "ready")).toBe("ready");
  });

  it("asks only after the checks of the call", async () => {
    const check = vi.fn<BriefSecretsCheck>(async () => ["a problem"]);
    const w = await world(check, { status: "working", body: reviewed(PLAIN) });
    await expect(w.service.writeBrief(ref, NAMING, { ready: true })).rejects.toThrow("--ready needs --reviewed");
    await expect(w.service.writeBrief(ref, NAMING)).rejects.toThrow("say what changed with --note");
    await expect(w.service.writeBrief(ref, NAMING, { note: "n", ready: true, review: review(NAMING) })).rejects.toThrow("--ready moves only a new ticket");
    expect(check).not.toHaveBeenCalled();
  });

  it("writes and gives the problem back while the secret store cannot be read", async () => {
    const owner = await signedEnvironments(await tempPaths());
    await owner.store.create("prod");
    await owner.put("prod", entry("openai"));
    await owner.bind("prod");
    const store = { list: () => Promise.reject(new Error("MARKER")) };
    const w = await world(briefSecretsCheck({ environments: owner.store, store }));
    await expect(w.service.writeBrief(ref, NAMING, { ready: true, review: review(NAMING) })).rejects.toThrow(refusal(unread("the secret store")));
    expect(w.writes()).toEqual([]);
    expect(await w.service.writeBrief(ref, NAMING)).toEqual({ revised: false, readied: false, affirmed: false, secretProblems: [unread("the secret store")] });
    expect(w.gh.issue(TICKET).body).toContain("secrets: openai");
  });
});
