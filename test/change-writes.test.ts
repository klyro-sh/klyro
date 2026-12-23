/**
 * `klyro change open` (klyro-sh/klyro#363): a worker opens its own ticket's
 * draft PR with the owner's token, from outside its sandbox. So these tests
 * prove what it refuses as much as what it sends: another session, ticket,
 * repo or file, a second PR, and a title or body that closes another issue or
 * holds what it must not, before any token read or request.
 *
 * `klyro change edit` and `klyro change ready` (klyro-sh/klyro#518) change
 * that PR once it is open: the tests below hold them to the owner's one open
 * PR from the worker's branch, to the quality section the PR already has, and
 * to one write per run.
 */
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { closingReferences, hasClosingLine } from "../src/github/closing.js";
import { CHECK_KINDS, QUALITY_END, QUALITY_START, upsertQualitySection } from "../src/quality/report.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { formatTicketRef, parseChangeRef, parseTicketRef } from "../src/refs.js";
import { editOwnChange, type EditOwnHost, openOwnChange, type OwnChangeHost, readyOwnChange, type ReadyOwnHost } from "../src/sessions/own-change.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const TOKEN = "fake-test-token";
const TITLE = "feat(x): add y";
const BODY = "Adds y.\n\nCloses o/r#2\n";
const TICKET = parseTicketRef("o/r#2");

/** Everything any run printed or threw, and every URL it asked for, checked after each test. */
const texts: string[] = [];
const urls: string[] = [];
/** The GraphQL operations of the runs that never look at which PRs close the ticket: all but `open` and `list`. */
const operations: (string | undefined)[] = [];

afterEach(() => {
  for (const text of texts.splice(0)) expect(text).not.toContain(TOKEN);
  for (const url of urls.splice(0)) expect(url.startsWith("https://api.github.com/"), url).toBe(true);
  expect(operations.splice(0)).not.toContain("KlyroLinkedChanges");
});

interface Options {
  readonly env?: Record<string, string | undefined>;
  readonly record?: Partial<SessionRecord> | null;
  /** The branch on the session's record; `klyro/2` when unset. */
  readonly branch?: string;
  readonly cwd?: (worktree: string) => Promise<string>;
  /** Branches on the host; `klyro/2` when unset. */
  readonly branches?: readonly string[];
  /** Answers the create call in place of the fake; `make` lets the fake make the PR. */
  readonly onCreate?: (make: () => Promise<Response>) => Promise<Response>;
  /** Answers a request in place of the fake when it returns something; `pass` lets the fake answer it. */
  readonly onRequest?: Answer;
}

/** A request as the client sent it; `operation` names a GraphQL one. */
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly operation?: string;
  readonly body?: Record<string, unknown>;
}

type Answer = (sent: Sent, pass: () => Promise<Response>) => Promise<Response> | undefined;

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  gh.addIssue("o/r#2");
  gh.branches.set("o/r", new Set(options.branches ?? ["klyro/2"]));
  const paths = await tempPaths();
  const worktree = await tempDir();
  if (options.record !== null) {
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "klyro-worker-a",
      role: "worker",
      ref: "o/r#2",
      cwd: worktree,
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: options.branch ?? "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
      ...options.record,
    } as SessionRecord);
  }
  const merged: Record<string, string | undefined> = { GITHUB_TOKEN: TOKEN, KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: "o/r#2", ...options.env };
  const env = Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const cwd = options.cwd === undefined ? worktree : await options.cwd(worktree);
  const { run, calls } = fakeRunner(() => undefined);
  let onCreate = options.onCreate;
  let requests = 0;
  let creates = 0;
  let onRequest = options.onRequest;
  const sent: Sent[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    requests += 1;
    if (init?.method === "POST" && url.endsWith("/repos/o/r/pulls")) {
      creates += 1;
      if (onCreate !== undefined) return onCreate(() => gh.fetch(input, init));
    }
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const operation = /(?:query|mutation) (\w+)/.exec(String(body?.query ?? ""))?.[1];
    const request: Sent = { method: init?.method ?? "GET", path: new URL(url).pathname, ...(operation !== undefined ? { operation } : {}), ...(body !== undefined ? { body } : {}) };
    sent.push(request);
    return onRequest?.(request, () => gh.fetch(input, init)) ?? gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const klyro = async (...args: string[]): Promise<string> => {
    let out = "";
    const print = (text: string) => {
      out += text;
    };
    const program = buildProgram({ env, paths, cwd, run, out: print, fail: () => {}, interactive: async () => 0, github: { fetch, throttle: false }, clock: new FakeClock() });
    for (const command of [program, ...program.commands.flatMap((c) => [c, ...c.commands])]) command.exitOverride().configureOutput({ writeErr: print });
    const before = sent.length;
    try {
      await program.parseAsync(["node", "klyro", "change", ...args]);
    } catch (error) {
      texts.push((error as Error).message, String((error as Error).stack));
      throw error;
    } finally {
      texts.push(out);
      if (args[0] !== "open" && args[0] !== "list") operations.push(...sent.slice(before).map((r) => r.operation));
    }
    return out;
  };
  const write = async (text: string, name = "b.md") => {
    await writeFile(join(worktree, name), text);
    return name;
  };
  await write(BODY);
  return {
    gh,
    env,
    paths,
    worktree,
    calls,
    klyro,
    write,
    open: (title = TITLE, file = "b.md") => klyro("open", "--title", title, "--body-file", file),
    requests: () => requests,
    creates: () => creates,
    sent,
    patches: () => sent.filter((r) => r.method === "PATCH"),
    mutations: () => sent.filter((r) => r.operation === "KlyroMarkReady"),
    answer: (answer: Answer | undefined) => {
      onRequest = answer;
    },
    answerCreates: (answer: Options["onCreate"]) => {
      onCreate = answer;
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function failure(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, "the run was refused").toBeInstanceOf(Error);
  return (error as Error).message;
}

/** Runs `attempt` with a token in the environment and without one (a sign-in would then run gh): refused, with no request and no program run. */
async function refusedEarly(options: Options, attempt: (w: World) => Promise<unknown>, message: string | RegExp): Promise<string> {
  let last = "";
  for (const token of [TOKEN, undefined]) {
    const w = await world({ ...options, env: { ...options.env, GITHUB_TOKEN: token } });
    last = await failure(attempt(w));
    if (typeof message === "string") expect(last).toContain(message);
    else expect(last).toMatch(message);
    expect(w.requests()).toBe(0);
    expect(w.calls).toEqual([]);
  }
  return last;
}

const withBody = (text: string) => async (w: World) => w.open(TITLE, await w.write(text));

describe("klyro change open", () => {
  it("opens one draft from the record's branch into the default branch, and prints its ref and link", async () => {
    const w = await world();
    const out = await w.open(`  ${TITLE} `);
    expect(out).toContain("o/r#3");
    expect(out).toContain("https://github.com/o/r/pull/3");
    const posts = w.gh.requests.filter((r) => r.method === "POST" && r.path !== "/graphql");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.path).toBe("/repos/o/r/pulls");
    expect(posts[0]?.body).toEqual({ head: "klyro/2", base: "main", title: TITLE, body: BODY, draft: true });
    expect(await w.klyro("list", "o/r#2")).toBe("o/r#3  open draft  owner  https://github.com/o/r/pull/3\n");
  });

  it.each([["O/R#2"], [undefined]])("accepts KLYRO_REF %s", async (ref) => {
    const w = await world({ env: { KLYRO_REF: ref } });
    expect(await w.open()).toContain("o/r#3");
  });

  it.each([
    ["256 emoji", "\u{1F41D}".repeat(256)],
    ["256 letters with spaces around them", `  ${"a".repeat(256)}  `],
  ])("accepts a title of %s", async (_, title) => {
    const w = await world();
    await w.open(title);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it("accepts a body of exactly 60,000 bytes", async () => {
    const w = await world();
    const body = `${BODY}${"a".repeat(60_000 - BODY.length)}`;
    await w.open(TITLE, await w.write(body));
    expect(w.gh.pulls[0]?.body).toBe(body);
  });

  it.each([
    ["CRLF line ends", "Adds y.\r\n\r\nCloses o/r#2\r\nMore.\r\n"],
    ["CR line ends", "Adds y.\r\rCloses o/r#2\rMore."],
    ["another letter case and spaces around the line", "Adds y.\n\n  closes O/R#2  \n"],
    ["a second reference to the same ticket", `${BODY}\nThis fixes #2.\n`],
  ])("accepts a body with %s", async (_, body) => {
    const w = await world();
    await w.open(TITLE, await w.write(body));
    expect(w.gh.pulls).toHaveLength(1);
  });
});

describe("a PR that already exists", () => {
  const existing = async (ref: string, fields: Partial<FakePull>) => {
    const w = await world();
    w.gh.addPull(ref, fields);
    return w;
  };

  it("names the owner's open PR from the branch, and says to go on with it and how to change it", async () => {
    const w = await existing("o/r#7", { headRefName: "klyro/2", author: "Owner" });
    const message = await failure(w.open());
    expect(message).toContain("o/r#7");
    expect(message).toContain("go on with that PR");
    expect(message).toContain("klyro change edit");
    expect(message).not.toContain("gh ");
    expect(w.creates()).toBe(0);
  });

  it("names another account's open PR from the branch, and sends the worker to its manager", async () => {
    const w = await existing("o/r#7", { headRefName: "klyro/2", author: "mallory" });
    const message = await failure(w.open());
    expect(message).toContain("o/r#7 by mallory");
    expect(message).toContain("klyro worker ask");
    expect(w.creates()).toBe(0);
  });

  it.each([
    ["from another branch", "o/r#7", { headRefName: "other" }],
    ["from a fork's branch of the same name", "o/r#7", { headRefName: "klyro/2", headRepo: "owner/r" }],
    ["in a fork", "owner/r#7", { headRefName: "klyro/2" }],
  ])("names the owner's open PR %s that closes the ticket", async (_, ref, fields) => {
    const w = await existing(ref, { ...fields, closes: ["o/r#2"] });
    const message = await failure(w.open());
    expect(message).toContain(ref);
    expect(message).toContain("klyro worker ask");
    expect(w.creates()).toBe(0);
  });

  it.each([
    ["the closing PRs", (w: World) => w.gh.failBatched.set("o/r#2", "zz-read-error"), "zz-read-error"],
    ["a ticket that is gone", (w: World) => w.gh.issues.clear(), "o/r#2"],
  ])("opens nothing when it cannot read %s", async (_, breakRead, text) => {
    const w = await world();
    breakRead(w);
    expect(await failure(w.open())).toContain(text);
    expect(w.creates()).toBe(0);
  });

  it.each([
    ["an Error", new Error("zz-reason")],
    ["no Error", "zz-reason"],
  ])("gives the reason of a failed read that is %s", async (_, reason) => {
    const w = await world();
    const host: OwnChangeHost = {
      owner: async () => "owner",
      openChangesFrom: async () => [],
      changesClosingEach: async () => [{ status: "rejected", reason }],
      openDraftChange: () => Promise.reject(new Error("a draft was opened")),
    };
    const deps = { env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host };
    expect(await failure(openOwnChange(deps, { title: TITLE, bodyFile: "b.md" }))).toBe("could not read which PRs close o/r#2, so no PR was opened: zz-reason");
  });

  it("opens nothing when it cannot read the branch's PRs", async () => {
    const w = await world();
    const fetch = w.gh.fetch;
    Object.assign(w.gh, {
      fetch: async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === "/repos/o/r/pulls" ? new Response('{"message":"zz-forbidden"}', { status: 403, headers: { "content-type": "application/json" } }) : fetch(input, init),
    });
    expect(await failure(w.open())).toContain("zz-forbidden");
    expect(w.creates()).toBe(0);
  });

  it.each<[string, Partial<FakePull>]>([
    ["a closed PR from the branch", { headRefName: "klyro/2", state: "CLOSED", closes: ["o/r#2"] }],
    ["another account's PR from a fork's branch of the same name", { headRefName: "klyro/2", author: "mallory", headRepo: "mallory/r", closes: ["o/r#2"] }],
    ["another account's PR whose head repo is gone", { headRefName: "klyro/2", author: "mallory", headRepo: null, closes: ["o/r#2"] }],
    ["another account's PR from another branch", { headRefName: "other", author: "mallory", closes: ["o/r#2"] }],
  ])("is not stopped by %s", async (_, fields) => {
    const w = await existing("o/r#7", fields);
    expect(await w.open()).toContain("o/r#8");
    expect(w.creates()).toBe(1);
  });
});

describe("the create call", () => {
  it.each([[[]], [["feature"]]])("is not sent without the branch on the host, which has %j", async (branches) => {
    const w = await world({ branches });
    const message = await failure(w.open());
    expect(message).toContain("klyro/2");
    expect(message).toContain("klyro worker push");
    expect(w.creates()).toBe(0);
  });

  it("is sent once when GitHub answers 502 after making the PR, and a second run finds that PR", async () => {
    const w = await world({
      onCreate: async (make) => {
        await make();
        return new Response('{"message":"Bad gateway"}', { status: 502, headers: { "content-type": "application/json" } });
      },
    });
    const message = await failure(w.open());
    expect(message).toContain("may have been made");
    expect(message).toContain("run the same command again");
    expect(w.creates()).toBe(1);
    w.answerCreates(undefined);
    expect(await failure(w.open())).toContain("o/r#3");
    expect(w.creates()).toBe(1);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it.each<[string, NonNullable<Options["onCreate"]>]>([
    ["the connection breaks", () => Promise.reject(new TypeError("fetch failed"))],
    ["the answer is cut short", async () => new Response('{"numb', { status: 201, headers: { "content-type": "application/json" } })],
  ])("says the PR may have been made when %s", async (_, onCreate) => {
    const w = await world({ onCreate });
    const message = await failure(w.open());
    expect(message).toContain("may have been made");
    expect(message).toContain("run the same command again");
    expect(w.creates()).toBe(1);
  });

  it("gives GitHub's reason when it refuses the PR", async () => {
    const w = await world({ onCreate: async () => new Response('{"message":"Draft pull requests are not supported"}', { status: 422, headers: { "content-type": "application/json" } }) });
    const message = await failure(w.open());
    expect(message).toContain("Draft pull requests are not supported");
    expect(message).not.toContain("may have been made");
    expect(w.creates()).toBe(1);
  });
});

describe("what klyro change open refuses before any sign-in or request", () => {
  it.each<[string, Options, string]>([
    ["a manager", { env: { KLYRO_ROLE: "manager" } }, "`klyro change open` runs only inside a Klyro worker session"],
    ["no role", { env: { KLYRO_ROLE: undefined } }, "runs only inside a Klyro worker session"],
    ["no session", { env: { KLYRO_SESSION: undefined } }, "runs only inside a Klyro worker session"],
    ["a session with no record", { record: null }, "no worktree on record for klyro-worker-a"],
    ["a record that is not a worker's", { record: { role: "manager" } }, "no worktree on record for klyro-worker-a"],
    ["another ticket in KLYRO_REF", { env: { KLYRO_REF: "o/r#3" } }, "KLYRO_REF (o/r#3) is not this session's ticket (o/r#2)"],
    ["another folder", { cwd: () => tempDir() }, "klyro change open runs from this worker's worktree, in its top folder"],
    [
      "a subfolder of the worktree",
      {
        cwd: async (worktree) => {
          await mkdir(join(worktree, "sub"));
          return join(worktree, "sub");
        },
      },
      "klyro change open runs from this worker's worktree, in its top folder",
    ],
  ])("%s", async (_, options, message) => {
    await refusedEarly(options, (w) => w.open(), message);
  });

  it.each([
    [["--body-file", "b.md"], /required option '--title/],
    [["--title", TITLE], /required option '--body-file/],
    [["--title", TITLE, "--body-file", "b.md", "o/r#3"], /too many arguments/],
    [["--title", TITLE, "--body-file", "b.md", "--repo", "evil/r"], /unknown option/],
    [["--title", TITLE, "--body-file", "b.md", "--base", "x"], /unknown option/],
    [["--title", TITLE, "--body-file", "b.md", "-R", "evil/r"], /unknown option/],
    [["--title", TITLE, "--body-file", "b.md", "--hostname", "evil.example"], /unknown option/],
  ])("the arguments %j", async (args, message) => {
    await refusedEarly({}, (w) => w.klyro("open", ...args), message);
  });

  it.each([
    ["only spaces", "   ", "the title is empty"],
    ["257 code points", "a".repeat(257), "257 characters"],
    ["a line break", "a\nb", "line break"],
    ["a character that reorders text", "a\u202eb", "invisible character"],
    ["a token", "a ghp_x", "token or key"],
    ["a closing reference", "fixes #9", "closes o/r#9"],
    ["a closing reference to its own ticket", "x (closes #2)", "closes o/r#2"],
  ])("a title with %s", async (_, title, message) => {
    await refusedEarly({}, (w) => w.open(title), message);
  });

  it.each<[string, (w: World) => Promise<string>, string]>([
    [
      "in a folder",
      async (w) => {
        await mkdir(join(w.worktree, "d"));
        await writeFile(join(w.worktree, "d", "b.md"), BODY);
        return "d/b.md";
      },
      "is not a file in this worker's worktree",
    ],
    ["named by an absolute path", async (w) => join(w.worktree, "b.md"), "is not a file in this worker's worktree"],
    [
      "in another temp folder",
      async () => {
        const file = join(await tempDir(), "b.md");
        await writeFile(file, BODY);
        return file;
      },
      "is not a file in this worker's worktree",
    ],
    [
      "that is a symlink out of the worktree",
      async (w) => {
        const file = join(await tempDir(), "b.md");
        await writeFile(file, BODY);
        await symlink(file, join(w.worktree, "link.md"));
        return "link.md";
      },
      "is not a file in this worker's worktree",
    ],
    [
      "that is a hard link",
      async (w) => {
        const file = join(await tempDir(), "b.md");
        await writeFile(file, BODY);
        await link(file, join(w.worktree, "hard.md"));
        return "hard.md";
      },
      "has other hard links; write the PR body to a new file",
    ],
    [
      "that is a folder",
      async (w) => {
        await mkdir(join(w.worktree, "folder"));
        return "folder";
      },
      "is not a regular file",
    ],
    ["that does not exist", async () => "none.md", "none.md does not exist"],
    ["of 60,001 bytes", (w) => w.write(`${BODY}${"a".repeat(60_001 - BODY.length)}`), "is over 60,000 bytes; shorten the PR body"],
    ["with no text", (w) => w.write(" \n\n"), "is empty"],
  ])("a body file %s", async (_, make, message) => {
    await refusedEarly({}, async (w) => w.open(TITLE, await make(w)), message);
  });

  it("a body that holds a token, without quoting it", async () => {
    const message = await refusedEarly({}, withBody(`${BODY}\nghp_SECRETMARKER\n`), "token or key");
    expect(message).not.toContain("SECRETMARKER");
  });

  it.each([QUALITY_START, QUALITY_END, ...CHECK_KINDS.flatMap((kind) => [`<!-- klyro:${kind} -->`, `<!-- /klyro:${kind} -->`])])("a body that holds %s", async (marker) => {
    const message = await refusedEarly({}, withBody(`${BODY}\n${marker} BODYTEXT\n`), marker);
    expect(message).not.toContain("BODYTEXT");
  });

  it.each([
    ["no closing line", "Adds y.\n"],
    ["one only in a code fence", "```\nCloses o/r#2\n```\n"],
    ["one inside an HTML comment that spans lines", "<!--\nCloses o/r#2\n-->\n"],
    ["one after 4 spaces", "Adds y.\n\n    Closes o/r#2\n"],
    ["one that holds more text", "Closes o/r#2 and more\n"],
    ["one after an open comment mark in inline code", "Handle `<!--`.\n\nCloses o/r#2\n"],
  ])("a body with %s", async (_, body) => {
    await refusedEarly({}, withBody(body), 'no line that holds only "Closes o/r#2" outside code and with no open <!-- before it');
  });

  it.each([
    ["for another ticket", "Closes o/r#3\n", "o/r#3"],
    ["and Fixes #9", `${BODY}\nFixes #9\n`, "o/r#9"],
    ["and Fixes with #9 on the next line", `${BODY}\nFixes\n#9\n`, "o/r#9"],
  ])("a body with a closing line %s", async (_, body, other) => {
    await refusedEarly({}, withBody(body), `also closes ${other}`);
  });
});

/** The owner's open PR from the worker's branch, which closes nothing yet. */
const OWN: Partial<FakePull> = { headRefName: "klyro/2", author: "Owner", body: "Old text." };
const own = async (fields: Partial<FakePull> = {}, options: Options = {}) => {
  const w = await world(options);
  return { ...w, pull: w.gh.addPull("o/r#7", { ...OWN, ...fields }) };
};
const reply = (status: number, body: unknown) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const AGAIN = "Run the quality reports again";
const MAYBE = "may have worked: run the same command again";
const SECTION = `${QUALITY_START}\n## Security and review\n\n<!-- klyro:security -->\n### Security: passed\n<!-- /klyro:security -->\n${QUALITY_END}`;
const COPY = `${QUALITY_START}\nan older report\n${QUALITY_END}`;
const PULL_PATH = "/repos/o/r/pulls/7";
const isPullRead = (r: Sent) => r.method === "GET" && r.path === PULL_PATH;

/** A run that is refused or fails with nothing written. */
async function unwritten(w: World, args: readonly string[]): Promise<string> {
  const message = await failure(w.klyro(...args));
  expect(w.patches()).toEqual([]);
  expect(w.mutations()).toEqual([]);
  return message;
}

const EDIT = ["edit", "--title", TITLE, "--body-file", "b.md"];
const WRITES: ReadonlyArray<[string, readonly string[]]> = [
  ["edit", EDIT],
  ["ready", ["ready"]],
];

describe("klyro change edit", () => {
  it.each([true, false])("sends only what it was given, on a PR whose draft state is %s", async (isDraft) => {
    for (const [args, body] of [
      [["--title", `  ${TITLE} `], { title: TITLE }],
      [["--body-file", "b.md"], { body: BODY.trimEnd() }],
      [["--title", TITLE, "--body-file", "b.md"], { title: TITLE, body: BODY.trimEnd() }],
    ] as const) {
      const w = await own({ isDraft });
      const out = await w.klyro("edit", ...args);
      expect(out).toContain("o/r#7");
      expect(out).toContain("https://github.com/o/r/pull/7");
      expect(out).not.toContain(AGAIN);
      expect(w.patches().map(({ path, body: patch }) => ({ path, body: patch }))).toEqual([{ path: PULL_PATH, body }]);
      expect(w.sent.filter(isPullRead)).toHaveLength("body" in body ? 1 : 0);
      expect(w.pull).toMatchObject({ isDraft, baseRefName: "main", ...body });
      expect(w.mutations()).toEqual([]);
    }
  });

  it("keeps the PR's valid quality section byte for byte, once, one blank line after the file's text", async () => {
    const w = await own({ body: `Before.\n\n${SECTION}\n\nAfter.\n` });
    expect(await w.klyro("edit", "--body-file", await w.write(`${BODY}\n \n`))).not.toContain(AGAIN);
    expect(w.pull.body).toBe(`${BODY.trimEnd()}\n\n${SECTION}`);
    const next = upsertQualitySection(w.pull.body, "review", "fine");
    expect(next).toContain("### Security: passed");
    expect(next.split(QUALITY_START)).toHaveLength(2);
  });

  it.each([
    ["a duplicated", `${SECTION}\n${SECTION}`],
    ["an unpaired", `Text.\n${QUALITY_START}`],
    ["an unpaired inner", `${QUALITY_START}\n<!-- klyro:review -->\n${QUALITY_END}`],
    ["an out-of-order", `${QUALITY_END}\n${QUALITY_START}`],
  ])("sends only the file's text over a body with %s marker, and says to run the reports again", async (_, body) => {
    const w = await own({ body });
    expect(await w.klyro("edit", "--body-file", "b.md")).toContain(AGAIN);
    expect(w.pull.body).toBe(BODY.trimEnd());
  });

  it("drops each copy of the section in the file, and keeps the text around them and the PR's own section", async () => {
    const file = `Adds y.  \n\n${COPY}\n\n    code\n${COPY} \nCloses o/r#2\n`;
    const text = "Adds y.\n\n    code\n\nCloses o/r#2";
    const kept = await own({ body: SECTION });
    const out = await kept.klyro("edit", "--body-file", await kept.write(file));
    expect(out).toContain("b.md held a copy of the quality section, which was left out");
    expect(out).not.toContain(AGAIN);
    expect(kept.pull.body).toBe(`${text}\n\n${SECTION}`);

    const bare = await own();
    const again = await bare.klyro("edit", "--body-file", await bare.write(file));
    expect(again).toContain("which was left out");
    expect(again).toContain(AGAIN);
    expect(bare.pull.body).toBe(text);
  });

  it.each([
    ["at the start of the file", `${COPY}\n${BODY}`],
    ["at the end of the file", `${BODY}${COPY}`],
  ])("drops a copy %s and leaves no blank lines there", async (_, file) => {
    const w = await own();
    await w.klyro("edit", "--body-file", await w.write(file));
    expect(w.pull.body).toBe(BODY.trimEnd());
  });

  it.each([
    ["a closing line only inside a copy", `Adds y.\n${QUALITY_START}\nCloses o/r#2\n${QUALITY_END}\n`, "no line that holds only"],
    ["a half copy", `${BODY}${QUALITY_START}\nx\n`, QUALITY_START],
    ["the other half of a copy", `${BODY}${COPY}\n${QUALITY_END}\n`, QUALITY_END],
    ["a copy with an unpaired kind marker inside", `${BODY}${QUALITY_START}\n<!-- klyro:review -->\n${QUALITY_END}\n`, QUALITY_START],
    ["a kind marker outside a copy", `${BODY}${COPY}\n<!-- klyro:review -->\n`, "<!-- klyro:review -->"],
    ["a copy between a closing word and another issue", `${BODY}Fixes\n${COPY}\n#9\n`, "also closes o/r#9"],
  ])("refuses a file with %s before any request", async (_, file, message) => {
    await refusedEarly({}, async (w) => w.klyro("edit", "--body-file", await w.write(file)), message);
  });

  it("goes by the body read right before the write", async () => {
    const w = await own({ body: "No section yet." });
    w.answer((r, pass) => {
      if (isPullRead(r)) w.pull.body = SECTION;
      return pass();
    });
    await w.klyro(...EDIT);
    expect(w.pull.body).toBe(`${BODY.trimEnd()}\n\n${SECTION}`);
    const at = w.sent.findIndex(isPullRead);
    expect(w.sent.slice(at).map((r) => r.method)).toEqual(["GET", "PATCH"]);
  });

  it.each<[string, () => Promise<Response>]>([
    ["GitHub answers 502", reply(502, { message: "Bad gateway" })],
    ["the connection breaks", () => Promise.reject(new TypeError("fetch failed"))],
  ])("sends the write once and says it may have worked when %s", async (_, answer) => {
    const w = await own();
    w.answer((r) => (r.method === "PATCH" ? answer() : undefined));
    expect(await failure(w.klyro(...EDIT))).toContain(MAYBE);
    expect(w.patches()).toHaveLength(1);
  });

  it("still says to run the reports again when the answer to the write is lost", async () => {
    const w = await own({ body: QUALITY_START });
    w.answer((r) => (r.method === "PATCH" ? reply(502, { message: "Bad gateway" })() : undefined));
    const message = await failure(w.klyro(...EDIT));
    expect(message).toContain(MAYBE);
    expect(message).toContain(AGAIN);
  });

  it("gives GitHub's reason when it refuses the write", async () => {
    const w = await own();
    w.answer((r) => (r.method === "PATCH" ? reply(422, { message: "zz-too-long" })() : undefined));
    const message = await failure(w.klyro(...EDIT));
    expect(message).toContain("zz-too-long");
    expect(message).not.toContain("may have worked");
    expect(w.patches()).toHaveLength(1);
  });
});

describe.each(WRITES)("the PR klyro change %s acts on", (_, args) => {
  const DRAFT: Partial<FakePull> = { ...OWN, isDraft: true, body: BODY };

  it.each<[string, Partial<FakePull> | undefined]>([
    ["no PR", undefined],
    ["a closed PR", { state: "CLOSED" }],
    ["a PR from a fork's branch of the same name", { headRepo: "owner/r" }],
    ["the owner's PR from another branch", { headRefName: "other" }],
  ])("is not found with %s", async (_name, fields) => {
    const w = await world();
    if (fields !== undefined) w.gh.addPull("o/r#7", { ...DRAFT, ...fields });
    const message = await unwritten(w, args);
    expect(message).toContain("no open PR from klyro/2");
    expect(message).toContain("a PR from another branch is not found");
    expect(message).toContain("klyro change open");
  });

  it("is never another account's", async () => {
    const w = await world();
    w.gh.addPull("o/r#7", { ...DRAFT, author: "mallory" });
    const message = await unwritten(w, args);
    expect(message).toContain("o/r#7 by mallory");
    expect(message).toContain("klyro worker ask");
  });

  it("is not picked from two of the owner's", async () => {
    const w = await world();
    w.gh.addPull("o/r#7", DRAFT);
    w.gh.addPull("o/r#8", { ...DRAFT, author: "owner", baseRefName: "dev" });
    const message = await unwritten(w, args);
    expect(message).toContain("o/r#7, o/r#8");
    expect(message).toContain("klyro worker ask");
  });

  it("is the owner's when another account has one open from the branch too", async () => {
    const w = await world();
    const other = w.gh.addPull("o/r#6", { ...DRAFT, author: "mallory", title: "Other", body: "Other text." });
    w.gh.addPull("o/r#7", DRAFT);
    expect(await w.klyro(...args)).toContain("o/r#7");
    expect(w.patches().length + w.mutations().length).toBe(1);
    expect(other).toMatchObject({ isDraft: true, title: "Other", body: "Other text." });
  });

  it.each<[string, FakePull["state"], string]>([
    ["closed", "CLOSED", "o/r#7 is closed now"],
    ["merged", "MERGED", "o/r#7 is merged now"],
  ])("is refused when it was %s after it was found", async (_name, state, text) => {
    const w = await own(DRAFT);
    w.answer((r, pass) => {
      if (isPullRead(r)) w.pull.state = state;
      return pass();
    });
    expect(await unwritten(w, args)).toContain(text);
  });

  it.each<[string, (r: Sent) => boolean]>([
    ["the list of PRs", (r) => r.path === "/repos/o/r/pulls"],
    ["the PR's body", isPullRead],
  ])("is left alone when GitHub refuses the read of %s", async (_name, matches) => {
    const w = await own(DRAFT);
    w.answer((r) => (matches(r) ? reply(403, { message: "zz-forbidden" })() : undefined));
    expect(await unwritten(w, args)).toContain("zz-forbidden");
  });
});

describe("klyro change ready", () => {
  const draft = (fields: Partial<FakePull> = {}) => own({ isDraft: true, body: BODY, ...fields });

  it("marks a draft into the default branch ready with one mutation that names its node id", async () => {
    const w = await draft();
    const out = await w.klyro("ready");
    expect(out).toContain("Marked o/r#7 ready for review: https://github.com/o/r/pull/7");
    expect(w.mutations().map((r) => r.body?.variables)).toEqual([{ id: FakeGitHub.nodeIdOf(w.pull) }]);
    expect(w.pull.isDraft).toBe(false);
    expect(w.patches()).toEqual([]);
  });

  it.each<[string, Partial<FakePull>]>([
    ["", {}],
    [", also with another base and no closing line", { baseRefName: "dev", body: "Old text." }],
  ])("succeeds with nothing sent for a PR that is ready already%s", async (_, fields) => {
    const w = await draft({ isDraft: false, ...fields });
    expect(await w.klyro("ready")).toContain("o/r#7 is ready for review already");
    expect(w.mutations()).toEqual([]);
    expect(w.sent.filter(isPullRead)).toEqual([]);
  });

  it.each<[string, Partial<FakePull>, readonly string[]]>([
    ["another base branch", { baseRefName: "dev" }, ["dev", "main", "klyro worker ask"]],
    ["a host that names no default branch", { defaultBranch: null }, ["main", "names no default branch", "klyro worker ask"]],
    ["no closing line", { body: "Adds y." }, ["no line that holds only", "klyro change edit --body-file"]],
    ["a closing line only inside the quality section", { body: `Adds y.\n${QUALITY_START}\nCloses o/r#2\n${QUALITY_END}` }, ["no line that holds only", "klyro change edit --body-file"]],
    ["a closing line the quality section cuts in two", { body: `Closes ${SECTION}o/r#2` }, ["no line that holds only", "klyro change edit --body-file"]],
    ["another issue closed too", { body: `${BODY}Fixes #9` }, ["also closes o/r#9", "klyro change edit --body-file"]],
  ])("refuses a draft with %s", async (_, fields, expected) => {
    const w = await draft(fields);
    const message = await unwritten(w, ["ready"]);
    for (const text of expected) expect(message).toContain(text);
    expect(w.pull.isDraft).toBe(true);
  });

  it.each([
    ["another issue closed only inside the quality section", `${BODY}\n${QUALITY_START}\nFixes #9\n${QUALITY_END}`],
    ["a duplicated marker after the quality section", `${BODY}\n${SECTION}\n${QUALITY_END}`],
  ])("is not stopped by %s", async (_, body) => {
    const w = await draft({ body });
    await w.klyro("ready");
    expect(w.pull.isDraft).toBe(false);
  });

  const result = (isDraft?: boolean) => ({ markPullRequestReadyForReview: { pullRequest: isDraft === undefined ? {} : { isDraft } } });
  const UNFINISHED = { message: "Something went wrong while executing your query. This may be the result of a timeout." };

  it("finds the PR ready on a second run after a 502 that followed the change", async () => {
    const w = await draft();
    w.answer((r, pass) => (r.operation === "KlyroMarkReady" ? pass().then(reply(502, { message: "Bad gateway" })) : undefined));
    expect(await failure(w.klyro("ready"))).toContain(MAYBE);
    expect(w.mutations()).toHaveLength(1);
    w.answer(undefined);
    expect(await w.klyro("ready")).toContain("ready for review already");
    expect(w.mutations()).toHaveLength(1);
  });

  it.each<[string, () => Promise<Response>]>([
    ["the connection breaks", () => Promise.reject(new TypeError("fetch failed"))],
    ["the answer is cut short", reply(200, '{"data":{"markPull')],
    ["the answer is empty JSON", reply(200, "null")],
    ["the PR is still a draft", reply(200, { data: result(true) })],
    ["the draft state is missing", reply(200, { data: result() })],
    ["the draft state is missing beside an error", reply(200, { data: result(), errors: [{ message: "zz-other" }] })],
    ["GitHub did not finish the query", reply(200, { data: null, errors: [UNFINISHED] })],
    ["GitHub did not finish the query, and says the PR is no draft", reply(200, { data: result(false), errors: [UNFINISHED] })],
    ["that error is not the first one", reply(200, { data: result(false), errors: [{ message: "zz-other" }, UNFINISHED] })],
  ])("sends the mutation once and says it may have worked when %s", async (_, answer) => {
    const w = await draft();
    w.answer((r) => (r.operation === "KlyroMarkReady" ? answer() : undefined));
    expect(await failure(w.klyro("ready"))).toContain(MAYBE);
    expect(w.mutations()).toHaveLength(1);
  });

  it("is done when the answer says the PR is no draft, beside another error", async () => {
    const w = await draft();
    w.answer((r) => (r.operation === "KlyroMarkReady" ? reply(200, { data: result(false), errors: [{ message: "zz-other" }] })() : undefined));
    expect(await w.klyro("ready")).toContain("Marked o/r#7 ready");
    expect(w.mutations()).toHaveLength(1);
  });

  it.each<[string, () => Promise<Response>]>([
    ["an error and no result", reply(200, { data: { markPullRequestReadyForReview: null }, errors: [{ type: "FORBIDDEN", message: "zz-forbidden" }] })],
    ["an error and no data", reply(200, { errors: [{ message: "zz-forbidden" }] })],
    ["a 403", reply(403, { message: "zz-forbidden" })],
  ])("gives GitHub's reason when the mutation is answered with %s", async (_, answer) => {
    const w = await draft();
    w.answer((r) => (r.operation === "KlyroMarkReady" ? answer() : undefined));
    const message = await failure(w.klyro("ready"));
    expect(message).toContain("zz-forbidden");
    expect(message).not.toContain("may have worked");
    expect(w.mutations()).toHaveLength(1);
  });

  // Throttling is on for this one call, as Klyro runs the client: its plugin wraps a rate limit in an error of its own.
  it("gives GitHub's reason for a rate limit through the client as Klyro runs it", async () => {
    let mutations = 0;
    const headers = { "content-type": "application/json", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3_600) };
    const fetch = (async (input: string | URL | Request) => {
      if (!String(input).endsWith("/graphql")) return new Response('{"node_id":"PR_x"}', { headers: { "content-type": "application/json" } });
      mutations += 1;
      return new Response(JSON.stringify({ data: { markPullRequestReadyForReview: null }, errors: [{ type: "RATE_LIMITED", message: "zz-rate-limit" }] }), { headers });
    }) as typeof globalThis.fetch;
    const host = new GitHubCodeHost(createGitHubClient({ token: TOKEN, fetch, onWarn: () => {} }));
    expect(await failure(host.markChangeReady(parseChangeRef("o/r#7")))).toBe("GitHub did not mark o/r#7 ready: zz-rate-limit");
    expect(mutations).toBe(1);
  });

  it.each<[string, () => Promise<Response>, string]>([
    ["is refused", reply(403, { message: "zz-forbidden" }), "zz-forbidden"],
    ["gives no id", reply(200, { number: 7 }), "GitHub gave no id for o/r#7"],
    ["is cut short", reply(200, '{"node_id":"PR'), "GitHub gave no id for o/r#7"],
  ])("sends no mutation when the read of the node id %s", async (_, answer, text) => {
    const w = await draft();
    // The first read of the PR gives its body, the second one its id.
    w.answer((r) => (isPullRead(r) && w.sent.filter(isPullRead).length === 2 ? answer() : undefined));
    const message = await unwritten(w, ["ready"]);
    expect(message).toContain(text);
    expect(message).not.toContain("may have worked");
  });
});

describe("what klyro change edit and klyro change ready refuse before any request", () => {
  /** Refused with the token set: no request and no program run. */
  const early = async (options: Options, attempt: (w: World) => Promise<unknown>, message: string | RegExp) => {
    const w = await own({ isDraft: true, body: BODY }, options);
    const text = await failure(attempt(w));
    if (typeof message === "string") expect(text).toContain(message);
    else expect(text).toMatch(message);
    expect(w.requests()).toBe(0);
    expect(w.calls).toEqual([]);
    return text;
  };

  describe.each(WRITES)("%s", (name, args) => {
    it.each<[string, Options, string]>([
      ["a manager", { env: { KLYRO_ROLE: "manager" } }, `\`klyro change ${name}\` runs only inside a Klyro worker session`],
      ["a session with no record", { record: null }, "no worktree on record for klyro-worker-a"],
      ["a record with an empty branch", { branch: "" }, "no branch on record for klyro-worker-a"],
      ["another ticket in KLYRO_REF", { env: { KLYRO_REF: "o/r#3" } }, "KLYRO_REF (o/r#3) is not this session's ticket (o/r#2)"],
      ["another folder", { cwd: () => tempDir() }, `klyro change ${name} runs from this worker's worktree, in its top folder`],
    ])("%s", async (_, options, message) => {
      await early(options, (w) => w.klyro(...args), message);
    });

    it("an extra argument", async () => {
      await early({}, (w) => w.klyro(...args, "o/r#3"), /too many arguments/);
    });

    it("a manager with no token, without starting a program", async () => {
      await refusedEarly({ env: { KLYRO_ROLE: "manager" } }, (w) => w.klyro(...args), "runs only inside a Klyro worker session");
    });
  });

  it.each([
    [["edit"], "pass --title '<text>', --body-file <file> or both"],
    [["edit", "--title", ""], "the title is empty"],
    [["edit", "--title", "fixes #9", "--body-file", "none-closing.md"], "the title closes o/r#9"],
    [["edit", "--body-file", "none-closing.md"], "no line that holds only"],
    [["edit", "--body-file", ""], "is not a file in this worker's worktree"],
  ])("%j", async (args, message) => {
    await early(
      {},
      async (w) => {
        await w.write("Adds y.\n", "none-closing.md");
        return w.klyro(...args);
      },
      message,
    );
  });

  it("a body file that is a symlink out of the worktree", async () => {
    await early(
      {},
      async (w) => {
        const file = join(await tempDir(), "b.md");
        await writeFile(file, BODY);
        await symlink(file, join(w.worktree, "link.md"));
        return w.klyro("edit", "--body-file", "link.md");
      },
      "is not a file in this worker's worktree",
    );
  });

  it("a body that looks like it holds a token, without quoting it", async () => {
    const text = await early({}, async (w) => w.klyro("edit", "--body-file", await w.write(`${BODY}${["gh", "p_"].join("")}MARKER\n`)), "token or key");
    expect(text).not.toContain("MARKER");
  });
});

describe("hasClosingLine", () => {
  it.each([
    ["after a comment that ends", "<!-- a\nb -->\nCloses o/r#2", true],
    ["after a one-line comment", "<!-- a -->\nCloses o/r#2", true],
    ["after a fence mark inside a comment", "<!--\n```\n-->\nCloses o/r#2", true],
    ["after a comment mark inside a fence", "```\n<!--\n```\nCloses o/r#2", true],
    ["in a comment that starts later in a line", "a <!-- b\nCloses o/r#2\n-->", false],
    ["in a comment that starts where another ends", "<!-- a\n--> <!-- b\nCloses o/r#2\n-->", false],
    ["in a fence that a later comment mark precedes", "a <!-- b\n```\n-->\nCloses o/r#2\n```", false],
    ["after a comment that starts later in a line and ends", "a <!-- b\nc --> d\nCloses o/r#2", true],
    ["before a paragraph that names the comment mark", "Closes o/r#2\n\nHandle `<!--` in titles.", true],
    ["after a paragraph that names the comment mark, which may open a comment", "Handle `<!--` in titles.\n\nCloses o/r#2", false],
    ["after a blank line in a list item's comment", "- <!-- a\n\n  Closes o/r#2\n  -->", false],
    ["after a blank line in a comment that follows a tag", "<details><!-- a\n\nCloses o/r#2\n-->", false],
    ["after a blank line in a comment that starts where another ends", "<!-- a\n--> <!-- b\nx <!-- y\n\nCloses o/r#2\n-->", false],
    ["in a comment that never ends", "<!-- a\nCloses o/r#2", false],
    ["in a tilde fence", "~~~\n```\nCloses o/r#2\n~~~", false],
    ["after a tab", "\tCloses o/r#2", false],
    ["with another number", "Closes o/r#22", false],
  ])("a line %s", (_, body, expected) => {
    expect(hasClosingLine(body, TICKET)).toBe(expected);
  });
});

describe("closingReferences", () => {
  const read = (text: string) => closingReferences(text, TICKET).map(formatTicketRef);

  it.each(["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved"])("reads the keyword %s, in any letter case", (keyword) => {
    for (const word of [keyword, keyword.toUpperCase()]) expect(read(`x ${word} #9`)).toEqual(["o/r#9"]);
  });

  it.each([
    ["fixes: #9", ["o/r#9"]],
    ["fixes:#9", ["o/r#9"]],
    ["fixes\n#9", ["o/r#9"]],
    ["fixes a/b#9", ["a/b#9"]],
    ["fixes https://github.com/a/b/issues/9", ["a/b#9"]],
    ["fixes http://www.github.com/a/b/pull/9#issuecomment-1", ["a/b#9"]],
    ["fixes https://github.com/a/b/issues/9?x=1", ["a/b#9"]],
    ["fixes #9, fixes #9 and fixes O/R#9", ["o/r#9"]],
    ["fixes #9 and closes #8", ["o/r#9", "o/r#8"]],
    ["fixes#9", ["o/r#9"]],
    ["fixes **#9**", ["o/r#9"]],
    ["_fixes_ _#9_", ["o/r#9"]],
    ["fixes `#9`", ["o/r#9"]],
    ["fixes [#9](x)", ["o/r#9"]],
    ["fixes <https://github.com/a/b/issues/9>", ["a/b#9"]],
    ["prefixes #9", []],
    ["closes the door", []],
    ["see #9", []],
    ["fixes #9th", []],
    ["fixes #0", []],
    ["fixes https://example.com/a/b/issues/9", []],
  ])("reads %j", (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  // What keeps the time linear, checked without a clock: each keyword reads at most 100 characters of a name.
  it("reads names of up to 100 characters, and no longer ones", () => {
    const [longest, longer] = ["a".repeat(100), "a".repeat(101)];
    for (const at of ["", "https://github.com/"]) {
      const number = at === "" ? "#9" : "/issues/9";
      expect(read(`fixes ${at}${longest}/${longest}${number}`)).toEqual([`${longest}/${longest}#9`]);
      expect(read(`fixes ${at}${longer}/b${number}`)).toEqual([]);
      expect(read(`fixes ${at}b/${longer}${number}`)).toEqual([]);
    }
  });

  // Only a coarse backstop: a quadratic read of these takes far longer, on any machine.
  it.each([
    ["closes and a space, repeated", "closes ".repeat(8_572)],
    ["closes and a dot, repeated", "closes.".repeat(8_572)],
    ["closes and an underscore, repeated", "closes_".repeat(8_572)],
    ["closes and spaces", `closes${" ".repeat(60_000)}`],
    ["closes and brackets", `closes${"[".repeat(60_000)}`],
  ])("reads %s in linear time", (_, text) => {
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      expect(read(text)).toEqual([]);
      return performance.now() - start;
    });
    expect(Math.min(...times)).toBeLessThan(1_000);
  });
});

describe("klyro change open for a Linear ticket", () => {
  const LINEAR = "linear:example:o/r:APP-42";
  async function open(title: string, body: string) {
    const w = await world({ record: { ref: LINEAR }, env: { KLYRO_REF: LINEAR } });
    const drafts: unknown[] = [];
    const host: OwnChangeHost = {
      owner: async () => "owner",
      openChangesFrom: async () => [],
      changesClosingEach: async () => [{ status: "fulfilled", value: [] }],
      openDraftChange: async (_, draft) => {
        drafts.push(draft);
        return parseChangeRef("o/r#3");
      },
    };
    await w.write(body);
    const run = openOwnChange({ env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host }, { title, bodyFile: "b.md" });
    return { run, drafts };
  }

  it("opens one whose body holds the line Linear closes the ticket by", async () => {
    const { run, drafts } = await open(TITLE, "Adds y.\n\nFixes APP-42\n");
    expect(await run).toContain("Opened o/r#3 as a draft");
    expect(drafts).toHaveLength(1);
  });

  it.each([
    ["no closing line", TITLE, "Part of APP-42\n", 'no line that holds only "Fixes APP-42"'],
    ["a line the clerk would not read, after an open fence in a quote", TITLE, "> ```\n> x\n\nFixes APP-42\n", 'no line that holds only "Fixes APP-42"'],
    ["the line of a longer id", TITLE, "Fixes APP-421\n", "also closes APP-421"],
    ["another issue closed too", TITLE, "Fixes APP-42\n\nCloses APP-7\n", "also closes APP-7"],
    ["a GitHub issue closed too", TITLE, "Fixes APP-42\n\nCloses #7\n", "also closes o/r#7"],
    ["a title that closes an issue", "Fix APP-42", "Fixes APP-42\n", "the title closes APP-42"],
  ])("refuses %s", async (_, title, body, message) => {
    const { run, drafts } = await open(title, body);
    expect(await failure(run)).toContain(message);
    expect(drafts).toEqual([]);
  });
});

describe("klyro change edit and klyro change ready for a Linear ticket", () => {
  const LINEAR = "linear:example:o/r:APP-42";
  /** The worker's own draft PR with `body`, and what was written to it. */
  async function draftWith(body: string) {
    const w = await world({ record: { ref: LINEAR }, env: { KLYRO_REF: LINEAR } });
    const ref = parseChangeRef("o/r#3");
    const written: unknown[] = [];
    const host = {
      owner: async () => "owner",
      openChangesFrom: async () => [{ ref, author: "owner", draft: true, defaultBranch: "main" }],
      readChange: async () => ({ state: "open", baseRef: "main", body }),
      editChange: async (_: unknown, edit: unknown) => void written.push(edit),
      markChangeReady: async () => void written.push("ready"),
    } as unknown as EditOwnHost & ReadyOwnHost;
    return { w, written, deps: { env: w.env, stateDir: w.paths.stateDir, cwd: w.worktree, host: async () => host } };
  }

  it("send a body, and mark a draft ready, by the line Linear closes the ticket by", async () => {
    const { w, written, deps } = await draftWith("Adds y.\n\nFixes APP-42");
    await w.write("Adds z.\n\nFixes APP-42\n");
    await editOwnChange(deps, { bodyFile: "b.md" });
    await readyOwnChange(deps);
    expect(written).toEqual([{ body: "Adds z.\n\nFixes APP-42" }, "ready"]);
  });

  it.each([
    ["no closing line", "Part of APP-42", 'no line that holds only "Fixes APP-42"'],
    ["another issue closed too", "Fixes APP-42\n\nCloses APP-7", "also closes APP-7"],
  ])("refuse a body with %s, and write nothing", async (_, body, message) => {
    const { w, written, deps } = await draftWith(body);
    await w.write(body);
    expect(await failure(editOwnChange(deps, { bodyFile: "b.md" }))).toContain(message);
    expect(await failure(readyOwnChange(deps))).toContain(message);
    expect(written).toEqual([]);
  });
});
