import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, open, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { codexTranscripts, codexUsageLines, FIRST_LINE_BYTES } from "../src/runtimes/codex/transcripts.js";
import { resolveRuntime, transcriptSources } from "../src/runtimes/index.js";
import type { TranscriptFileSystem } from "../src/runtimes/last-entry.js";
import { readTokenCost, tokenCostLines } from "../src/token-cost.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Codex's session files (klyro-sh/klyro#633): what counts as one, and what Klyro takes from it. */

const FIXTURES = join(import.meta.dirname, "fixtures", "codex");
const sample = (name: string) => readFile(join(FIXTURES, `${name}-0.180.0.jsonl`), "utf8");
/** The ids in the sample files. */
const SESSION = "01990000-0000-7000-8000-000000000001";
const HELPER = "01990000-0000-7000-8000-000000000002";
/** The `n`th made-up id, later ones sorting after earlier ones. */
const uuid = (n: number) => `01990000-0000-7000-9000-${String(n).padStart(12, "0")}`;

const AT = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const line = (type: string, payload: object, at = AT) => `${JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload })}\n`;
const meta = (id: string, cwd: string, more: object = {}) => line("session_meta", { session_id: id, id, cwd, ...more });
const usage = (input: unknown, cached: unknown, write: unknown, output: unknown) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output });
const reply = (thread: string, response: string | undefined, use: object, more: object = {}, at = AT) => line("token_usage_record", { thread_id: thread, response_id: response, model: "gpt-x", usage: use, ...more }, at);
const work = (at = AT) => line("response_item", { type: "message", role: "assistant", content: [] }, at);

/** The Codex home folder, by its real path. */
let home: string;
let cwd: string;
let opened: string[];

/** The real open, with each path noted. */
const counting: TranscriptFileSystem = {
  open: (path, flags) => {
    opened.push(path);
    return open(path, flags);
  },
};
const source = (env: Record<string, string> = { CODEX_HOME: home }, at = "/klyro-test/home") => codexTranscripts(env, at, counting);

beforeEach(async () => {
  const base = await realpath(await tempDir());
  home = join(base, "codex");
  cwd = join(base, "project");
  opened = [];
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(cwd);
  await writeFile(join(home, "auth.json"), '{"made":"up"}');
});

const fileName = (id: string, time = "2026-12-10T12-00-00") => `rollout-${time}-${id}.jsonl`;

/** Writes a session file, by default at its place in the day folder of 2026-12-10, and gives its path. */
async function put(name: string, text: string, day = "2026/12/10"): Promise<string> {
  const file = join(home, "sessions", day, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}
const touch = (file: string, at: number) => utimes(file, at / 1000, at / 1000);

const names = async (from = source()) => {
  const folders = await from.folders();
  return "names" in folders ? [...folders.names].sort() : expect.fail(folders.unavailable);
};

describe("usageLines", () => {
  const replies = (text: string) => codexUsageLines(text).filter((l) => l.usage !== undefined);

  it("gives each reply of the sample session once, with its own id, model and tokens, and nothing for the counts that repeat them", async () => {
    const text = await sample("session");
    const lines = codexUsageLines(text);
    expect(lines).toHaveLength(text.trim().split("\n").length);
    expect(lines[0]).toEqual({ at: AT, cwd: "/workspace/project", length: text.indexOf("\n") });
    expect(lines.slice(1).every((l) => l.cwd === undefined)).toBe(true);
    expect(replies(text)).toEqual([
      { at: AT + MIN, length: expect.any(Number), requestId: "resp-1", model: "gpt-5.6-codex", usage: { input: 300, cacheCreation: 100, cacheRead: 600, output: 50 } },
      { at: AT + 2 * MIN + 1000, length: expect.any(Number), requestId: "resp-2", model: "gpt-5.6-codex", usage: { input: 300, cacheCreation: 0, cacheRead: 1200, output: 80 } },
    ]);
  });

  it("counts a helper's own replies, not those copied from its parent", async () => {
    const text = await sample("helper");
    expect(replies(text).map((l) => l.requestId)).toEqual(["resp-h1"]);
    // Only the first `session_meta` says whose file it is.
    expect(codexUsageLines(text).flatMap((l) => l.cwd ?? [])).toEqual(["/workspace/project/docs"]);
  });

  it("splits input_tokens into its cached, cache-write and other tokens, never below zero", () => {
    const one = (use: object) => replies(meta(SESSION, "/w") + reply(SESSION, "r", use))[0]?.usage;
    expect(one(usage(100, 60, 30, 5))).toEqual({ input: 10, cacheCreation: 30, cacheRead: 60, output: 5 });
    expect(one(usage(100, 70, 30, 5))).toEqual({ input: 0, cacheCreation: 30, cacheRead: 70, output: 5 });
    expect(one(usage(100, 90, 30, 5))).toEqual({ input: 0, cacheCreation: 30, cacheRead: 90, output: 5 });
    expect(one(usage(-1, 1.5, undefined, "7"))).toEqual({ input: 0, cacheCreation: 0, cacheRead: 0, output: 0 });
    expect(one({})).toEqual({ input: 0, cacheCreation: 0, cacheRead: 0, output: 0 });
  });

  it("gives no usage without a response id, of another thread, or before a session_meta", () => {
    const use = usage(10, 0, 0, 1);
    expect(replies(meta(SESSION, "/w") + reply(SESSION, undefined, use) + reply(SESSION, "", use) + reply(HELPER, "r", use))).toEqual([]);
    expect(replies(reply(SESSION, "r", use))).toEqual([]);
  });

  it("leaves out a line cut in half, an array and an empty line", () => {
    const text = `${meta(SESSION, "/w")}[1]\n\n${reply(SESSION, "r1", usage(1, 0, 0, 1))}${reply(SESSION, "r2", usage(1, 0, 0, 1)).slice(0, 80)}`;
    expect(codexUsageLines(text)).toHaveLength(2);
    expect(replies(text).map((l) => l.requestId)).toEqual(["r1"]);
  });

  it("cleans and cuts a model's name", () => {
    const model = (name: unknown) => replies(meta(SESSION, "/w") + reply(SESSION, "r", usage(1, 0, 0, 1), { model: name }))[0]?.model;
    expect(model("gpt\u001b[31m|x")).toBe("gpt??31m?x");
    expect(model("m".repeat(100))).toBe("m".repeat(60));
    expect(model(undefined)).toBeUndefined();
  });
});

describe("folders and list", () => {
  it("lists a session under its folder, with its helper wherever that ran", async () => {
    const own = await put(fileName(SESSION), await sample("session"));
    const helper = await put(fileName(HELPER, "2026-12-11T00-00-01"), await sample("helper"), "2026/12/11");
    const s = source();
    expect(s.location).toBe(join(home, "sessions"));
    expect(s.folderOf("/workspace/project")).toBe("/workspace/project");
    expect(await names(s)).toEqual(["/workspace/project"]);
    expect(await s.list("/workspace/project")).toEqual([
      { file: own, session: SESSION, helper: false },
      { file: helper, session: SESSION, helper: true },
    ]);
    expect(await s.list("/workspace/project/docs")).toEqual([]);
  });

  it("does not list a helper without its session's own file, and takes a missing session_id as the thread's own", async () => {
    await put(fileName(HELPER), meta(HELPER, cwd, { session_id: SESSION }));
    expect(await names()).toEqual([]);
    expect(await source().list(cwd)).toEqual([]);
    const own = await put(fileName(uuid(1)), meta(uuid(1), cwd, { session_id: undefined }));
    expect(await source().list(cwd)).toEqual([{ file: own, session: uuid(1), helper: false }]);
  });

  it("leaves out links, other names, depths and first lines", async () => {
    const elsewhere = join(dirname(home), "elsewhere");
    await mkdir(elsewhere);
    const real = join(elsewhere, fileName(uuid(1)));
    await writeFile(real, meta(uuid(1), "/linked-file"));
    await put(fileName(uuid(2)), meta(uuid(3), "/other-id"));
    await symlink(real, join(home, "sessions/2026/12/10", basename(real)));
    await symlink(elsewhere, join(home, "sessions/2026/12/11"), "dir");
    await put(fileName(uuid(4)), "not json\n");
    await put(fileName(uuid(5)), line("event_msg", { id: uuid(5), session_id: uuid(5), cwd: "/no-meta" }));
    await put(`${fileName(uuid(6))}.zst`, meta(uuid(6), "/compressed"));
    await put(fileName(uuid(7)), meta(uuid(7), "/shallow"), "2026/12");
    await put(fileName(uuid(8)), meta(uuid(8), "/deep"), "2026/12/10/01");
    await put(fileName(uuid(9)), meta(uuid(9), "/no-date"), "2026/12/xx");
    await put(fileName("--last"), meta("--last", "/option"));
    await put(fileName(uuid(10)), meta(uuid(10), "/bad-session", { session_id: "--last" }));
    await put(fileName(uuid(11)), meta(uuid(11), "/counted"));
    expect(await names()).toEqual(["/counted"]);
    for (const folder of ["/linked-file", "/other-id", "/no-meta", "/compressed", "/shallow", "/deep", "/no-date", "/option", "/bad-session"]) expect(await source().list(folder), folder).toEqual([]);
  });

  it("gives only the file with the newest name of a thread", async () => {
    const id = uuid(1);
    await put(fileName(id), meta(id, "/before"));
    const reverted = await put(fileName(`${id}_${uuid(2)}`), meta(id, cwd));
    expect(await names()).toEqual([cwd]);
    expect(await source().list(cwd)).toEqual([{ file: reverted, session: id, helper: false }]);
    const later = await put(fileName(`${id}_${uuid(3)}`, "2026-12-11T09-00-00"), meta(id, cwd), "2026/12/11");
    expect((await source().list(cwd)).map((f) => f.file)).toEqual([later]);
  });

  it("opens each of 200 files once for folders() and a list of each of 50 folders", async () => {
    for (let i = 0; i < 200; i += 1) await put(fileName(uuid(i)), meta(uuid(i), `/w/${i % 50}`), `2026/12/${10 + (i % 5)}`);
    const s = source();
    const folders = await names(s);
    expect(folders).toHaveLength(50);
    for (const folder of folders) expect(await s.list(folder)).toHaveLength(4);
    expect(opened).toHaveLength(200);
    expect(new Set(opened).size).toBe(200);
  });

  it("reads a first line of 8 MiB and reports a longer one and an unreadable file once each, but not one that is gone", async () => {
    const id = uuid(1);
    const short = meta(id, cwd, { pad: "" }).length - 1;
    const fits = await put(fileName(id), meta(id, cwd, { pad: "x".repeat(FIRST_LINE_BYTES - short) }));
    const long = await put(fileName(uuid(2)), meta(uuid(2), "/long", { pad: "secret".repeat(FIRST_LINE_BYTES / 6 + 1) }));
    const closed = await put(fileName(uuid(3)), meta(uuid(3), "/closed"));
    await put(fileName(uuid(4)), meta(uuid(4), "/gone"));
    await chmod(closed, 0o000);
    const gone: TranscriptFileSystem = {
      open: async (path, flags) => {
        if (path.includes(uuid(4))) await rm(path, { force: true });
        return counting.open(path, flags);
      },
    };
    const s = codexTranscripts({ CODEX_HOME: home }, "/klyro-test/home", gone);
    const errors: unknown[] = [];
    expect(await names(s)).toEqual([cwd]);
    expect((await s.list(cwd)).map((f) => f.file)).toEqual([fits]);
    for (const folder of [cwd, "/long", "/closed"]) await s.list(folder, (error) => errors.push(error));
    // Root reads a file whatever its mode.
    expect(errors.map((e) => (e as NodeJS.ErrnoException).code ?? (e as Error).message).sort()).toEqual([...(process.getuid?.() === 0 ? [] : ["EACCES"]), "the first line of a Codex session file is too long"]);
    // A list without folders() before it reads and reports by itself.
    const alone: unknown[] = [];
    await source().list(cwd, (error) => alone.push(error));
    expect(alone).toHaveLength(errors.length);
    expect(String(errors)).not.toContain("secret");
    expect(opened.filter((path) => path === long)).toHaveLength(1);
  });

  it("reads again a first line that Codex had not finished", async () => {
    const text = meta(uuid(1), cwd);
    const file = await put(fileName(uuid(1)), text.slice(0, 40));
    expect(await names()).toEqual([]);
    await appendFile(file, text.slice(40));
    expect(await names()).toEqual([cwd]);
  });

  it("has no names without a sessions folder, and is unavailable when it cannot be read", async () => {
    await rm(join(home, "sessions"), { recursive: true });
    expect(await source().folders()).toEqual({ names: [] });
    expect(await source().list(cwd, (error) => expect.fail(String(error)))).toEqual([]);
    await writeFile(join(home, "sessions"), "");
    expect(await source().folders()).toEqual({ unavailable: `Codex's sessions folder ${join(home, "sessions")} cannot be read (ENOTDIR); check its permissions` });
    if (process.getuid?.() === 0) return;
    await rm(join(home, "sessions"));
    await mkdir(join(home, "sessions"), { mode: 0o000 });
    expect(await source().folders()).toEqual({ unavailable: `Codex's sessions folder ${join(home, "sessions")} cannot be read (EACCES); check its permissions` });
    await chmod(join(home, "sessions"), 0o700);
  });

  it("escapes the folder it cannot read", async () => {
    const odd = `${home}\u202e`;
    await mkdir(odd);
    await writeFile(join(odd, "sessions"), "");
    const folders = await source({ CODEX_HOME: odd }).folders();
    expect("unavailable" in folders ? folders.unavailable : "").toContain("codex\\u202e/sessions cannot be read");
  });
});

it("escapes and cuts a helper's type, and gives unknown without one", async () => {
  const type = async (role: unknown) => {
    await rm(join(home, "sessions"), { recursive: true });
    // A fresh name each time: a file's first line is kept.
    const id = uuid(opened.length + 1);
    return source().helperType(await put(fileName(id), meta(id, cwd, { session_id: SESSION, agent_role: role })));
  };
  expect(await type("explorer")).toBe("explorer");
  expect(await type("a\u001b[31m|b")).toBe("a\\u001b[31m\\|b");
  expect(await type("r".repeat(100))).toBe("r".repeat(60));
  for (const none of [undefined, "", "  ", 7]) expect(await type(none), String(none)).toBe("unknown");
  expect(await source().helperType(join(home, "auth.json"))).toBe("unknown");
});

describe("lastWorkAt", () => {
  it("is the last work line's time, also after an idle compaction, and never later than the file's own", async () => {
    const file = await put(fileName(SESSION), await sample("session"));
    await touch(file, AT + 60 * MIN);
    expect(await source().lastWorkAt(file)).toBe(AT + 2 * MIN);
    await appendFile(file, await sample("compaction"));
    await touch(file, AT + 181 * MIN);
    expect(await source().lastWorkAt(file)).toBe(AT + 2 * MIN);
    await appendFile(file, line("response_item", { type: "function_call_output", call_id: "c", output: "" }, AT + 200 * MIN));
    await touch(file, AT + 200 * MIN);
    expect(await source().lastWorkAt(file)).toBe(AT + 200 * MIN);
    await touch(file, AT + 190 * MIN);
    expect(await source().lastWorkAt(file)).toBe(AT + 190 * MIN);
  });

  it("does not take any kind of compaction item, another role's message or a payload that is no object for work", async () => {
    const file = await put(fileName(SESSION), meta(SESSION, cwd) + work());
    const items = [...["compaction", "compaction_summary", "context_compaction", "compaction_trigger"].map((type) => ({ type })), { type: "message", role: "user" }, { type: "message", role: "developer" }, { type: "message", role: "system" }, {}];
    await appendFile(file, items.map((item) => line("response_item", item, AT + MIN)).join(""));
    await appendFile(file, `{"timestamp":"2026-12-10T13:00:00Z","type":"response_item","payload":null}\n`);
    await touch(file, AT + 60 * MIN);
    expect(await source().lastWorkAt(file)).toBe(AT);
  });

  it("is undefined for a path outside sessions, a file that does not count, a FIFO and a missing file", { timeout: 5000 }, async () => {
    const outside = join(cwd, fileName(SESSION));
    await writeFile(outside, meta(SESSION, cwd) + work());
    const other = await put(fileName(uuid(1)), meta(uuid(2), cwd) + work());
    const fifo = join(dirname(other), fileName(uuid(3)));
    execFileSync("mkfifo", [fifo]);
    for (const path of [outside, other, fifo, join(dirname(other), fileName(uuid(4))), join(home, "auth.json"), dirname(other), "", "relative"]) expect(await source().lastWorkAt(path), path).toBeUndefined();
    expect(opened).toEqual([other]);
  });
});

describe("writtenAfter", () => {
  it("finds a resumed session in an old day folder, and no other folder's", async () => {
    const resumed = await put(fileName(SESSION, "2026-10-01T08-00-00"), meta(SESSION, cwd) + work(), "2026/10/01");
    const old = await put(fileName(uuid(1)), meta(uuid(1), "/old"));
    const other = await put(fileName(uuid(2)), meta(uuid(2), "/other"));
    await touch(resumed, AT);
    await touch(old, AT - DAY);
    await touch(other, AT);
    expect(await source().writtenAfter([cwd], AT - MIN)).toBe(true);
    expect(await source().writtenAfter([cwd], AT)).toBe(false);
    expect(await source().writtenAfter(["/old", "/elsewhere"], AT - MIN)).toBe(false);
    // Only a file changed since is opened.
    expect(opened).not.toContain(old);
  });
});

describe("conversation", () => {
  const NOT = { fail: "its transcript is not a Codex conversation" };
  const GONE = { fail: "its Codex transcript is gone" };
  const ANOTHER = { fail: "its Codex transcript belongs to another folder" };

  it("gives the thread's id for the session's own file, with the folder by either name", async () => {
    const link = `${cwd}-link`;
    await symlink(cwd, link, "dir");
    const file = await put(fileName(SESSION), meta(SESSION, cwd));
    expect(await source().conversation(file, cwd)).toEqual({ id: SESSION });
    expect(await source().conversation(file, link)).toEqual({ id: SESSION });
    const reverted = await put(fileName(`${SESSION}_${uuid(1)}`), meta(SESSION, cwd));
    expect(await source().conversation(reverted, cwd)).toEqual({ id: SESSION });
    expect(await source().conversation(file, cwd)).toEqual({ id: SESSION });
  });

  it("refuses every other file", async () => {
    const file = await put(fileName(SESSION), meta(SESSION, cwd));
    const helper = await put(fileName(HELPER), meta(HELPER, cwd, { session_id: SESSION }));
    const option = await put(fileName("--last"), meta("--last", cwd));
    const outside = join(cwd, fileName(SESSION));
    await writeFile(outside, meta(SESSION, cwd));
    const linked = join(dirname(file), fileName(uuid(5)));
    await writeFile(join(cwd, "target"), meta(uuid(5), cwd));
    await symlink(join(cwd, "target"), linked);
    const linkedDay = join(home, "sessions/2026/12/11");
    await symlink(dirname(file), linkedDay, "dir");
    expect(await source().conversation(file, "/elsewhere")).toEqual(ANOTHER);
    expect(await source().conversation(join(dirname(file), fileName(uuid(9))), cwd)).toEqual(GONE);
    expect(await source().conversation(join(home, "sessions/2025/01/01", fileName(uuid(9))), cwd)).toEqual(GONE);
    const dotted = `${dirname(file)}/../10/${basename(file)}`;
    for (const path of [helper, option, outside, linked, join(linkedDay, basename(file)), dotted, join(home, "auth.json"), "", basename(file)]) expect(await source().conversation(path, cwd), path).toEqual(NOT);
  });

  it("refuses an older file when the thread's newest one names another folder", async () => {
    const file = await put(fileName(SESSION), meta(SESSION, cwd));
    await put(fileName(`${SESSION}_${uuid(1)}`, "2026-12-11T00-00-00"), meta(SESSION, "/other"), "2026/12/11");
    expect(await source().conversation(file, cwd)).toEqual(ANOTHER);
  });
});

describe("CODEX_HOME", () => {
  it("may be a link: a file is known by its path through the link and by its real one", async () => {
    const link = `${home}-link`;
    await symlink(home, link, "dir");
    const file = await put(fileName(SESSION), meta(SESSION, cwd) + work());
    await touch(file, AT + MIN);
    for (const path of [file, file.replace(home, link)]) {
      expect(await source({ CODEX_HOME: link }).lastWorkAt(path), path).toBe(AT);
      expect(await source({ CODEX_HOME: link }).conversation(path, cwd), path).toEqual({ id: SESSION });
    }
  });

  it("may hold a sessions folder that is a link", async () => {
    const kept = join(dirname(home), "kept");
    await rename(join(home, "sessions"), kept);
    await symlink(kept, join(home, "sessions"), "dir");
    const file = await put(fileName(SESSION), meta(SESSION, cwd));
    expect(await names()).toEqual([cwd]);
    for (const path of [file, file.replace(join(home, "sessions"), kept)]) expect(await source().conversation(path, cwd), path).toEqual({ id: SESSION });
  });

  it.each([
    ["relative/codex", "CODEX_HOME is a relative path"],
    ["/klyro-test/*", "CODEX_HOME holds a character that deny rules read as a pattern"],
  ])("opens nothing for %s", async (folder, problem) => {
    const s = source({ CODEX_HOME: folder });
    const file = join(folder, "sessions/2026/12/10", fileName(SESSION));
    expect(await s.folders()).toEqual({ unavailable: problem });
    expect(await s.list(cwd, (error) => expect.fail(String(error)))).toEqual([]);
    expect(await s.lastWorkAt(file)).toBeUndefined();
    expect(await s.writtenAfter([cwd], 0)).toBe(false);
    expect(await s.conversation(file, cwd)).toEqual({ fail: `${problem}, so its Codex transcript is not read` });
    expect(await s.helperType(file)).toBe("unknown");
    expect(opened).toEqual([]);
  });

  it("refuses a pattern in a folder that exists too", async () => {
    const odd = join(dirname(home), "codex*");
    await rename(home, odd);
    home = odd;
    const file = await put(fileName(SESSION), meta(SESSION, cwd) + work());
    const s = source();
    expect(await s.list(cwd)).toEqual([]);
    expect(await s.writtenAfter([cwd], 0)).toBe(false);
    expect(await s.lastWorkAt(file)).toBeUndefined();
    expect(await s.conversation(file, cwd)).toHaveProperty("fail");
    expect(opened).toEqual([]);
  });

  it.each([{}, { CODEX_HOME: "" }])("reads .codex in the home folder for %o", async (env: Record<string, string>) => {
    const owner = dirname(home);
    await rename(home, join(owner, ".codex"));
    home = join(owner, ".codex");
    const file = await put(fileName(SESSION), meta(SESSION, cwd) + work());
    const s = source(env, owner);
    expect(await names(s)).toEqual([cwd]);
    expect(await s.list(cwd)).toEqual([{ file, session: SESSION, helper: false }]);
    expect(await s.lastWorkAt(file)).toBe(AT);
    expect(await s.writtenAfter([cwd], 0)).toBe(true);
    expect(await s.conversation(file, cwd)).toEqual({ id: SESSION });
  });
});

it("opens only files below sessions, never the sign-in beside it", async () => {
  const file = await put(fileName(SESSION), meta(SESSION, cwd) + work());
  const helper = await put(fileName(HELPER), meta(HELPER, cwd, { session_id: SESSION, agent_role: "explorer" }));
  await symlink(join(home, "auth.json"), join(dirname(file), fileName(uuid(1))));
  const s = source();
  await s.folders();
  await s.list(cwd);
  for (const path of [file, helper, join(dirname(file), fileName(uuid(1))), join(home, "auth.json"), join(home, "sessions", "..", "auth.json")]) {
    await s.helperType(path);
    await s.lastWorkAt(path);
    await s.conversation(path, cwd);
  }
  await s.writtenAfter([cwd], 0);
  expect(new Set(opened)).toEqual(new Set([file, helper]));
});

it("lets the token cost sum a ticket's worker on Codex and its helpers, each reply once, and leaves the owner's own sessions out", async () => {
  const now = new FakeClock().now();
  const at = now - DAY;
  const stateDir = join(dirname(home), "state");
  const worktree = join(stateDir, "worktrees", "o", "r", "2");
  await mkdir(worktree, { recursive: true });
  const [worker, helper, sub, owner] = [uuid(1), uuid(2), uuid(3), uuid(4)] as const;
  const first = reply(worker, "r1", usage(1000, 600, 100, 50), {}, at);
  const files = [
    await put(fileName(worker), meta(worker, worktree) + first + reply(worker, "r2", usage(500, 500, 0, 7), {}, at) + first),
    await put(fileName(helper), meta(helper, worktree, { session_id: worker, agent_role: "explorer" }) + meta(worker, worktree) + first + reply(helper, "r3", usage(20, 0, 0, 3), {}, at)),
    await put(fileName(sub), meta(sub, join(worktree, "docs"), { session_id: worker, agent_role: "explorer" }) + reply(sub, "r4", usage(40, 0, 0, 5), {}, at)),
    await put(fileName(owner), meta(owner, "/klyro-test/private") + reply(owner, "r5", usage(9999, 0, 0, 9999), { model: "owner-model" }, at)),
  ];
  for (const file of files) await touch(file, now);
  const config = parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } });
  const claude = join(dirname(home), "claude");
  await mkdir(join(claude, "projects"), { recursive: true });
  const transcripts = transcriptSources(config, { CODEX_HOME: home, CLAUDE_CONFIG_DIR: claude }, "/klyro-test/home", (id) => resolveRuntime(config, id));
  expect(transcripts.noUsage).toEqual([]);
  const cost = await readTokenCost({ transcripts, stateDir, events: [{ id: 1, at: new Date(at).toISOString(), type: "claimed", track: "o/r#1", ticket: "o/r#2", detail: "" }], now, days: 7 });
  if ("unavailable" in cost) return expect.fail(cost.unavailable);
  const row = (label: string) => cost.rows.find((r) => r.label === label)?.now;
  expect(row("Worker")).toEqual({ requests: 2, newInput: 400, cachedInput: 1100, output: 57 });
  expect(row("helper: explorer")).toEqual({ requests: 2, newInput: 60, cachedInput: 0, output: 8 });
  expect(cost.rows.map((r) => r.label)).toEqual(["Manager", "Worker", "Triage", "helper: explorer"]);
  expect(cost.byRuntime.map((r) => [r.runtime, r.model])).toEqual([["cx", "gpt-x"], ["cx", "gpt-x"]]);
  expect(cost.unknown).toEqual([]);
  expect(cost.unreadable).toBe(0);
  expect(tokenCostLines(cost).join("\n")).not.toMatch(/private|owner-model|9999/);
});
