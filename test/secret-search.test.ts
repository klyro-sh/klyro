import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { runProcess, type Runner, type RunResult } from "../src/exec.js";
import { SECRET_OWNER_ONLY } from "../src/owner-only.js";
import { resolvePaths } from "../src/paths.js";
import { openChecked } from "../src/quality/checked.js";
import { runScan } from "../src/quality/scan.js";
import { LEFT_OUT } from "../src/secret-store/forms.js";
import { safeGitEnv, type WorktreeGit } from "../src/sessions/safe-git.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempDir } from "./helpers.js";

/** `klyro secret search`: real git on a bare repository of this disk in GitHub's place, and the fake secret store. */

/** Made up; its encoded forms all differ from it. */
const V = 'made-up "one" & a+b/???1';
const W = "another made-up value";
const spellings = (value: string) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), Buffer.from(value).toString("base64").replace(/=+$/, ""), Buffer.from(value).toString("hex")];

const ADVICE =
  "Replace each of these keys at its provider first: whoever could read the repository may have it. Store the new value with klyro secret set <name>. Taking a key out of the history does not make it safe again, since clones, forks and GitHub's pull requests keep it.\n";
const LAST = "It did not look at issues, comments, releases, the wiki, logs of Actions, names of branches and tags, submodules or files in Git LFS.\n";
const INCOMPLETE = "So the search is not complete.\n";
const USE = "use `klyro secret search <owner/repo>`, with one repository and nothing else; what was typed is not repeated here, since it may hold a value";
const clean = (commits: number, branches: number, tags: number, pulls: number) => `No stored value is in the ${commits} commits of o/r: ${branches} branches, ${tags} tags and ${pulls} pull requests.\n${LAST}`;
const short = (id: string) => id.slice(0, 12);

type Files = Readonly<Record<string, string>>;

/** A bare repository that stands for GitHub's, written without a checkout. */
async function gitHub(root?: string) {
  const dir = join(root ?? (await tempDir()), "github.git");
  const git = async (args: readonly string[], input?: string): Promise<string> => {
    const env = { ...safeGitEnv(), GIT_DIR: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const result = await runProcess("git", args, { env, ...(input !== undefined ? { input } : {}) });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  await git(["init", "-q", "--bare", dir]);
  const blob = (text: string) => git(["hash-object", "-w", "--stdin"], text);
  const tree = async (files: Files) => {
    const entries = await Promise.all(Object.entries(files).map(async ([path, text]) => `100644 blob ${await blob(text)}\t${path}\0`));
    return git(["mktree", "-z"], entries.join(""));
  };
  const commit = async (files: Files, parents: readonly string[] = [], message = "m") => git(["commit-tree", await tree(files), ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  const ref = (name: string, id: string) => git(["update-ref", `refs/${name}`, id]);
  const drop = (name: string) => git(["update-ref", "-d", `refs/${name}`]);
  /** An annotated tag object. */
  const tagObject = (name: string, type: string, id: string, message: string) => git(["hash-object", "-t", "tag", "-w", "--stdin"], `object ${id}\ntype ${type}\ntag ${name}\ntagger t <t@example.com> 1 +0000\n\n${message}\n`);
  return { dir, git, blob, tree, commit, ref, drop, tagObject };
}
type GitHub = Awaited<ReturnType<typeof gitHub>>;

const storeOf = (values: Files) => {
  const data = new FakeSecretData();
  for (const [name, value] of Object.entries(values)) data.values.set(name, value);
  return new FakeSecretStore(data);
};

type Answer = (args: readonly string[]) => Partial<RunResult> | undefined;

/** Klyro on a state folder of its own; `answer` answers in git's place. */
async function world(github: GitHub | undefined, { root, answer = () => undefined, onGit }: { root?: string; answer?: Answer; onGit?: () => void } = {}) {
  const at = root ?? (await tempDir());
  const paths = resolvePaths({ KLYRO_CONFIG_DIR: join(at, "config"), KLYRO_STATE_DIR: join(at, "state") }, at);
  const clock = new FakeClock();
  const calls: string[][] = [];
  const run: Runner = async (program, args, options) => {
    if (program !== "git") return { code: 127, stdout: "", stderr: "" };
    calls.push([...args]);
    onGit?.();
    const own = answer(args);
    if (own !== undefined) return { code: 0, stdout: "", stderr: "", ...own };
    const mapped = args.includes("fetch") ? ["-c", "protocol.file.allow=always", ...args.map((a) => (a === "https://github.com/o/r.git" ? (github?.dir ?? join(at, "none")) : a))] : args;
    return runProcess(program, mapped, { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  };
  /** One command: standard output, standard error, the error and the exit code. */
  const klyro = async (words: readonly string[], { store = storeOf({ one: V, two: W }), env = {}, terminal = false }: { store?: FakeSecretStore; env?: Record<string, string>; terminal?: boolean } = {}) => {
    let [out, err, code] = ["", "", 0];
    const program = buildProgram({ env, paths, run, clock, secretStore: store, out: (text) => void (out += text), err: (text) => void (err += text), fail: () => void (code = 1), interactive: async () => 0, errIsTerminal: () => terminal });
    const error = await program.parseAsync(["node", "klyro", "secret", "search", ...words]).then(() => undefined, (e: Error) => e);
    if (error !== undefined) code = 1;
    const all = [out, err, error?.stack ?? "", String(error?.cause)].join("\n");
    for (const value of [V, W]) for (const text of spellings(value)) expect(all).not.toContain(text);
    return { out, err, error: error?.message, code };
  };
  const search = (options?: Parameters<typeof klyro>[1]) => klyro(["o/r"], options);
  return { paths, clock, calls, run, klyro, search };
}

/** The files below a folder, without the git copy itself. */
async function filesOf(dir: string): Promise<string> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((f) => f.isFile() && !f.parentPath.includes("r.git"));
  return (await Promise.all(files.map(async (f) => `${f.name}\n${await readFile(join(f.parentPath, f.name), "utf8")}`))).join("\n");
}

describe("where a value is found", () => {
  /** Each place has a value of its own in one shared repository; `line` is what the search prints after the secret's name. */
  const PLACES = ["removed", "unmerged", "tag-only", "pull", "first", "message", "tag-message", "inner-tag", "name", "merge", "base64"] as const;
  type Place = (typeof PLACES)[number];
  const valueOf = (place: Place) => `made-up value of ${place}!`;
  const lines = new Map<Place, string>();
  let github: GitHub;

  beforeAll(async () => {
    // Not tempDir: that one is removed after each test.
    github = await gitHub(await mkdtemp(join(tmpdir(), "klyro-search-")));
    const { commit, ref, tagObject } = github;
    const put = (place: Place, text = valueOf(place)) => `x\n${text}\n`;
    const plain = (place: Place, id: string, at: string, form = "plain") => lines.set(place, `${at}, a stored secret, ${form}, in commit ${short(id)}`);
    const first = await commit({ "a.txt": put("first") });
    plain("first", first, "a.txt, line 2");
    const removed = await commit({ "k.ts": put("removed") }, [first]);
    plain("removed", removed, "k.ts, line 2");
    const after = await commit({ "k.ts": "env()\n" }, [removed]);
    const message = await commit({ "k.ts": "env()\n" }, [after], `m\n\n${valueOf("message")}`);
    plain("message", message, "(commit message)");
    const name = await commit({ "k.ts": "env()\n", [valueOf("name")]: "" }, [message]);
    plain("name", name, "(file name)");
    const side = await commit({ "k.ts": "env()\n", "side.txt": "s\n" }, [message]);
    const merge = await commit({ "k.ts": "env()\n", "side.txt": "s\n", "m.txt": put("merge") }, [name, side]);
    plain("merge", merge, "m.txt, line 2");
    const encoded = await commit({ "e.txt": put("base64", Buffer.from(valueOf("base64")).toString("base64")) }, [merge]);
    plain("base64", encoded, "e.txt, line 2", "base64");
    await ref("heads/main", encoded);
    const unmerged = await commit({ "u.txt": put("unmerged") }, [first]);
    plain("unmerged", unmerged, "u.txt, line 2");
    await ref("heads/feature/x", unmerged);
    const tagged = await commit({ "t.txt": put("tag-only") });
    plain("tag-only", tagged, "t.txt, line 2");
    await ref("tags/v1", tagged);
    const pull = await commit({ "p.txt": put("pull") }, [first]);
    plain("pull", pull, "p.txt, line 2");
    await ref("pull/7/head", pull);
    const annotated = await tagObject("v2", "commit", first, valueOf("tag-message"));
    lines.set("tag-message", `(tag message), a stored secret, plain, in tag ${short(annotated)}`);
    await ref("tags/v2", annotated);
    const inner = await tagObject("inner", "commit", first, valueOf("inner-tag"));
    lines.set("inner-tag", `(tag message), a stored secret, plain, in tag ${short(inner)}`);
    await ref("tags/v3", await tagObject("v3", "tag", inner, "outer"));
    return () => rm(join(github.dir, ".."), { recursive: true, force: true });
  });

  it.each(PLACES)("finds one that is only in this place: %s", async (place) => {
    const { search } = await world(github);
    const { out, err, code } = await search({ store: storeOf({ [place]: valueOf(place) }) });
    expect(out).toBe(`${place}: ${lines.get(place)}\n${ADVICE}${LAST}`);
    expect([err, code]).toEqual(["", 1]);
  });

  it("finds them all at once, with the advice once, and keeps none in a file", async () => {
    const { search, paths, calls } = await world(github);
    const { out, code } = await search({ store: storeOf(Object.fromEntries(PLACES.map((place) => [place, valueOf(place)]))) });
    expect(out.split(ADVICE)).toHaveLength(2);
    expect(out.split(ADVICE)[0]!.trim().split("\n").sort()).toEqual(PLACES.map((place) => `${place}: ${lines.get(place)}`).sort());
    expect(code).toBe(1);
    const kept = [await filesOf(paths.stateDir), out, ...calls.flat()].join("\n");
    for (const place of PLACES) for (const text of spellings(valueOf(place))) expect(kept).not.toContain(text);
  });

  it("reads a commit once, however many refs reach it, and gives the numbers of a clean history", async () => {
    const { search, calls } = await world(github);
    expect(await search()).toEqual({ out: clean(11, 2, 3, 1), err: "", error: undefined, code: 0 });
    const read = calls.filter((args) => args.includes("cat-file") && args.includes("commit")).map((args) => args.at(-1));
    expect(read).toHaveLength(11);
    expect(new Set(read).size).toBe(11);
  });

  it("shows the count on a terminal, at most once a second, and clears it", async () => {
    let ms = 0;
    const w = await world(github, { onGit: () => w?.clock.advance(ms) });
    ms = 1;
    const fast = await w.search({ terminal: true });
    expect(fast.err).toBe("\r1 of 11 commits\r\u001b[K");
    ms = 400;
    const slow = await w.search({ terminal: true });
    expect(slow.err).toBe(`${Array.from({ length: 11 }, (_, i) => `\r${i + 1} of 11 commits`).join("")}\r\u001b[K`);
    expect(slow.out).toBe(clean(11, 2, 3, 1));
  });
});

describe("what a search prints", () => {
  it("gives one line per secret and file, for the first commit", async () => {
    const github = await gitHub();
    const first = await github.commit({ "a.txt": `${V}\n` });
    const gone = await github.commit({ "a.txt": "x\n" }, [first]);
    const again = await github.commit({ "a.txt": `x\n${V}\n`, "b.txt": `${V}\n` }, [gone]);
    await github.ref("heads/main", again);
    const { out } = await (await world(github)).search();
    expect(out).toBe(`one: a.txt, line 1, a stored secret, plain, in commit ${short(first)}\none: b.txt, line 1, a stored secret, plain, in commit ${short(again)}\n${ADVICE}${LAST}`);
  });

  it("escapes a control character in a file's name", async () => {
    const github = await gitHub();
    const id = await github.commit({ "a\u001b[2J.txt": `${V}\n` });
    await github.ref("heads/main", id);
    expect((await (await world(github)).search()).out).toContain(`one: a\\u001b[2J.txt, line 1, a stored secret`);
  });

  it("names a commit that cannot be read once, and still finds a value in another", async () => {
    const github = await gitHub();
    const first = await github.commit({ "a.txt": `${V}\n` });
    const second = await github.commit({ "a.txt": "x\n" }, [first]);
    await github.ref("heads/main", second);
    // All three reads of the commit fail.
    const answer: Answer = (args) => (!args.includes("rev-list") && args.includes(second) ? { code: 128, stderr: `fatal: bad object \u001b[2J\nmore` } : undefined);
    const reason = `git could not read commit ${short(second)}: fatal: bad object \\u001b[2J\n${INCOMPLETE}${LAST}`;
    const w = await world(github, { answer });
    expect(await w.search()).toMatchObject({ code: 1, out: `one: a.txt, line 1, a stored secret, plain, in commit ${short(first)}\n${ADVICE}${reason}` });
    expect(await w.search({ store: storeOf({ two: W }) })).toMatchObject({ code: 1, out: reason });
    const telling = await world(github, { answer: (args) => (answer(args) === undefined ? undefined : { code: 128, stderr: `fatal: ${V}` }) });
    expect((await telling.search({ store: storeOf({ one: V }) })).out).toContain(`git could not read commit ${short(second)}: ${LEFT_OUT}\n`);
  });

  it("prints ten reasons and counts the rest, tags too", async () => {
    const github = await gitHub();
    let id = await github.commit({ "a.txt": "0\n" });
    for (let i = 1; i < 12; i++) id = await github.commit({ "a.txt": `${i}\n` }, [id]);
    await github.ref("heads/main", id);
    const answer: Answer = (args) => (args.includes("diff-tree") || args.includes("cat-file") ? { code: 128, stderr: "fatal: no" } : undefined);
    const reasons = async () => (await (await world(github, { answer })).search()).out.split("\n");
    const twelve = await reasons();
    expect(twelve.filter((line) => line.startsWith("git could not read commit "))).toHaveLength(10);
    expect(twelve.slice(10)).toEqual(["and 2 more", INCOMPLETE.trim(), LAST.trim(), ""]);
    await github.ref("tags/v1", await github.tagObject("v1", "commit", id, "m"));
    expect((await reasons())[10]).toBe("and 3 more");
  });

  it("names a tag on a tree and one on a file, annotated or not", async () => {
    const github = await gitHub();
    const files = { "a.txt": "x\n" };
    await github.ref("heads/main", await github.commit(files));
    const [tree, blob] = [await github.tree(files), await github.blob("x\n")];
    const reason = (name: string) => `the tag ${name} names no commit, so what it names was not read\n`;
    await github.ref("tags/a-tree", tree);
    await github.ref("tags/b-file", blob);
    const inner = await github.tagObject("inner", "tree", tree, "m");
    await github.ref("tags/c-annotated", inner);
    await github.ref("tags/d/chain", await github.tagObject("chain", "tag", inner, "m"));
    const { out, code } = await (await world(github)).search();
    expect(out).toBe(`${["a-tree", "b-file", "c-annotated", "d/chain"].map(reason).join("")}${INCOMPLETE}${LAST}`);
    expect(code).toBe(1);
  });

  it("gives one line for a value in the messages of two tags, for the first by name", async () => {
    const github = await gitHub();
    const id = await github.commit({ "a.txt": "x\n" });
    const [first, second] = [await github.tagObject("a", "commit", id, V), await github.tagObject("b", "commit", id, `also ${V}`)];
    await github.ref("tags/b", second);
    await github.ref("tags/a", first);
    expect((await (await world(github)).search()).out).toBe(`one: (tag message), a stored secret, plain, in tag ${short(first)}\n${ADVICE}${LAST}`);
  });

  it("is not complete when the tags cannot be listed or one cannot be read", async () => {
    const github = await gitHub();
    const id = await github.commit({ "a.txt": "x\n" });
    const tag = await github.tagObject("a", "commit", id, "m");
    await github.ref("tags/a", tag);
    const failing = (word: string): Answer => (args) => (args.includes(word) && (word === "tag" || args.includes("--sort=refname")) ? { code: 128, stderr: "fatal: no" } : undefined);
    expect(await (await world(github, { answer: failing("for-each-ref") })).search()).toMatchObject({ code: 1, out: `git could not read the list of tags: fatal: no\n${INCOMPLETE}${LAST}` });
    expect(await (await world(github, { answer: failing("tag") })).search()).toMatchObject({ code: 1, out: `git could not read tag ${short(tag)}: fatal: no\n${INCOMPLETE}${LAST}` });
  });

  it("prints only two lines when the commits cannot be listed, and reads no tag", async () => {
    const github = await gitHub();
    await github.ref("tags/a", await github.tagObject("a", "commit", await github.commit({ "a.txt": "x\n" }), V));
    const w = await world(github, { answer: (args) => (args.includes("rev-list") ? { code: 124, stderr: "git: timed out after 600000 ms" } : undefined) });
    expect(await w.search()).toEqual({ out: `Klyro could not list the commits of o/r: git: timed out after 600000 ms\n${INCOMPLETE}`, err: "", error: undefined, code: 1 });
    expect(w.calls.filter((args) => args.includes("cat-file"))).toEqual([]);
    const large = await world(github, { answer: (args) => (args.includes("rev-list") ? { code: 1, stderr: "git: printed more than 128 MB" } : undefined) });
    expect((await large.search()).out).toBe(`Klyro could not list the commits of o/r: the list is larger than 128 MB\n${INCOMPLETE}`);
  });
});

describe("a second search and the scan after it", () => {
  it("follows moved and deleted refs, and reads a repository without a commit", async () => {
    const github = await gitHub();
    const w = await world(github);
    expect(await w.search()).toMatchObject({ code: 0, out: clean(0, 0, 0, 0) });
    const base = await github.commit({ "a.txt": "x\n" });
    const [old, other] = [await github.commit({ "a.txt": "y\n" }, [base]), await github.commit({ "a.txt": "z\n" }, [base])];
    for (const name of ["heads/main", "heads/gone", "tags/gone"]) await github.ref(name, base);
    for (const name of ["pull/5/head", "tags/moved"]) await github.ref(name, old);
    expect((await w.search()).out).toBe(clean(2, 2, 2, 1));
    for (const name of ["pull/5/head", "tags/moved"]) await github.ref(name, other);
    await github.ref("pull/6/head", await github.commit({ "b.txt": "z\n" }, [other]));
    for (const name of ["heads/gone", "tags/gone"]) await github.drop(name);
    expect(await w.search()).toMatchObject({ code: 0, out: clean(3, 1, 1, 2) });
  });

  it("leaves a scan its base, and lets no ref of the search or commit be one", async () => {
    const github = await gitHub();
    const base = await github.commit({ "a.txt": "x\n" });
    const head = await github.commit({ "a.txt": `${V}\n` }, [base]);
    await github.ref("heads/main", base);
    await github.ref("pull/5/head", head);
    await github.ref("tags/v1", head);
    const w = await world(github);
    const git: WorktreeGit = async (args) => ({ code: 0, stderr: "", stdout: args[0] === "remote" ? "https://github.com/o/r.git\n" : args[0] === "rev-parse" ? `${head}\n` : args[0] === "symbolic-ref" ? "origin/main\n" : "" });
    const scan = (named?: string) =>
      runScan({ run: w.run, worktree: { top: "/w", git }, ...(named !== undefined ? { base: named } : {}), checked: (owner, repo) => openChecked(w.run, w.paths.stateDir, w.clock, owner, repo), semgrepConfig: "p/default", secretStore: storeOf({ one: V }), clock: new FakeClock(0) });
    const before = await scan();
    expect(before).toMatchObject({ base: "origin/main", mergeBase: base });
    expect(before.tools.find((t) => t.tool === "secret-store")?.findings).toHaveLength(1);
    await w.search();
    for (const named of [undefined, "main", "origin/main"]) expect(await scan(named)).toEqual(before);
    for (const ref of ["klyro-history/pull/5", "klyro-history/tags/v1"]) {
      for (const named of [ref, `refs/${ref}`]) await expect(scan(named)).rejects.toThrow(`--base must name a branch on GitHub, such as origin/main; "${named}" is not one of the branches fetched from GitHub`);
    }
    // Git reads the second as the output of `git describe`, whatever stands before the id.
    for (const named of [head, `main-0-g${head}`, "main~0", "origin/main^{commit}"]) await expect(scan(named), named).rejects.toThrow(`"${named}" is not one of the branches fetched from GitHub`);
  });
});

describe("what a search refuses", () => {
  const nothingMade = async (w: Awaited<ReturnType<typeof world>>) => {
    expect(w.calls).toEqual([]);
    await expect(access(join(w.paths.stateDir, "checked"))).rejects.toThrow();
  };

  it("has nothing to look for with an empty store", async () => {
    const w = await world(undefined);
    expect(await w.search({ store: storeOf({}) })).toEqual({ out: "No secrets are stored, so there is nothing to look for.\n", err: "", error: undefined, code: 1 });
    await nothingMade(w);
  });

  it("refuses a store that cannot be read", async () => {
    const w = await world(undefined);
    const store = storeOf({ one: V });
    store.data.failure = V;
    expect(await w.search({ store })).toMatchObject({ out: "", code: 1, error: "what is behind the secret store failed; nothing was changed" });
    await nothingMade(w);
  });

  it("does not repeat what was typed, a stored value of the form owner/repo too", async () => {
    const w = await world(undefined);
    const typed = "sk-MADE_up/Value123";
    const store = storeOf({ one: typed, two: "abc/def" });
    for (const words of [[], ["o/r", typed], [typed, "o/r"], [`--x=${typed}`], ["--x", "o/r"], ["-x/y"], ["../x"], ["x/.."], ["MADE_up"], [typed], ["abc/def"], ["abc/defg"]]) {
      expect(await w.klyro(words, { store }), words.join(" ")).toEqual({ out: "", err: "", error: USE, code: 1 });
    }
    await nothingMade(w);
  });

  it("is refused in a session of any role before anything is read", async () => {
    const w = await world(undefined);
    const store = storeOf({ one: V });
    for (const role of ["worker", "manager", "triage", ""]) expect((await w.search({ store, env: { KLYRO_ROLE: role } })).error).toBe(SECRET_OWNER_ONLY);
    expect((await w.search({ store, env: { KLYRO_ROLE: "track-author" } })).error).toBeDefined();
    expect((await w.search({ store, env: { KLYRO_SESSION: "x" } })).error).toBe(SECRET_OWNER_ONLY);
    expect(store.data.reads).toBe(0);
    await nothingMade(w);
  });

  it("refuses a repository GitHub does not have and a fetch that fails, without a value or a control character", async () => {
    const missing = await (await world(undefined)).search();
    expect(missing).toMatchObject({ out: "", code: 1, error: expect.stringContaining("could not fetch o/r from GitHub: ") });
    for (const [stderr, shown] of [
      [`remote: \u001b[2Jno\nfatal: gone`, "could not fetch o/r from GitHub: remote: \\u001b[2Jno fatal: gone"],
      [`fatal: \u001b[2J ${V}`, LEFT_OUT],
      // Only once the lines are joined does the text hold the value.
      [`fatal: ${W.replace(" ", "\n")}`, LEFT_OUT],
    ] as const) {
      const w = await world(undefined, { answer: (args) => (args.includes("fetch") ? { code: 128, stderr } : undefined) });
      expect(await w.search({ terminal: true })).toEqual({ out: "", err: "", error: shown, code: 1 });
      expect(await filesOf(w.paths.stateDir)).not.toContain(V);
    }
    const thrown = await world(undefined, {
      answer: (args) => {
        if (args.includes("fetch")) throw new Error(`odd: ${V}`);
        return undefined;
      },
    });
    expect((await thrown.search()).error).toBe(LEFT_OUT);
  });
});
