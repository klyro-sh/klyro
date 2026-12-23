/**
 * `klyro change open` (klyro-sh/klyro#363): a worker opens its own ticket's
 * draft PR with the owner's token, from outside its sandbox. So these tests
 * prove what it refuses as much as what it sends: another session, ticket,
 * repo or file, a second PR, and a title or body that closes another issue or
 * holds what it must not, before any token read or request.
 */
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { closingReferences, hasClosingLine } from "../src/github/closing.js";
import { CHECK_KINDS, QUALITY_END, QUALITY_START } from "../src/quality/report.js";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import { openOwnChange, type OwnChangeHost } from "../src/sessions/own-change.js";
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

afterEach(() => {
  for (const text of texts.splice(0)) expect(text).not.toContain(TOKEN);
  for (const url of urls.splice(0)) expect(url.startsWith("https://api.github.com/"), url).toBe(true);
});

interface Options {
  readonly env?: Record<string, string | undefined>;
  readonly record?: Partial<SessionRecord> | null;
  readonly cwd?: (worktree: string) => Promise<string>;
  /** Branches on the host; `klyro/2` when unset. */
  readonly branches?: readonly string[];
  /** Answers the create call in place of the fake; `make` lets the fake make the PR. */
  readonly onCreate?: (make: () => Promise<Response>) => Promise<Response>;
}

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
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" },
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
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    requests += 1;
    if (init?.method === "POST" && url.endsWith("/repos/o/r/pulls")) {
      creates += 1;
      if (onCreate !== undefined) return onCreate(() => gh.fetch(input, init));
    }
    return gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const klyro = async (...args: string[]): Promise<string> => {
    let out = "";
    const print = (text: string) => {
      out += text;
    };
    const program = buildProgram({ env, paths, cwd, run, out: print, fail: () => {}, interactive: async () => 0, github: { fetch, throttle: false }, clock: new FakeClock() });
    for (const command of [program, ...program.commands.flatMap((c) => [c, ...c.commands])]) command.exitOverride().configureOutput({ writeErr: print });
    try {
      await program.parseAsync(["node", "klyro", "change", ...args]);
    } catch (error) {
      texts.push((error as Error).message, String((error as Error).stack));
      throw error;
    } finally {
      texts.push(out);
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

  it("names the owner's open PR from the branch, and says to go on with it", async () => {
    const w = await existing("o/r#7", { headRefName: "klyro/2", author: "Owner" });
    const message = await failure(w.open());
    expect(message).toContain("o/r#7");
    expect(message).toContain("go on with that PR");
    expect(message).not.toContain("klyro change edit");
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
