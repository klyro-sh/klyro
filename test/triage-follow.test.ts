/**
 * `klyro triage follow` (klyro-sh/klyro#843): records a pull request the triage
 * opened and labels it. The tests hold each refusal, that a refusal or a failed
 * read writes nothing here or on GitHub, that the record comes before the
 * label, and that the same command run again changes nothing.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { ChangeRefError, parsePullRef } from "../src/github/refs.js";
import { TRIAGE_FOLLOW_TRIAGE_ONLY } from "../src/owner-only.js";
import { readTriageChanges } from "../src/sessions/triage-change.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const LINK = "https://github.com/O/Klyro/pull/7";
const LABEL = "klyro:triage";
const RECORDED = "Recorded O/Klyro#7 as the triage's, with the label klyro:triage.\n";
const ALREADY = "O/Klyro#7 is already recorded as the triage's.";
const AT = new Date(new FakeClock().now()).toISOString();
const ESC = "\u001b";

interface Options {
  readonly env?: Record<string, string | undefined>;
  readonly config?: string;
  readonly pull?: Partial<FakePull>;
}

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  gh.addIssue("O/Klyro#2");
  const pull = gh.addPull("O/Klyro#7", { headRefName: "fix/cause", ...options.pull });
  const paths = await tempPaths();
  await mkdir(dirname(paths.configFile), { recursive: true });
  await writeFile(paths.configFile, options.config ?? JSON.stringify({ selfImprovement: { repo: "O/Klyro" } }));
  const env = Object.fromEntries(
    Object.entries({ GITHUB_TOKEN: "zz-owner-token", KLYRO_ROLE: "triage", KLYRO_SESSION: "klyro-triage", ...options.env }).filter((e): e is [string, string] => e[1] !== undefined),
  );
  /** Changes the pull request's answer, or replaces it. */
  const read: { answer?: (body: Record<string, any>) => Response } = {};
  /** What GitHub says, with a 403, when the label is set; the fake's own answer when missing. */
  const label: { refusal?: string } = {};
  /** What GitHub says, with a 401, when it is asked who signed in. */
  const login: { refusal?: string } = {};
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (label.refusal !== undefined && init?.method === "POST" && new URL(String(input)).pathname.endsWith("/issues/7/labels")) return Response.json({ message: label.refusal }, { status: 403 });
    if (login.refusal !== undefined && /\/(user|graphql)$/.test(new URL(String(input)).pathname)) return Response.json({ message: login.refusal }, { status: 401 });
    const answer = await gh.fetch(input, init);
    if (read.answer === undefined || !new URL(String(input)).pathname.endsWith("/pulls/7")) return answer;
    return read.answer((await answer.json()) as Record<string, any>);
  }) as typeof globalThis.fetch;
  const runner = fakeRunner(() => undefined);
  // A wait for the lock lets the other command go on, and time never runs out.
  const clock = { now: () => new FakeClock().now(), sleep: () => new Promise<void>((resolve) => setImmediate(resolve)) };
  const follow = async (...args: string[]): Promise<string> => {
    let out = "";
    const program = buildProgram({
      env, paths, run: runner.run, fail: () => {}, interactive: async () => 0, github: { fetch, throttle: false }, clock,
      out: (text) => {
        out += text;
      },
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "triage", "follow", ...args]);
    return out;
  };
  const file = join(paths.stateDir, "triage-changes.json");
  return {
    gh, pull, paths, file, follow, read, label, login, processes: runner.calls,
    text: () => readFile(file, "utf8").catch(() => undefined),
    writes: () => gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql").map((r) => `${r.method} ${r.path}`),
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function failure(run: Promise<unknown>): Promise<string> {
  const error = await run.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

async function nothingWritten(w: World): Promise<void> {
  expect(await w.text()).toBeUndefined();
  expect(w.writes()).toEqual([]);
}

describe("klyro triage follow", () => {
  it.each<[string, Record<string, undefined>, string]>([
    ["triage", {}, "O/Klyro#7"],
    ["owner", { KLYRO_ROLE: undefined, KLYRO_SESSION: undefined }, LINK],
  ])("records and labels the pull request for the %s, and creates only that label", async (by, env, text) => {
    const w = await world({ env, pull: { labels: ["bug"] } });
    expect(await w.follow(text)).toBe(RECORDED);
    expect(JSON.parse((await w.text()) ?? "")).toEqual({ version: 1, changes: [{ change: "O/Klyro#7", at: AT, by }] });
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    expect(w.pull.labels).toEqual(["bug", LABEL]);
    expect([...(w.gh.repoLabels.get("o/klyro") ?? [])]).toEqual([LABEL]);
    expect(w.gh.requests.filter((r) => r.path.includes("/pulls/"))).toHaveLength(1);
    expect(await readTriageChanges(w.paths.stateDir)).toEqual([{ change: parsePullRef(LINK), at: AT, by }]);
  });

  it("records a draft, and one that has the label already", async () => {
    const w = await world({ pull: { isDraft: true, labels: ["Klyro:Triage"] } });
    expect(await w.follow(LINK)).toBe(RECORDED);
    expect(w.writes()).toEqual([]);
  });

  it("changes nothing when run again, in any letter case, and sets a missing label again", async () => {
    const w = await world();
    await w.follow("o/KLYRO#7");
    const before = await w.text();
    expect(before).toContain('"O/Klyro#7"');
    const writes = w.writes().length;
    for (const text of ["O/Klyro#7", "o/klyro#7", LINK.toLowerCase()]) expect(await w.follow(text)).toBe(`${ALREADY}\n`);
    expect(w.writes()).toHaveLength(writes);
    w.pull.labels = [];
    expect(await w.follow(LINK)).toBe(`${ALREADY} The label klyro:triage was missing and is set again.\n`);
    expect(w.pull.labels).toEqual([LABEL]);
    expect(await w.text()).toBe(before);
  });

  it("keeps both records of two commands at once", async () => {
    const w = await world();
    w.gh.addPull("O/Klyro#8", { headRefName: "fix/other" });
    await Promise.all([w.follow("O/Klyro#7"), w.follow("O/Klyro#8")]);
    expect((await readTriageChanges(w.paths.stateDir)).map((c) => c.change.key).sort()).toEqual(["O/Klyro#7", "O/Klyro#8"]);
  });

  it("keeps the record when the label fails, says why, escaped, and sets it on the next run", async () => {
    const w = await world();
    w.label.refusal = `zz-no${ESC}[2Jright`;
    const message = await failure(w.follow(LINK));
    expect(message).toMatch(/^O\/Klyro#7 is on record as the triage's, but the label klyro:triage is not set: .*zz-no\\u001b\[2Jright.* Run the same command again to set it\.$/);
    expect(message).not.toContain(ESC);
    const before = await w.text();
    expect(before).toContain("O/Klyro#7");
    delete w.label.refusal;
    expect(await w.follow(LINK)).toBe(`${ALREADY} The label klyro:triage was missing and is set again.\n`);
    expect(await w.text()).toBe(before);
  });
});

describe("what klyro triage follow refuses", () => {
  it.each<[string, Partial<FakePull>, string]>([
    ["a closed one", { state: "CLOSED" }, "O/Klyro#7 is not open: it is closed"],
    ["a merged one", { state: "MERGED" }, "O/Klyro#7 is not open: it is merged"],
    ["one of another login", { author: `mal${ESC}[2J` }, "O/Klyro#7 was opened by mal\\u001b[2J, not by your login owner"],
    ["one from a fork", { headRepo: "mallory/Klyro" }, "O/Klyro#7 comes from a fork, which Klyro cannot merge"],
    ["one whose head repo is gone", { headRepo: null }, "O/Klyro#7 comes from a repository that is gone"],
    ["one into another branch", { baseRefName: `next${ESC}` }, "O/Klyro#7 goes into next\\u001b, not into the default branch main"],
    ["one from a worker's branch", { headRefName: "klyro/12" }, "O/Klyro#7 comes from the branch klyro/12: a branch that starts with klyro/ is a worker's"],
  ])("%s, with the label or without", async (_, pull, expected) => {
    for (const labels of [[], [LABEL]]) {
      const w = await world({ pull: { ...pull, labels } });
      expect(await failure(w.follow(LINK))).toBe(expected);
      await nothingWritten(w);
    }
  });

  it.each([["an issue's number", "O/Klyro#2"], ["a number that does not exist", "O/Klyro#99"]])("%s", async (_, text) => {
    const w = await world();
    expect(await failure(w.follow(text))).toBe(`${text} is no pull request that your sign-in can read`);
    await nothingWritten(w);
  });

  it.each<[string, (body: Record<string, any>) => Response, string]>([
    ["is refused", () => Response.json({ message: `zz${ESC}no` }, { status: 403 }), "zz\\u001bno"],
    ["has no author", (b) => Response.json({ ...b, user: null }), "unexpected shape"],
    ["has no head branch", (b) => Response.json({ ...b, head: { ...b.head, ref: "" } }), "unexpected shape"],
    ["has no base branch", (b) => Response.json({ ...b, base: { ...b.base, ref: undefined } }), "unexpected shape"],
    ["has no default branch", (b) => Response.json({ ...b, base: { ...b.base, repo: { id: b.base.repo.id } } }), "unexpected shape"],
    ["does not say whose the head is", (b) => Response.json({ ...b, head: { ref: "fix/cause" } }), "unexpected shape"],
  ])("a pull request whose read %s", async (_, answer, expected) => {
    const w = await world();
    w.read.answer = answer;
    const message = await failure(w.follow(LINK));
    expect(message).toMatch(/^could not read O\/Klyro#7, so nothing was recorded: /);
    expect(message).toContain(expected);
    expect(message).not.toContain(ESC);
    await nothingWritten(w);
  });

  it("any pull request while your login cannot be read, and says that it is the login", async () => {
    const w = await world();
    w.login.refusal = `zz-expired${ESC}`;
    const message = await failure(w.follow(LINK));
    expect(message).toMatch(/^could not read your login, so nothing was recorded: .*zz-expired\\u001b/);
    expect(message).not.toContain(ESC);
    await nothingWritten(w);
  });

  it.each(["O/Other#7", "https://github.com/x/Klyro/pull/7"])("another repo than selfImprovement.repo before any request: %s", async (text) => {
    const w = await world({ env: { GITHUB_TOKEN: undefined } });
    expect(await failure(w.follow(text))).toContain("is not in O/Klyro (selfImprovement.repo)");
    expect(w.gh.requests).toEqual([]);
    expect(w.processes).toEqual([]);
    await nothingWritten(w);
  });

  it.each([
    `${LINK}/files`, `${LINK}/`, `${LINK}?x=1`, `${LINK}#issuecomment-1`, "https://github.com/O/Klyro/issues/7", "https://example.com/O/Klyro/pull/7",
    "http://github.com/O/Klyro/pull/7", "https://github.com/../Klyro/pull/7", "O/Klyro#0", "7", `O/Klyro${ESC}#7`,
  ])("a text of another form: %j", async (text) => {
    const w = await world();
    const message = await failure(w.follow(text));
    expect(message).toContain("is not a pull request: use owner/repo#123 or its link, https://github.com/owner/repo/pull/123, with nothing after the number");
    expect(message).not.toContain(ESC);
    expect(() => parsePullRef(text)).toThrow(ChangeRefError);
    expect(w.gh.requests).toEqual([]);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["a manager's session", { KLYRO_ROLE: "manager" }],
    ["a worker's session", { KLYRO_ROLE: "worker" }],
    ["a session with no role", { KLYRO_ROLE: undefined }],
  ])("%s, before the argument or the config is read", async (_, env) => {
    const w = await world({ env, config: "not JSON" });
    expect(await failure(w.follow("no ref"))).toBe(TRIAGE_FOLLOW_TRIAGE_ONLY);
    expect(w.gh.requests).toEqual([]);
  });

  it.each([
    ["does not parse", "{"],
    ["has a field Klyro does not know", JSON.stringify({ version: 1, changes: [], more: 1 })],
    ["names a change by its link", JSON.stringify({ version: 1, changes: [{ change: "https://github.com/O/Klyro/issues/1", at: AT, by: "owner" }] })],
  ])("a file that %s, and leaves it as it is", async (_, text) => {
    const w = await world();
    await mkdir(w.paths.stateDir, { recursive: true });
    await writeFile(w.file, text);
    expect(await failure(w.follow(LINK))).toContain(w.file);
    await expect(readTriageChanges(w.paths.stateDir)).rejects.toThrow(w.file);
    expect(await w.text()).toBe(text);
    expect(w.writes()).toEqual([]);
  });
});
