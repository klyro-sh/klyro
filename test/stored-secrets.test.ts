import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runProcess, type RunResult, tooMuchOutput } from "../src/exec.js";
import { appleCredential, appleValue, googleCredential, googleValue } from "../src/push/credentials.js";
import type { CheckedRepo } from "../src/quality/checked.js";
import { addedFiles } from "../src/quality/stored-secrets.js";
import { runScan, type ScanFinding, type ToolRun } from "../src/quality/scan.js";
import { LEFT_OUT, StoredValues } from "../src/secret-store/forms.js";
import type { WorktreeGit } from "../src/sessions/safe-git.js";
import { safeGitEnv } from "../src/sessions/safe-git.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Made up. Its JSON, URL and form-encoded forms all differ from it, and `???` makes its two base64 alphabets differ at every offset. */
const V = 'made-up "one" \\ & a+b/???1';
const W = "another made-up value";

const b64 = (text: string, alphabet: "base64" | "base64url" = "base64") => Buffer.from(text).toString(alphabet);
const hex = (text: string) => Buffer.from(text).toString("hex");
const percent = (text: string) => [...Buffer.from(text)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
const wrapped = (text: string, width: number) => text.match(new RegExp(`.{1,${width}}`, "g"))!;
/** Every spelling of a value that no output may hold. */
const spellings = (value: string) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), b64(value).replace(/=+$/, ""), hex(value)];

/** Each form a value is planted in, and the name it is found under. */
const PLANTED: ReadonlyArray<readonly [what: string, form: string, text: string]> = [
  ["as it is", "plain", `key = ${V}`],
  ["inside a JSON string", "json", `{"key": ${JSON.stringify(V)}}`],
  ["inside a JSON string with & and / escaped", "json", `{"key": ${JSON.stringify(V).replaceAll("&", "\\u0026").replaceAll("/", "\\/")}}`],
  ["percent-encoded in lower case", "url", `k=${percent(V)}`],
  ["percent-encoded in upper case", "url", `k=${percent(V).toUpperCase()}`],
  ["percent-encoded beside a stray percent sign", "url", `100% %ff ${encodeURIComponent(V)} %`],
  ["form-encoded", "url", new URLSearchParams({ k: V }).toString()],
  ...["", "x", "xy"].flatMap((before) =>
    (["base64", "base64url"] as const).map((alphabet) => [`${alphabet} at offset ${before.length}`, "base64", `k: ${b64(`${before}${V}~~~???`, alphabet)}`] as const),
  ),
  ["base64 without padding", "base64", b64(`${V}1`).replace(/=+$/, "")],
  ["hex in lower case", "hex", hex(V)],
  ["hex in upper case", "hex", hex(V).toUpperCase()],
];

describe("the forms of a stored value", () => {
  const stored = new StoredValues(new Map([["one", V], ["two", W]]));
  it.each(PLANTED)("finds it %s", (_, form, text) => {
    expect([...stored.find(`first\n${text}\nlast`)]).toEqual([["one", { form, line: 1 }]]);
  });

  it("needs a needle of its own for each base64 alphabet", () => {
    for (const before of ["", "x", "xy"]) {
      // Without the characters a neighbouring byte changes.
      const [standard, urlSafe] = (["base64", "base64url"] as const).map((alphabet) => b64(`${before}${V}`, alphabet).slice(4, -4));
      expect(standard).not.toBe(urlSafe);
    }
  });

  it("finds wrapped base64, also indented after a key, with line ends of Windows and text around it", () => {
    const long = `${"made-up/".repeat(20)}?`;
    const values = new StoredValues(new Map([["long", long]]));
    for (const width of [64, 76]) {
      for (const before of ["", "x", "xy"]) {
        const lines = wrapped(b64(`${before}${long}`), width);
        expect(lines.length).toBeGreaterThan(2);
        const place = new Map([["long", { form: "base64", line: 1 }]]);
        expect(values.find(["a: b", ...lines, "c: d"].join("\n"))).toEqual(place);
        expect(values.find(["a: b", `key: ${lines[0]}`, ...lines.slice(1).map((l) => `    ${l}`), "c: d"].join("\n"))).toEqual(place);
        expect(values.find(["a: b", ...lines.slice(0, -1), `${lines.at(-1)}" # end`].join("\r\n"))).toEqual(place);
        // Another line in the middle: not one text.
        expect(values.holds([lines[0], "- -", ...lines.slice(1)].join("\n"))).toBe(false);
      }
    }
  });

  it("names the first line, and there the first form", () => {
    expect(stored.find(`${hex(V)}\n${V}`).get("one")).toEqual({ form: "hex", line: 0 });
    expect(stored.find(`x\n${hex(V)} ${V}`).get("one")).toEqual({ form: "plain", line: 1 });
    // An encoded line end does not move the count.
    expect(stored.find(`"\\u000a %0a"\n${JSON.stringify(V)}`).get("one")).toEqual({ form: "json", line: 1 });
  });

  it("finds nothing in a text that holds only a part, and replaces a whole text that holds a value", () => {
    for (const part of [V.slice(1), V.slice(0, -1)]) for (const text of spellings(part)) expect(stored.clean(text)).toBe(text);
    for (const text of spellings(V)) expect(stored.clean(`before ${text} after`)).toBe(LEFT_OUT);
  });
});

describe("a text cleaned line by line", () => {
  const stored = new StoredValues(new Map([["one", V], ["two", W]]));

  it("leaves out the line that holds a value, in each form, and keeps the others", () => {
    for (const spelling of spellings(V)) expect(stored.cleanLines(`first\n${spelling}\nlast`)).toBe(`first\n${LEFT_OUT}\nlast`);
    expect(stored.cleanLines("first\nlast")).toBe("first\nlast");
  });

  it("leaves out all of a text in which a value spans lines, so that no line holds it", () => {
    const parts = wrapped(b64(V), 10);
    expect(parts.some((part) => stored.holds(part))).toBe(false);
    expect(stored.cleanLines(["first", ...parts, "last"].join("\n"))).toBe(LEFT_OUT);
  });

  it("leaves out the line whose value lies in the text before alone", () => {
    expect(stored.cleanLines("first\nrest\nlast", `first\n${W}\nlast`)).toBe(`first\n${LEFT_OUT}\nlast`);
  });

  it("leaves out all of a text when a value spans lines of the text before alone", () => {
    const parts = wrapped(b64(V), 10);
    expect(stored.cleanLines(["first", ...parts.map(() => "rest")].join("\n"), ["first", ...parts].join("\n"))).toBe(LEFT_OUT);
  });

  it("reads the text before beside the text, not as what comes ahead of it", () => {
    const [start, end] = [W.slice(0, 9), W.slice(9)];
    expect(stored.holds(start + end)).toBe(true);
    expect(stored.cleanLines(end, start)).toBe(end);
  });
});

describe("a private key inside a stored value", () => {
  const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();
  const ec = () => pem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
  const rsa = () => pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
  const body = (key: string) => key.trim().split("\n").slice(1, -1).join("");
  const apple = (key: string) => appleValue(appleCredential(key, { keyId: "ABCDE12345", teamId: "TEAM123456", topic: "sh.klyro.app" }));
  const google = (key: string) =>
    googleValue(googleCredential(JSON.stringify({ type: "service_account", project_id: "made-up-project", client_email: "push@made-up-project.iam.gserviceaccount.com", private_key_id: "abc123", private_key: key })));

  it.each<[string, () => string, (key: string) => string]>([
    ["Apple", ec, apple],
    ["Google", rsa, google],
  ])("finds the %s key of a push value without the rest of the value", (_, make, value) => {
    const key = make();
    const stored = new StoredValues(new Map([["one", value(key)], ["two", W]]));
    const found = (text: string) => [...stored.find(text)];
    const at = (line: number, form = "base64") => [["one", { form, line }]];
    expect(found(`first\n${value(key)}\nlast`)).toEqual(at(1, "plain"));
    // The first line of the body, after the one that opens the file.
    expect(found(`first\n${key}last`)).toEqual(at(2));
    expect(found(`first\n${key.replaceAll("\n", "\r\n")}last`)).toEqual(at(2));
    expect(found(`key:\n${key.replace(/^/gm, "    ")}`)).toEqual(at(2));
    expect(found(`first\nkey = "${body(key)}" # end`)).toEqual(at(1));
    expect(found(`first\n${wrapped(body(key), 76).join("\n")}\nlast`)).toEqual(at(1));
    const account = { project_id: "another", private_key: key };
    expect(found(JSON.stringify(account, null, 2))).toEqual(at(2));
    // The other ways JSON writes the same text, and JSON inside JSON.
    expect(found(JSON.stringify(account).replaceAll("/", "\\/").replaceAll("\\n", "\\u000a"))).toEqual(at(0));
    expect(found(JSON.stringify({ private_key: key.replaceAll("\n", "\r\n") }))).toEqual(at(0));
    expect(found(JSON.stringify(JSON.stringify(account)))).toEqual(at(0));
    expect(stored.clean(key)).toBe(LEFT_OUT);
  });

  it("does not find another key, or a part of the key", () => {
    const [key, other] = [ec(), ec()];
    const stored = new StoredValues(new Map([["one", apple(key)]]));
    for (const text of [other, body(other), JSON.stringify({ private_key: other }), body(key).slice(1), body(key).slice(0, -1)]) expect(stored.holds(text)).toBe(false);
  });

  it("goes by what a value holds: a key with its lines parted by spaces, beside another, or with headers", () => {
    const [key, other] = [ec(), rsa()];
    const lines = key.trim().split("\n");
    const old = [lines[0]!.replace("PRIVATE", "EC PRIVATE"), "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00FF", "", ...lines.slice(1, -1), lines.at(-1)!.replace("PRIVATE", "EC PRIVATE")];
    const values: ReadonlyArray<readonly [string, ...string[]]> = [
      [lines.join(" "), key],
      [JSON.stringify({ a: key, b: other }), key, other],
      [old.join("\\n"), key],
    ];
    for (const [value, ...keys] of values) for (const one of keys) expect(new StoredValues(new Map([["any", value]])).find(body(one)).get("any")).toEqual({ form: "base64", line: 0 });
  });

  it("looks for a value without a private key as before", () => {
    const publicKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const [first, last] = [ec().split("\n")[0]!, ec().trim().split("\n").at(-1)!];
    // A public key, and the two lines around nothing or a placeholder.
    for (const [value, part] of [[JSON.stringify(publicKey), body(publicKey)], [`${first}${last}`, "any text"], [`${first} abc ${last}`, "abc"]] as const) {
      const stored = new StoredValues(new Map([["one", value]]));
      expect(stored.holds(part)).toBe(false);
      expect(stored.holds(`a: ${value}`)).toBe(true);
    }
    // An escaped line end inside another value's base64 still hides it.
    const [start, end] = [b64(V).slice(0, 12), b64(V).slice(12)];
    expect(new StoredValues(new Map([["one", V]])).holds(`${start}\\n${end}`)).toBe(false);
  });
});

describe("the added lines of a diff", () => {
  it("counts a hunk's lines, whatever they start with", () => {
    const diff = ["--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "--- y", "-@@ -1 +1 @@", "+++ b/z", "+@@ -1 +9 @@", "\\ No newline at end of file", "@@ -9,0 +10 @@", "+last", "--- a/gone", "+++ /dev/null", "@@ -1 +0,0 @@", "-x"].join("\n");
    expect(addedFiles(diff)).toEqual([{ header: "+++ b/x", path: "x", runs: [{ start: 1, lines: ["++ b/z", "@@ -1 +9 @@"] }, { start: 10, lines: ["last"] }] }]);
  });
});

describe("the scan for stored secrets on real commits", () => {
  let dir: string;
  let base: string;
  const git = async (args: readonly string[], input?: string): Promise<string> => {
    const env = { ...safeGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const result = await runProcess("git", ["-C", dir, ...args], { env, ...(input !== undefined ? { input } : {}) });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };

  type Files = Readonly<Record<string, string>>;
  /** A commit of exactly these files, written without a checkout: a path or a merge git would not make by itself is possible too. */
  async function commit(files: Files, parents: readonly string[], { message = "m", author }: { message?: string; author?: string } = {}): Promise<string> {
    const entries = await Promise.all(Object.entries(files).map(async ([path, text]) => `100644 ${await git(["hash-object", "-w", "--stdin"], text)}\t${path}\0`));
    await git(["read-tree", "--empty"]);
    await git(["update-index", "-z", "--index-info"], entries.join(""));
    const tree = await git(["write-tree"]);
    if (author === undefined) return git(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
    const object = `tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join("")}author ${author} <t@example.com> 1 +0000\ncommitter t <t@example.com> 1 +0000\n\n${message}\n`;
    return git(["hash-object", "-t", "commit", "-w", "--stdin"], object);
  }

  const OLD: Files = { "a.txt": "one\n-- x\nthree\n", "old.txt": `an unchanged ${W}\nsecond\n` };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "klyro-stored-"));
    await git(["init", "-q"]);
    base = await commit(OLD, []);
    await git(["update-ref", "refs/remotes/origin/main", base]);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const storeOf = (values: Files = { one: V, two: W }) => {
    const data = new FakeSecretData();
    for (const [name, value] of Object.entries(values)) data.values.set(name, value);
    return new FakeSecretStore(data);
  };

  type Answer = (program: string, args: readonly string[]) => Partial<RunResult> | undefined;
  /** The whole record of a scan of `head`; `scanners` answers for the installed ones, `gitAnswer` in git's place. */
  async function record(head: string, { store = storeOf(), scanners = () => undefined, gitAnswer = () => undefined }: { store?: FakeSecretStore; scanners?: Answer; gitAnswer?: Answer } = {}) {
    const own = (answer: Partial<RunResult>): RunResult => ({ code: 0, stdout: "", stderr: "", ...answer });
    const copyGit: WorktreeGit = async (args, timeoutMs, maxOutputBytes) => {
      const answer = gitAnswer("git", args);
      if (answer !== undefined) return own(answer);
      return runProcess("git", ["-C", dir, ...args], { env: safeGitEnv(), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}) });
    };
    const checked = (): CheckedRepo => ({ git: copyGit, fetch: async () => undefined, fetchHistory: async () => ({ branches: 0, tags: 0, pulls: 0 }), historyEnv: {}, withFiles: async (_, use) => use(join(await tempDir(), "files")) });
    return runScan({
      run: async (program, args) => own(scanners(program, args) ?? { code: 127 }),
      change: { owner: "o", repo: "r", head, baseRef: "main" },
      checked,
      semgrepConfig: "p/default",
      secretStore: store,
      clock: new FakeClock(0),
    });
  }
  const storedRun = async (head: string, options: Parameters<typeof record>[1] = {}): Promise<ToolRun> => (await record(head, options)).tools.find((t) => t.tool === "secret-store")!;
  const finding = (name: string, form: string, commitId: string, file: string, line?: number): ScanFinding => ({
    tool: "secret-store",
    rule: `stored-value:${name}`,
    severity: "critical",
    file,
    ...(line !== undefined ? { line } : {}),
    message: `a stored secret, ${form}, in commit ${commitId.slice(0, 12)}`,
  });
  const found = async (head: string) => {
    const run = await storedRun(head);
    expect(run.status).toBe("ran");
    return run.findings;
  };

  it("finds each form in a commit", async () => {
    const files = Object.fromEntries(PLANTED.map(([, , text], i) => [`f${String(i).padStart(2, "0")}.txt`, `x\n${text}\n`]));
    const head = await commit({ ...OLD, ...files }, [base]);
    expect(await found(head)).toEqual(PLANTED.map(([, form], i) => finding("one", form, head, `f${String(i).padStart(2, "0")}.txt`, 2)));
  });

  it("finds a value that the next commit takes out, with the first commit's id", async () => {
    const first = await commit({ ...OLD, "k.ts": `x\n${V}\n` }, [base]);
    const head = await commit({ ...OLD, "k.ts": "x\nenv()\n" }, [first]);
    expect(await found(head)).toEqual([finding("one", "plain", first, "k.ts", 2)]);
  });

  it("finds nothing in a removed line or an unchanged file", async () => {
    const without = await commit({ "a.txt": OLD["a.txt"]! }, [base]);
    const other = await commit({ ...OLD, "a.txt": "changed\n" }, [base]);
    const line = await commit({ ...OLD, "old.txt": "second\n" }, [base]);
    for (const head of [without, other, line]) expect(await found(head)).toEqual([]);
  });

  it("finds what only a merge's own resolution adds, and nothing that came from a parent", async () => {
    const main = await commit({ ...OLD, "main.txt": `from main ${W}\n` }, [base]);
    await git(["update-ref", "refs/remotes/origin/main", main]);
    try {
      const ours = await commit({ ...OLD, "a.txt": "ours\n" }, [base]);
      const both = { ...OLD, "main.txt": `from main ${W}\n`, "a.txt": "ours\n" };
      expect(await found(await commit(both, [ours, main]))).toEqual([]);

      for (const extra of [{}, { ":(exclude)*": "x\n" }] as Files[]) {
        const resolved = await commit({ ...both, ...extra, "a.txt": `ours\n${V}\n` }, [ours, main]);
        expect(await found(resolved)).toEqual([finding("one", "plain", resolved, "a.txt", 2)]);
        const added = await commit({ ...both, ...extra, "new.txt": `x\n${V}\n` }, [ours, main]);
        expect(await found(added)).toEqual([finding("one", "plain", added, "new.txt", 2)]);
        const binary = await commit({ ...both, ...extra, "new.bin": `\0\n${V}\n` }, [ours, main]);
        expect(await found(binary)).toEqual([finding("one", "plain", binary, "new.bin", 2)]);
        const named = await commit({ ...both, ...extra, [`${W}.txt`]: "" }, [ours, main]);
        expect(await found(named)).toEqual([finding("two", "plain", named, "(file name)")]);
      }
    } finally {
      await git(["update-ref", "refs/remotes/origin/main", base]);
    }
  });

  it("finds a value in a merge's file whose name is not UTF-8", async () => {
    const [ours, theirs] = [await commit({ ...OLD, o: "o\n" }, [base]), await commit({ ...OLD, t: "t\n" }, [base])];
    const blob = await git(["hash-object", "-w", "--stdin"], `x\n${V}\n`);
    // git unquotes the octal byte itself: no file system and no argument has to carry it.
    const tree = await git(["mktree"], `100644 blob ${blob}\t"bad\\377.txt"\n`);
    const head = await git(["commit-tree", tree, "-p", ours, "-p", theirs, "-m", "m"]);
    expect(await found(head)).toEqual([finding("one", "plain", head, "bad\ufffd.txt", 2)]);
  });

  it("finds a value in a commit without a parent", async () => {
    const orphan = await commit({ "o.txt": `${V}\n` }, []);
    const head = await commit(OLD, [base, orphan]);
    expect(await found(head)).toEqual([finding("one", "plain", orphan, "o.txt", 1)]);
  });

  it("finds a value in a message, an author's name, and the name of a new, a renamed and an empty file", async () => {
    const message = await commit(OLD, [base], { message: `m\n\n${b64(V)}` });
    expect(await found(message)).toEqual([finding("one", "base64", message, "(commit message)")]);
    const author = await commit(OLD, [base], { author: W });
    expect(await found(author)).toEqual([finding("two", "plain", author, "(commit message)")]);
    const moved = await commit({ "a.txt": OLD["a.txt"]!, [`dir/${W}`]: "second\n" }, [base]);
    const renamed = await commit({ "a.txt": OLD["a.txt"]!, "old.txt": OLD["old.txt"]!, [W]: OLD["a.txt"]! }, [base]);
    const empty = await commit({ ...OLD, [W]: "" }, [base]);
    for (const head of [moved, renamed, empty]) expect(await found(head)).toEqual([finding("two", "plain", head, "(file name)")]);
  });

  it("reads an added line that starts with ++ after a removed line that starts with --", async () => {
    const head = await commit({ ...OLD, "a.txt": `one\n++ ${V}\nthree\n` }, [base]);
    expect(await found(head)).toEqual([finding("one", "plain", head, "a.txt", 2)]);
  });

  it("gives one finding per secret and file", async () => {
    const head = await commit({ ...OLD, "k.txt": `x\n${`${V}\n`.repeat(300)}${W}\n` }, [base]);
    expect(await found(head)).toEqual([finding("one", "plain", head, "k.txt", 2), finding("two", "plain", head, "k.txt", 302)]);
  });

  it("finds nothing in the same head once the value is replaced", async () => {
    const head = await commit({ ...OLD, "k.txt": `${V}\n` }, [base]);
    const store = storeOf();
    expect((await storedRun(head, { store })).findings).toHaveLength(1);
    await store.write("one", "a new made-up value");
    expect(await storedRun(head, { store })).toEqual({ tool: "secret-store", status: "ran", detail: "0 findings", findings: [] });
  });

  it("is skipped with an empty store, and reads no value", async () => {
    const store = storeOf({});
    expect(await storedRun(base, { store })).toEqual({ tool: "secret-store", status: "skipped", detail: "the secret store is empty", findings: [] });
    expect(store.data.reads).toBe(0);
  });

  it("is an error with a store that cannot be listed or read, without another error's own text", async () => {
    const [locked, unlisted] = [storeOf(), storeOf()];
    locked.data.failure = V;
    unlisted.data.listFailure = V;
    const odd = storeOf();
    odd.readAll = () => Promise.reject(new Error(`odd: ${V}`));
    const run = (detail: string) => ({ tool: "secret-store", status: "error", detail, findings: [], cause: "store" });
    expect(await storedRun(base, { store: locked })).toEqual(run("what is behind the secret store failed; nothing was changed"));
    expect(await storedRun(base, { store: unlisted })).toEqual(run("the secret store could not be listed"));
    expect(await storedRun(base, { store: odd })).toEqual(run("the secret store could not be read"));
  });

  it("is an error with a commit git cannot read or one over the limit, and keeps what the others hold", async () => {
    const first = await commit({ ...OLD, "k.txt": `${V}\n` }, [base]);
    const second = await commit({ ...OLD, "k.txt": "x\n" }, [first]);
    const failing = (stderr: string): Answer => (_, args) => (args.includes("diff-tree") && args.includes("-p") && args.includes(second) && !args.includes("--name-only") ? { code: 1, stdout: "cut", stderr } : undefined);
    const findings = [finding("one", "plain", first, "k.txt", 1)];
    expect(await storedRun(second, { gitAnswer: failing("fatal: bad object") })).toEqual({
      tool: "secret-store", status: "error", cause: "commit", findings, detail: `git could not read commit ${second.slice(0, 12)}: fatal: bad object`,
    });
    expect((await storedRun(second, { gitAnswer: failing(`fatal: ${V}`) })).detail).toBe(`git could not read commit ${second.slice(0, 12)}: ${LEFT_OUT}`);
    expect(await storedRun(second, { gitAnswer: failing(tooMuchOutput("git", 128 * 1024 * 1024)) })).toMatchObject({
      status: "error", cause: "commit-size", findings, detail: expect.stringContaining(`commit ${second.slice(0, 12)} is larger than 128 MB`),
    });
  });

  it("does not blame the store for an unexpected error while commits are read", async () => {
    const gitAnswer: Answer = (_, args) => {
      if (args.includes("rev-list")) throw new Error(`odd: ${V}`);
      return undefined;
    };
    expect(await storedRun(base, { gitAnswer })).toEqual({ tool: "secret-store", status: "error", detail: "a commit could not be read", findings: [], cause: "commit" });
  });

  it("lets no other tool's text show a value, in any form", async () => {
    const allow = ["gitleaks", "allow"].join(":");
    for (const text of spellings(V).filter((s) => !s.includes("/"))) {
      const path = `${text}.ts`;
      const head = await commit({ ...OLD, [path]: `x // ${allow}\n`, "package-lock.json": "{}\n" }, [base]);
      const scanners = (semgrep: unknown): Answer => (program, args) => {
        if (args.length === 1) return {};
        // The value stands across the 300th character, where the text is cut.
        if (program === "gitleaks") return { code: 2, stderr: `${"x".repeat(290)}${text}` };
        if (program === "osv-scanner") return { code: 1, stdout: JSON.stringify({ results: [{ source: { path: "/files/package-lock.json" }, packages: [{ package: { name: text }, vulnerabilities: [{ id: "GHSA-1" }] }] }] }) };
        return { stdout: typeof semgrep === "string" ? semgrep : JSON.stringify(semgrep) };
      };
      const outputs = [
        { results: [], errors: [{ level: "error", type: "Syntax error", path, message: `${"x".repeat(290)}${text}` }] },
        { results: [{ check_id: "r", path, start: { line: 1 }, extra: { message: `found ${text}\nmore`, severity: "ERROR" } }] },
        `{"results": ${text}`,
      ];
      const [failed, quoted, broken] = await Promise.all(outputs.map((semgrep) => record(head, { scanners: scanners(semgrep) })));
      const of = (r: typeof failed, tool: string) => r!.tools.find((t) => t.tool === tool)!;
      expect(of(failed, "klyro").findings).toEqual([expect.objectContaining({ rule: "inline-suppression", file: "(file name)", line: 1 })]);
      expect(of(failed, "gitleaks").detail).toBe(`exit 2: ${LEFT_OUT}`);
      expect(of(failed, "osv-scanner").findings[0]?.message).toBe(LEFT_OUT);
      expect(of(failed, "semgrep")).toMatchObject({ status: "error", detail: LEFT_OUT });
      expect(of(quoted, "semgrep").findings).toEqual([{ tool: "semgrep", rule: "r", severity: "high", file: "(file name)", line: 1, message: LEFT_OUT }]);
      expect(of(broken, "semgrep").detail).toBe(`its output did not parse: ${LEFT_OUT}`);
      expect(of(failed, "secret-store").findings).toEqual([expect.objectContaining({ file: "(file name)" })]);
      // Not a cut part either.
      for (const r of [failed, quoted, broken]) expect(JSON.stringify(r)).not.toContain(text.slice(0, 9));
    }
  });

  it("throws no error that shows a value", async () => {
    // The second value stands across the 300th character: git's text is not cut before it is checked.
    for (const stderr of [`fatal: ${V}`, `${"x".repeat(290)}${V}`]) {
      const gitAnswer: Answer = (_, args) => (args.includes("-U0") && args.includes("diff") ? { code: 1, stderr } : undefined);
      const error = await record(base, { gitAnswer }).then(() => undefined, (e: Error) => e);
      expect(error?.message).toBe(`the scan failed, and nothing was recorded; its error is ${LEFT_OUT}`);
      expect(`${error?.stack} ${String(error?.cause)}`).not.toContain(V.slice(0, 9));
    }
  });
});
