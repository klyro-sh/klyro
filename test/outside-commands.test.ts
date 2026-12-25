import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { type Runner, runProcess } from "../src/exec.js";
import { appendBudget, BUDGET_DIR } from "../src/github/budget.js";
import {
  createOutsideCommands, KeptOutput, type OutsideCommands, type OutsideCommandsDeps, programStarter, type StartOptions, type StartProgram, TOO_LONG_REASON, TOO_MANY_REASON,
} from "../src/outside-commands.js";
import { credentialFilesFile } from "../src/paths.js";
import { CHECK_FAILED_REASON, runGuardHook } from "../src/plugin/guard-hook.js";
import { NOT_LISTED_REASON, readListedCommand } from "../src/plugin/listed-commands.js";
import { guardBash, LENGTH_REASON, PLAIN_CALL_REASON, PULL_BRANCH_REASON } from "../src/plugin/hooks.js";
import { JOURNAL_NAME } from "../src/quality/journal.js";
import type { SessionRecord } from "../src/sessions/registry.js";
import { configEnv, SAFE_GIT_CONFIG } from "../src/sessions/safe-git.js";
import { EXCLUDED_COMMANDS, settingsFile, WORKER_DENY } from "../src/sessions/sandbox.js";
import { fakeRunner, tempPaths } from "./helpers.js";

/** `klyro outside-commands` (klyro-sh/klyro#629): a worker's listed commands, run outside its sandbox for one session. */

const NOW = Date.UTC(2026, 11, 24, 10, 30, 0);
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** The system's folders, for `git` and what the scripts below run. */
const SYSTEM = "/usr/bin:/bin";

/** Stands in for the GitHub CLI: what it does is its third argument. */
const SCRIPT = `#!/bin/sh
ready() { echo "$$ $child" > pids.new; mv pids.new pids; }
case "$3" in
  exit3) echo out; echo err >&2; exit 3 ;;
  tree) sleep 300 & child=$!; ready; wait ;;
  stubborn) trap '' TERM; sleep 300 & child=$!; ready; while :; do wait; done ;;
  leave) sleep 300 & child=$!; ready; echo done; exit 4 ;;
  input) cat; echo end ;;
  config) git status --porcelain; git update-ref refs/klyro-test HEAD; echo end ;;
  reads) git status --porcelain 2>/dev/null; echo "status $?"; { git symbolic-ref --short HEAD && git rev-parse --abbrev-ref HEAD && git config --get core.bare && git remote && git log -1 --format='log %s'; } 2>/dev/null ;;
  swap) echo "gitdir: $4" > .git; { git config --get klyro.test || echo unset; git rev-parse --git-dir; } 2>/dev/null ;;
  big) yes a | head -c 104857600; exit 5 ;;
  *) echo "$PWD" ;;
esac
`;

let root: string;
/** One home folder for every test, since git repositories are slow to make; a test puts back what it changes. */
let home: string;
let stateDir: string;
let configDir: string;
let bin: string;
let gh: string;
let clone: string;
let records: Record<"w1" | "w2" | "m1", SessionRecord>;
let env: Record<string, string | undefined>;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "klyro-outside-")));
  home = join(root, "home");
  stateDir = join(home, ".local", "state", "klyro");
  configDir = join(home, ".config", "klyro");
  bin = join(home, "opt", "bin");
  clone = join(stateDir, "repos", "o", "r");
  gh = await plant(bin, "gh", SCRIPT);
  await mkdir(configDir, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV });
    expect(result.code, result.stderr).toBe(0);
  };
  await mkdir(dirname(clone), { recursive: true });
  await git("init", "-q", "-b", "main", clone);
  await git("-C", clone, "commit", "-q", "--allow-empty", "-m", "a");
  const worker = (n: number): SessionRecord => {
    const path = join(stateDir, "worktrees", "o", "r", String(n));
    return { name: `w${n}`, role: "worker", ref: `o/r#${n}`, cwd: path, worktree: { repoDir: clone, path, branch: `klyro/${n}` }, track: "o/r#9", startedAt: "2026-12-10T12:00:00.000Z" };
  };
  records = { w1: worker(1), w2: worker(2), m1: { name: "m1", role: "manager", ref: "o/r#9", cwd: join(stateDir, "managers", "9"), startedAt: "2026-12-10T12:00:00.000Z" } };
  for (const { name, cwd, worktree } of Object.values(records)) {
    if (worktree !== undefined) await git("-C", clone, "worktree", "add", "-q", "-b", worktree.branch, cwd);
    else await mkdir(cwd, { recursive: true });
    await mkdir(dirname(settingsFile(stateDir, name)), { recursive: true });
    await writeFile(settingsFile(stateDir, name), "{}");
  }
  await writeFile(join(records.w1.cwd, "body.md"), "text");
  await writeFile(join(stateDir, "sessions.json"), JSON.stringify({ version: 1, sessions: Object.values(records) }));
});

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  env = { PATH: [bin, SYSTEM].join(delimiter), HOME: home, KLYRO_SESSION: "w1" };
  await rm(join(stateDir, BUDGET_DIR), { recursive: true, force: true });
  await rm(join(records.w1.cwd, "pids"), { force: true });
});

const open: OutsideCommands[] = [];
afterEach(async () => {
  for (const commands of open.splice(0)) {
    await commands.end();
    await commands.server.close();
  }
});

async function plant(dir: string, name: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), text);
  await chmod(join(dir, name), 0o755);
  return join(dir, name);
}

interface Started extends Omit<StartOptions, "output"> {
  readonly file: string;
  readonly args: readonly string[];
}

/** A server with its client, a scripted start unless `over` has one, and what it started. */
async function serve(over: Partial<OutsideCommandsDeps> = {}, script: { code?: number; out?: readonly string[] } = {}) {
  const started: Started[] = [];
  const git: string[][] = [];
  const run: Runner = (program, args, options) => {
    git.push([program, ...args]);
    return runProcess(program, args, options);
  };
  const start: StartProgram = (file, args, { cwd, env: given, output }) => {
    started.push({ file, args, cwd, env: given });
    for (const chunk of script.out ?? []) output(Buffer.from(chunk));
    return { done: Promise.resolve(script.code ?? 0), gone: Promise.resolve(), end: () => undefined };
  };
  const commands = await createOutsideCommands({
    run, start, env, home, stateDir, configDir,
    config: async () => parseConfig({}),
    cwd: () => records.w1.cwd,
    sessions: { get: async (name) => Object.values(records).find((r) => r.name === name) },
    bin: "/klyro/dist/bin.js",
    node: "/node",
    now: () => NOW,
    tempRoots: [join(home, "tmp")],
    ...over,
  });
  open.push(commands);
  const client = new Client({ name: "test", version: "0" });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([commands.server.connect(theirs), client.connect(ours)]);
  return { commands, client, started, git, call: (command: string, signal?: AbortSignal) => callRun(client, command, signal) };
}

async function callRun(client: Client, command: string, signal?: AbortSignal) {
  const result = await client.callTool({ name: "run", arguments: { command } }, undefined, { timeout: 60_000_000, ...(signal !== undefined ? { signal } : {}) });
  const [first] = result.content as { text: string }[];
  return { text: first?.text ?? "", isError: result.isError === true };
}

/** The guard hook's own reason for the same call. */
async function hookReason(command: string): Promise<string> {
  const { cwd } = records.w1;
  const output = await runGuardHook("guard-bash", { HOME: home, KLYRO_SESSION: "w1", KLYRO_ROLE: "worker", KLYRO_ROOT: cwd }, JSON.stringify({ tool_input: { command }, cwd }), stateDir, configDir, { now: () => NOW });
  return (JSON.parse(output) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason;
}

/** The calls counted in the GitHub budget record. */
async function counted(): Promise<unknown[]> {
  const files = await readdir(join(stateDir, BUDGET_DIR)).catch(() => []);
  const texts = await Promise.all(files.filter((f) => !f.startsWith("guard")).map((f) => readFile(join(stateDir, BUDGET_DIR, f), "utf8")));
  return texts.join("").split("\n").filter((l) => l.includes('"src":"hook"')).map((l) => JSON.parse(l) as unknown);
}

const lowBudget = (at = NOW) => appendBudget(stateDir, { src: "client", cmd: "klyro", resource: "graphql", used: 4999, remaining: 1, limit: 5000, reset: Math.floor(at / 1000) + 1800 }, at);

describe("the run tool", () => {
  it("is the only tool, and says which commands it takes", async () => {
    const { client } = await serve();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["run"]);
    for (const pattern of EXCLUDED_COMMANDS) expect(tools[0]?.description).toContain(`\`${pattern}\``);
    expect(tools[0]?.description).toContain("Run everything else in the shell.");
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {})).toEqual(["command"]);
  });

  it.each<[string, readonly string[]]>([
    ["gh pr view 12 --json title", ["pr", "view", "12", "--json", "title"]],
    ["klyro change open --title 'It'\\''s done' --body-file body.md", ["change", "open", "--title", "It's done", "--body-file", "body.md"]],
    ["klyro change view klyro-sh/klyro#12", ["change", "view", "klyro-sh/klyro#12"]],
    ["klyro track list 2>&1", ["track", "list"]],
    ["gh  pr view 12", ["pr", "view", "12"]],
    [`gh pr view 12 --json title --jq '.title | "\\(.) $HOME ~ * ; x"'`, ["pr", "view", "12", "--json", "title", "--jq", '.title | "\\(.) $HOME ~ * ; x"']],
    ["klyro worker ask 'one\ntwo'", ["worker", "ask", "one\ntwo"]],
    ["klyro worker push", ["worker", "push"]],
  ])("starts exactly %s", async (command, args) => {
    const { call, started } = await serve({}, { out: ["a\n", "b"] });
    expect(await call(command)).toEqual({ text: "a\nb\nexit code 0", isError: false });
    const klyro = command.startsWith("klyro");
    expect(started).toEqual([
      {
        file: klyro ? "/node" : gh,
        args: klyro ? ["/klyro/dist/bin.js", ...args] : args,
        cwd: records.w1.cwd,
        env: {
          PATH: env.PATH, HOME: home, GH_PROMPT_DISABLED: "1", KLYRO_SESSION: "w1", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#1", KLYRO_ROOT: records.w1.cwd, KLYRO_TRACK: "o/r#9",
          KLYRO_NODE: "/node", KLYRO_STATE_DIR: stateDir, KLYRO_CONFIG_DIR: configDir,
          ...(klyro ? {} : { ...configEnv(SAFE_GIT_CONFIG), GIT_DIR: join(clone, ".git", "worktrees", "1"), GIT_WORK_TREE: records.w1.cwd, GIT_INDEX_FILE: "/dev/null" }),
        },
      },
    ]);
  });

  it("gives back both streams and marks another exit code as an error", async () => {
    const { call } = await serve({ start: programStarter() });
    const { text, isError } = await call("gh pr view exit3");
    expect(text.split("\n").sort()).toEqual(["err", "exit code 3", "out"]);
    expect(text.endsWith("\nexit code 3")).toBe(true);
    expect(isError).toBe(true);
  });

  it("gives the program an empty standard input", async () => {
    const { call } = await serve({ start: programStarter() });
    expect(await call("gh pr view input")).toEqual({ text: "end\nexit code 0", isError: false });
  });

  it("says when the program did not start", async () => {
    const { call } = await serve({ start: programStarter(), node: join(root, "gone") });
    expect(await call("klyro track list")).toEqual({ text: "Klyro: the program could not be started.", isError: true });
  });
});

describe("a call that is refused", () => {
  const SECRET = "MARKER";
  it.each([
    "ls", "", "gh auth token", "gh pr merge 1", "gh prview", "gh pr viewer", "klyro decision list", "klyro outside-commands",
    "gh pr view 12; ls", "gh pr view 12 && ls", "gh pr view 12 | cat", "gh pr view 12 > x", "gh pr view $(id)",
    "gh pr view $HOME", "gh pr view ~", "gh pr view *", 'gh pr view "12"', "gh pr view 12\nls", "gh pr view 12\n",
    "gh pr view `id`", "gh pr view '`id`'", "gh pr view 1\0", "gh pr view '1\0'", "gh pr view '12",
    "gh api graphql --hostname evil.example", "gh pr view 1 '--hostname=evil.example'", "gh api repos/o/r --host'name'=evil.example", "gh pr comment 1 --body x --attach a.png",
    "GH_HOST=x gh pr view 12", "env gh pr view 12", "/usr/bin/gh pr view 12", "gh pr comment 1 --body-file ../x", "gh pr create --title x --body-file body.md",
  ])("starts nothing for %j, and does not repeat it", async (command) => {
    const { call, started, git } = await serve();
    const { text, isError } = await call(command);
    expect(isError).toBe(true);
    expect(text).toMatch(/^Klyro: /);
    const marked = await call(`${command} ${SECRET}`);
    expect(marked.isError).toBe(true);
    expect(marked.text).not.toContain(SECRET);
    expect({ started, git, counted: await counted() }).toEqual({ started: [], git: [], counted: [] });
  });

  it("names the reason: the shell for what is not listed, the guard's and the server's own limits", async () => {
    const { call, started } = await serve();
    const former = ["gh pr list", "gh pr create --head klyro/12 --title x --body-file body.md", "gh issue view 12", "gh pr checks 12", "gh api repos/o/r/pulls"];
    for (const command of ["ls", "", "/usr/bin/gh pr view 12", "gh pr viewer", ...former]) expect((await call(command)).text, command).toBe(`Klyro: ${NOT_LISTED_REASON}`);
    expect(NOT_LISTED_REASON).toContain("in the shell");
    expect((await call("gh pr view $HOME")).text).toBe(`Klyro: ${PLAIN_CALL_REASON}`);
    expect((await call("gh pr create --title x --body-file body.md")).text).toBe(`Klyro: ${PULL_BRANCH_REASON}`);
    const long = (length: number) => "gh pr view ".padEnd(length, "1");
    expect((await call(long(8_001))).text).toBe(`Klyro: ${LENGTH_REASON}`);
    expect((await call(long(20_001))).text).toBe(`Klyro: ${TOO_LONG_REASON}`);
    expect(started).toEqual([]);
  });

  it("is the same while klyro prove holds the worktree or the GitHub budget is low as in the guard hook", async () => {
    const { call, started } = await serve();
    lowBudget();
    const read = await hookReason("gh pr view 1");
    expect(read).toContain("budget");
    expect((await call("gh pr view 1")).text).toBe(read);
    expect(await counted()).toEqual([]);
    const journal = join(clone, ".git", "worktrees", "1", JOURNAL_NAME);
    await writeFile(journal, JSON.stringify({ version: 1, pid: process.pid, pgid: null, head: "0".repeat(40), paths: ["a"] }));
    try {
      const commit = await hookReason("git commit -m x");
      expect(commit).toContain("klyro prove is running");
      expect((await call("git commit -m x")).text).toBe(commit);
    } finally {
      await rm(journal);
    }
    expect(started).toEqual([]);
  });
});

describe("the list and the cut", () => {
  it("takes an example of every listed command, and refuses one of every denied one", () => {
    const example = (pattern: string) => pattern.replace(/ \*$/, " x 'a b'").replaceAll("*", "x");
    for (const pattern of EXCLUDED_COMMANDS) {
      const words = pattern.replace(/ \*$/, "").replaceAll("*", "x").split(" ");
      expect(readListedCommand(example(pattern)), pattern).toEqual(pattern.endsWith(" *") ? [...words, "x", "a b"] : words);
      expect(readListedCommand(pattern.replace(/ \*$/, "").replaceAll("*", "x")), pattern).toEqual(words);
    }
    for (const pattern of WORKER_DENY) for (const text of [example(pattern), pattern.replaceAll("*", "\n"), pattern.replace(/ \*$/, "")]) expect(() => readListedCommand(text), text).toThrow(NOT_LISTED_REASON);
    // A denied pattern wins over a listed one.
    expect(() => readListedCommand("gh api repos/o/r --hostname evil.example")).toThrow(NOT_LISTED_REASON);
    expect(() => readListedCommand("gh pr  view 1 \t --hostname=x")).toThrow(NOT_LISTED_REASON);
    // The guard refuses these before; the list does not lean on it.
    for (const option of ["--host'name' x", "--host'name'=x", "-'-hostname=x'", "'--host'name x", "''--hostname x"]) for (const call of ["gh api repos/o/r", "gh pr view 1"]) expect(() => readListedCommand(`${call} ${option}`), option).toThrow(NOT_LISTED_REASON);
  });

  it("cuts a call as sh does", async () => {
    const calls = [
      "''", "'' ''", "a'b c'd", "'a'\\''b'", "\\'a\\'", "a\t b", "'\ta  b\n'", "o/r#12", "-f a=b --x=1,2 %d @f a:b +1", `'"$HOME" ~ * ; & | > \\ \\n #'`, "x''y ''", "'a''b' \\''c'", "é".replace("é", "'é'"), "1 2>&1",
    ].map((rest) => `gh pr view ${rest}`);
    for (const command of calls) {
      expect(guardBash(command, "worker"), command).toBeUndefined();
      const printed = await runProcess("/bin/sh", ["-c", command.replace(/^gh/, `f() { for a in "$@"; do printf '%s\\0' "$a"; done; }; f`)]);
      expect(printed.stdout.split("\0").slice(0, -1), command).toEqual(readListedCommand(command).slice(1));
    }
  });

  it("refuses to cut what is not plain, also without the guard before it", () => {
    for (const rest of ["$HOME", "~", "*", '"a"', "a\nb", "`id`", "'a", "\\a", "a;b", "a&", "(a)", "{a,b}", "#a", "a #1", "1>x", "2>&1 2>&1", "é", "'\0'", "!a", "[a]", "?"]) expect(() => readListedCommand(`gh pr view ${rest}`), rest).toThrow();
  });
});

describe("the session", () => {
  it("is refused when its environment names none, another role or other folders", async () => {
    for (const [change, text] of [
      [{ KLYRO_SESSION: undefined }, "KLYRO_SESSION is not set"],
      [{ KLYRO_SESSION: "nobody" }, "not a session Klyro started"],
      [{ KLYRO_SESSION: "m1" }, "only a worker's session"],
      [{ HOME: "/elsewhere" }, "HOME must be"],
      [{ KLYRO_STATE_DIR: "/elsewhere" }, "KLYRO_STATE_DIR must be"],
    ] as const) {
      const cwd = change === undefined || !("KLYRO_SESSION" in change) || change.KLYRO_SESSION !== "m1" ? records.w1.cwd : records.m1.cwd;
      const { call, started, git } = await serve({ env: { ...env, ...change }, cwd: () => cwd });
      const answer = await call("gh pr view 1");
      expect(answer, text).toEqual({ text: expect.stringContaining(text), isError: true });
      expect(answer.text).toContain("klyro outside-commands");
      expect({ started, git }).toEqual({ started: [], git: [] });
    }
  });

  it("is refused once it was stopped", async () => {
    let running = true;
    const { call, started } = await serve({ sessions: { get: async () => (running ? records.w1 : undefined) } });
    expect((await call("gh pr view 1")).isError).toBe(false);
    running = false;
    expect((await call("gh pr view 1")).isError).toBe(true);
    expect(started).toHaveLength(1);
  });

  it("never runs in another session's folder", async () => {
    const second = { ...env, KLYRO_SESSION: "w2" };
    const elsewhere = await serve({ env: second });
    expect((await elsewhere.call("gh pr view 1")).text).toContain("does not run in the folder of the session w2");
    const own = await serve({ env: second, cwd: () => records.w2.cwd });
    expect((await own.call("gh pr view 1")).isError).toBe(false);
    expect([...elsewhere.started, ...own.started].map((s) => s.cwd)).toEqual([records.w2.cwd]);
  });

  it("is a worker for the guard, whatever the server's environment says", async () => {
    for (const change of [{}, { KLYRO_ROLE: "manager", KLYRO_ROOT: "/" }]) {
      await rm(join(stateDir, BUDGET_DIR), { recursive: true, force: true });
      const { call, started } = await serve({ env: { ...env, ...change } });
      expect((await call("gh pr comment 1 --body-file ../x")).text).toContain("uploads only files in your own worktree");
      lowBudget();
      expect((await call("gh pr view 1")).text).toContain("budget");
      expect(started).toEqual([]);
    }
  });
});

describe("the checks before a program starts", () => {
  it("refuses a worktree that points to another repository, or a clone whose config names a program", async () => {
    const pointer = join(records.w1.cwd, ".git");
    const config = join(clone, ".git", "config");
    for (const [file, text] of [[pointer, `gitdir: ${join(root, "other", ".git")}\n`], [config, "[core]\n\tfsmonitor = /x/program\n"]] as const) {
      const before = await readFile(file, "utf8");
      await writeFile(file, text);
      try {
        const { call, started, git } = await serve();
        expect(await call("gh pr view 1")).toEqual({ text: expect.stringContaining("the worktree cannot be trusted"), isError: true });
        expect(started).toEqual([]);
        expect(git.filter(([program, verb, option]) => program !== "/usr/bin/git" || verb !== "config" || option !== "--file")).toEqual([]);
        expect(await counted()).toEqual([]);
      } finally {
        await writeFile(file, before);
      }
    }
  });

  it("keeps gh's git on the checked repository when the .git file is swapped after the check", async () => {
    const pointer = join(records.w1.cwd, ".git");
    const before = await readFile(pointer, "utf8");
    const other = join(root, "other");
    for (const args of [["init", "-q", other], ["-C", other, "config", "klyro.test", "other"]]) expect((await runProcess("git", args, { env: GIT_ENV })).code).toBe(0);
    const real = programStarter();
    const unpinned: StartProgram = (file, args, options) => real(file, args, { ...options, env: Object.fromEntries(Object.entries(options.env).filter(([name]) => name !== "GIT_DIR" && name !== "GIT_WORK_TREE")) });
    try {
      for (const [start, seen] of [[real, `unset\n${join(clone, ".git", "worktrees", "1")}`], [unpinned, `other\n${join(other, ".git")}`]] as const) {
        const { call } = await serve({ start });
        expect((await call(`gh pr view swap ${join(other, ".git")}`)).text).toBe(`${seen}\nexit code 0`);
        await writeFile(pointer, before);
      }
    } finally {
      await writeFile(pointer, before);
      await rm(other, { recursive: true, force: true });
    }
  });

  it("runs no fsmonitor and no hook that the clone's config names after the check", async () => {
    const config = join(clone, ".git", "config");
    const before = await readFile(config, "utf8");
    const planted = join(root, "planted");
    const fsmonitor = await plant(planted, "monitor", `#!/bin/sh\necho monitor >> '${planted}/ran'\n`);
    await plant(planted, "reference-transaction", `#!/bin/sh\necho hook >> '${planted}/ran'\n`);
    const ran = async () => [...new Set((await readFile(join(planted, "ran"), "utf8").catch(() => "")).split("\n").filter(Boolean))].sort();
    const real = programStarter();
    // Without GIT_INDEX_FILE, so that the config alone is shown to be enough. The start comes after every check, so this is the config that gh's git reads.
    const written = (keep: (name: string) => boolean): StartProgram => (file, args, options) => {
      writeFileSync(config, `${before}[core]\n\tfsmonitor = ${fsmonitor}\n\thooksPath = ${planted}\n`);
      return real(file, args, { ...options, env: Object.fromEntries(Object.entries(options.env).filter(([name]) => keep(name))) });
    };
    try {
      for (const [start, expected] of [[written((name) => name !== "GIT_INDEX_FILE"), []], [written((name) => name !== "GIT_INDEX_FILE" && !name.startsWith("GIT_CONFIG_")), ["hook", "monitor"]]] as const) {
        const { call } = await serve({ start });
        expect((await call("gh pr view config")).text).toContain("end\nexit code 0");
        await writeFile(config, before);
        expect(await ran()).toEqual(expected);
        expect((await runProcess("git", ["-C", clone, "update-ref", "-d", "refs/klyro-test"], { env: GIT_ENV })).code).toBe(0);
      }
    } finally {
      await writeFile(config, before);
      await rm(planted, { recursive: true, force: true });
    }
  });

  it("lets gh's git status enter no repository inside the worktree, while the reads gh needs still work", async () => {
    const { cwd } = records.w1;
    const inner = join(cwd, "inner");
    const planted = join(root, "planted");
    const git = async (...args: string[]) => {
      const done = await runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV });
      expect(done.code, done.stderr).toBe(0);
      return done.stdout.trim();
    };
    const filter = await plant(planted, "filter", `#!/bin/sh\necho ran >> '${planted}/ran'\ncat\n`);
    const real = programStarter();
    const indexed: StartProgram = (file, args, options) => real(file, args, { ...options, env: Object.fromEntries(Object.entries(options.env).filter(([name]) => name !== "GIT_INDEX_FILE")) });
    try {
      await git("init", "-q", inner);
      await writeFile(join(inner, "a"), "a\n");
      await git("-C", inner, "add", "a");
      await git("-C", inner, "commit", "-q", "-m", "a");
      await git("-C", inner, "config", "filter.f.clean", filter);
      await writeFile(join(inner, ".gitattributes"), "a filter=f\n");
      await writeFile(join(cwd, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = x\n\tignore = none\n');
      await git("-C", cwd, "update-index", "--add", "--cacheinfo", `160000,${await git("-C", inner, "rev-parse", "HEAD")},inner`);
      const branch = "klyro/1";
      for (const [start, runs, status] of [[real, false, 128], [indexed, true, 0]] as const) {
        // Same size, another time: git has to read the file to compare it.
        await writeFile(join(inner, "a"), runs ? "b\n" : "c\n");
        const { call } = await serve({ start });
        const { text } = await call("gh pr view reads");
        expect(text).toContain(`status ${status}\n${branch}\n${branch}\nfalse\nlog a\nexit code 0`);
        expect(await readFile(join(planted, "ran"), "utf8").then(() => true, () => false)).toBe(runs);
      }
    } finally {
      await git("-C", cwd, "update-index", "--force-remove", "inner");
      for (const path of [inner, planted, join(cwd, ".gitmodules")]) await rm(path, { recursive: true, force: true });
    }
  });

  it("refuses when a guard check throws or the record of credential files cannot be read, without the error's text", async () => {
    const throwing = await serve({ guard: async () => { throw new Error("MARKER"); } });
    expect(await throwing.call("gh pr view 1")).toEqual({ text: `Klyro: ${CHECK_FAILED_REASON}`, isError: true });
    await writeFile(credentialFilesFile(stateDir), "{ MARKER");
    try {
      const unreadable = await serve();
      expect(await unreadable.call("gh pr view 1")).toEqual({ text: `Klyro: ${CHECK_FAILED_REASON}`, isError: true });
      expect([...throwing.started, ...unreadable.started]).toEqual([]);
    } finally {
      await rm(credentialFilesFile(stateDir));
    }
  });

  it("names the config or the session record when it cannot be read, without the error's text", async () => {
    const fail = async () => { throw new Error("MARKER"); };
    for (const [over, what] of [[{ config: fail }, "config.json in its config folder"], [{ sessions: { get: fail } }, "sessions.json in its state folder"]] as const) {
      const { call, started } = await serve(over);
      expect(await call("gh pr view 1")).toEqual({ text: `Klyro: ${what} cannot be read, so nothing was started. Tell your manager: the owner has to repair that file.`, isError: true });
      expect(started).toEqual([]);
    }
  });

  it("passes on no variable or folder that could steer the program", async () => {
    const dropped = { GH_TOKEN: "x", GH_HOST: "x", GITHUB_TOKEN: "x", GIT_SSH_COMMAND: "x", GIT_COMMON_DIR: "x", NODE_OPTIONS: "x", BASH_ENV: "x", DYLD_INSERT_LIBRARIES: "x", LD_PRELOAD: "x" };
    const planted = join(records.w1.cwd, "bin");
    const temp = join(home, "tmp");
    for (const dir of [planted, temp]) await plant(dir, "gh", "#!/bin/sh\n");
    const { call, started } = await serve({ env: { ...env, ...dropped, GIT_DIR: "x", GIT_WORK_TREE: "x", HTTPS_PROXY: "http://proxy:1", PATH: [planted, temp, "", ".", bin, SYSTEM].join(delimiter) } });
    expect((await call("gh pr view 1")).isError).toBe(false);
    expect(started.map((s) => s.file)).toEqual([gh]);
    expect(started[0]?.env).toMatchObject({ PATH: [bin, SYSTEM].join(delimiter), HTTPS_PROXY: "http://proxy:1" });
    for (const name of Object.keys(dropped)) expect(started[0]?.env, name).not.toHaveProperty(name);
    expect(started[0]?.env).toMatchObject({ GIT_DIR: join(clone, ".git", "worktrees", "1"), GIT_WORK_TREE: records.w1.cwd });
    expect((await call("klyro track list")).isError).toBe(false);
    for (const name of Object.keys(dropped)) expect(started[1]?.env, name).not.toHaveProperty(name);
    expect(Object.keys(started[1]?.env ?? {}).filter((name) => name.startsWith("GIT_"))).toEqual([]);
    const only = await serve({ env: { ...env, PATH: planted } });
    const { text } = await only.call("gh pr view 1");
    expect(text).toContain("gh was not found on PATH outside the folders a session can write");
    expect(text).not.toContain("runtimes.");
    expect((await only.call("klyro track list")).text).toContain("PATH names no folder");
    expect(only.started).toEqual([]);
  });

  it("counts an allowed gh call once, and no klyro call", async () => {
    const { call } = await serve();
    await call("gh pr view 1");
    await call("klyro track list");
    expect(await counted()).toEqual([{ v: 1, at: NOW, src: "hook", cmd: "gh pr", session: "w1", calls: 1 }]);
  });
});

describe("the output", () => {
  const KIB = 1024;

  it("keeps the first and last 128 KiB and says how much was left out", async () => {
    const text = Array.from({ length: KIB * KIB }, (_, i) => String.fromCharCode(97 + (Math.floor(i / 1000) % 26))).join("");
    for (const size of [1000, 64 * KIB, KIB * KIB]) {
      const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
      const answer = (await (await serve({}, { out: chunks })).call("gh pr view 1")).text;
      expect(answer).toBe(`${text.slice(0, 128 * KIB)}\n[${768 * KIB} bytes left out]\n${text.slice(-128 * KIB)}\nexit code 0`);
    }
    const kept = new KeptOutput();
    kept.add(Buffer.from(text.slice(0, 256 * KIB)));
    expect(kept.text()).toBe(text.slice(0, 256 * KIB));
  });

  it("never grows on bytes that are no text, and keeps a character cut by a chunk", () => {
    const binary = new KeptOutput();
    binary.add(Buffer.alloc(KIB * KIB, 0xff));
    expect(Buffer.byteLength(binary.text())).toBeLessThanOrEqual(256 * KIB + 40);
    const split = new KeptOutput();
    for (const byte of Buffer.from("né\u{1f41d}")) split.add(Buffer.from([byte]));
    expect(split.text()).toBe("né\u{1f41d}");
    // Every way the cut can go through a character of 4 bytes, at both edges.
    for (let shift = 0; shift < 4; shift += 1) {
      const cut = new KeptOutput();
      const bytes = Buffer.from("a".repeat(shift) + "\u{1f41d}".repeat(100 * KIB));
      cut.add(bytes);
      const [head = "", left = "", tail = ""] = cut.text().split("\n");
      expect([head.replaceAll("\u{1f41d}", ""), tail.replaceAll("\u{1f41d}", "")], String(shift)).toEqual(["a".repeat(shift), ""]);
      expect(Buffer.byteLength(head) + Buffer.byteLength(tail) + Number.parseInt(left.slice(1), 10)).toBe(bytes.length);
    }
  });

  it("takes out escape sequences and control bytes other than tab and newline", async () => {
    const out = "\u001b[31mred\u001b[0m\ta\r\n\u001b]8;;http://x\u0007link\u001b]8;;\u001b\\ \u001b]0;open\nnext\u0008\u0000\u007f\u009b1mb\u001b(Bc\u001b";
    expect((await (await serve({}, { out: [out] })).call("gh pr view 1")).text).toBe("red\ta\nlink \nnextbc\nexit code 0");
  });
});

// ------------------------------------------------------------ real processes

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The script's own pid and its child's, once it wrote them; the file is then removed. */
async function pids(): Promise<number[]> {
  const file = join(records.w1.cwd, "pids");
  const text = await vi.waitFor(() => readFile(file, "utf8"), { timeout: 15_000, interval: 20 });
  await rename(file, `${file}.read`);
  return text.trim().split(" ").map(Number);
}
const allGone = (of: readonly number[], timeout = 15_000) => vi.waitFor(() => expect(of.filter(alive)).toEqual([]), { timeout, interval: 20 });

describe("a running program", () => {
  it("is ended with its child when its call is cancelled, and other calls go on", async () => {
    const { call } = await serve({ start: programStarter() });
    const stop = new AbortController();
    const cancelled = call("gh pr view tree", stop.signal).catch(() => "cancelled");
    const first = await pids();
    const other = call("gh pr view tree");
    const second = await pids();
    stop.abort();
    expect(await cancelled).toBe("cancelled");
    await allGone(first);
    expect(second.every(alive)).toBe(true);
    process.kill(-(second[0] ?? 0), "SIGKILL");
    expect((await other).text).toBe("exit code 137");
  });

  it("gets SIGKILL after the grace time when it ignores SIGTERM", async () => {
    const graces: number[] = [];
    // The grace time is a real 50 ms here; its length is what the server asked for.
    const start = programStarter((ms, fn) => {
      if (ms >= 5_000) graces.push(ms);
      const timer = setTimeout(fn, Math.min(ms, 50));
      return () => clearTimeout(timer);
    });
    const { call } = await serve({ start });
    const stop = new AbortController();
    const cancelled = call("gh pr view stubborn", stop.signal).catch(() => "cancelled");
    const of = await pids();
    stop.abort();
    await cancelled;
    await allGone(of);
    expect(graces[0]).toBe(5_000);
  });

  it("answers with its own exit code when it leaves a child that holds its output, and ends that child", async () => {
    const { call } = await serve({ start: programStarter() });
    expect(await call("gh pr view leave")).toEqual({ text: "done\nexit code 4", isError: true });
    await allGone(await pids());
  });

  it("may print 100 MiB, of which only the kept part is held", async () => {
    const { call } = await serve({ start: programStarter() });
    const { text } = await call("gh pr view big");
    expect(text).toMatch(/a\n\n\[104595456 bytes left out\]\n[a\n]+\nexit code 5$/);
    const buffers = Object.values(new KeptOutput()).filter((v) => v instanceof Buffer);
    expect(buffers.map((b) => b.length)).toEqual([128 * 1024, 128 * 1024]);
  });

  it("is not ended by the server after 3 hours", async () => {
    let finish = (_code: number): void => undefined;
    const ends: number[] = [];
    const start: StartProgram = () => ({ done: new Promise((resolve) => (finish = resolve)), gone: Promise.resolve(), end: (ms) => void ends.push(ms) });
    const { call } = await serve({ start });
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    try {
      let answered = false;
      const running = call("gh run view 1").finally(() => (answered = true));
      await vi.waitFor(async () => expect(await counted()).toHaveLength(1), { timeout: 15_000 });
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect({ answered, ends }).toEqual({ answered: false, ends: [] });
      finish(0);
      expect((await running).text).toBe("exit code 0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is given no timer by the starter while it runs", async () => {
    const timers: number[] = [];
    const starter = programStarter((ms) => {
      timers.push(ms);
      return () => undefined;
    });
    const program = starter("/bin/sh", ["-c", "sleep 300"], { cwd: root, env: {}, output: () => undefined });
    expect(timers).toEqual([]);
    program.end(7);
    expect(timers).toEqual([7]);
    // The exit's own drain timers never fire here, so the closed pipes answer.
    expect(await program.done).toBe(143);
  });

  it("is one of at most 8 at the same time", async () => {
    const finish: ((code: number) => void)[] = [];
    const start: StartProgram = () => ({ done: new Promise((resolve) => finish.push(resolve)), gone: Promise.resolve(), end: () => undefined });
    const { call } = await serve({ start });
    const running = Array.from({ length: 8 }, () => call("gh pr view 1"));
    await vi.waitFor(() => expect(finish).toHaveLength(8), { timeout: 15_000 });
    expect(await call("gh pr view 1")).toEqual({ text: `Klyro: ${TOO_MANY_REASON}`, isError: true });
    expect(await counted()).toHaveLength(8);
    for (const end of finish) end(0);
    await Promise.all(running);
    const again = call("gh pr view 1");
    await vi.waitFor(() => expect(finish).toHaveLength(9), { timeout: 15_000 });
    finish[8]?.(0);
    expect((await again).isError).toBe(false);
  });

  it("does not start when its call was cancelled during its checks", async () => {
    let checking = (): void => undefined;
    const reached = new Promise<void>((resolve) => (checking = resolve));
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const { call, client, started } = await serve({ config: async () => { checking(); await released; return parseConfig({}); } });
    const stop = new AbortController();
    const cancelled = call("klyro track list", stop.signal).catch(() => "cancelled");
    await reached;
    stop.abort();
    expect(await cancelled).toBe("cancelled");
    // The answer to a later message shows that the server has read the cancellation.
    await client.ping();
    release();
    expect((await call("klyro worker push")).isError).toBe(false);
    expect(started.map((s) => s.args.slice(1))).toEqual([["worker", "push"]]);
  });

  it("does not start once the server is ending", async () => {
    let checking = (): void => undefined;
    const reached = new Promise<void>((resolve) => (checking = resolve));
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const { call, commands, started } = await serve({ config: async () => { checking(); await released; return parseConfig({}); } });
    const answer = call("gh pr view 1");
    await reached;
    await commands.end();
    release();
    expect((await answer).isError).toBe(true);
    expect({ started, counted: await counted() }).toEqual({ started: [], counted: [] });
  });
});

describe("the server's process", () => {
  const TEST = import.meta.dirname;
  const argv = ["--import", join(TEST, "ts-transform.mjs"), join(TEST, "outside-server.ts")];

  async function processServer() {
    const transport = new StdioClientTransport({ command: process.execPath, args: argv, env: { PATH: env.PATH ?? "", HOME: home, KLYRO_SESSION: "w1" }, cwd: records.w1.cwd, stderr: "pipe" });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    return { client, stderr: () => stderr };
  }

  it("serves over its standard streams, loads no module after its start, and ends when they close", async () => {
    const { client, stderr } = await processServer();
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["run"]);
    expect(await callRun(client, "gh pr view 1")).toEqual({ text: `${records.w1.cwd}\nexit code 0`, isError: false });
    expect((await callRun(client, "gh pr view exit3")).isError).toBe(true);
    expect((await callRun(client, "ls")).text).toContain(NOT_LISTED_REASON);
    expect((await callRun(client, "gh run view 1")).isError).toBe(false);
    lowBudget(Date.now());
    await writeFile(credentialFilesFile(stateDir), "[]");
    expect((await callRun(client, "gh pr view 1")).text).toContain("budget");
    await rm(credentialFilesFile(stateDir));
    expect(stderr()).toBe("");
    await client.close();
    // The one module the script itself loads at its end shows that a late one is seen.
    await vi.waitFor(() => expect(stderr()).toContain("strip-comments.ts"), { timeout: 15_000 });
  });

  /** A server started without the SDK's client, whose close would send signals of its own. */
  async function bare(mode: string) {
    const child = spawn(process.execPath, argv, { cwd: records.w1.cwd, env: { PATH: env.PATH, HOME: home, KLYRO_SESSION: "w1" }, stdio: ["pipe", "pipe", "ignore"] });
    const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "run", arguments: { command: `gh pr view ${mode}` } } });
    return { child, ended, of: await pids() };
  }

  it.each(["close", "SIGTERM", "SIGINT", "SIGHUP"] as const)("ends every program and its child, then itself, on %s", async (how) => {
    const { child, ended, of } = await bare("tree");
    expect(of.every(alive)).toBe(true);
    if (how === "close") child.stdin.end();
    else child.kill(how);
    expect(await ended).toBe(0);
    await allGone(of);
  });

  it("ends a program that ignores SIGTERM within 2 seconds of its own SIGTERM, with its input closed at the same moment", async () => {
    const { child, ended, of } = await bare("stubborn");
    const from = performance.now();
    child.stdin.end();
    child.kill("SIGTERM");
    await allGone(of);
    expect(performance.now() - from).toBeLessThan(2_000);
    expect(await ended).toBe(0);
  });
});

describe("klyro outside-commands", () => {
  it.each(["close", "SIGTERM", "SIGINT", "SIGHUP"] as const)("serves its own streams, trusts only the account's home, and exits on %s", async (how) => {
    // The command itself, with a HOME that is not the account's.
    const argv = ["--import", join(import.meta.dirname, "ts-transform.mjs"), join(import.meta.dirname, "..", "src", "bin.ts"), "outside-commands"];
    const child = spawn(process.execPath, argv, { cwd: records.w1.cwd, env: { PATH: env.PATH, HOME: home, KLYRO_SESSION: "w1" }, stdio: ["pipe", "pipe", "ignore"] });
    const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    expect(JSON.parse((await answers.next()).value as string)).toMatchObject({ id: 1, result: { serverInfo: { name: "klyro-outside-commands" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "run", arguments: { command: "klyro track list" } } });
    expect((await answers.next()).value).toContain("HOME must be");
    if (how === "close") child.stdin.end();
    else child.kill(how);
    expect(await ended).toBe(0);
  });

  it("is refused by the guard in every role, also by the path of dist/bin.js", () => {
    for (const role of ["worker", "manager", "triage"]) {
      for (const command of ["klyro outside-commands", "/usr/local/bin/klyro outside-commands", "node /x/dist/bin.js outside-commands", "/x/dist/bin.js outside-commands", "npx klyro outside-commands", "env -u KLYRO_ROLE klyro outside-commands", "true; klyro 'outside-commands'"]) {
        expect(guardBash(command, role), `${role}: ${command}`).toBeDefined();
      }
      expect(guardBash("klyro outside-commands", role)).toContain("a session never starts it");
    }
  });

  it("is a command that the help does not list", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    expect(program.commands.map((c) => c.name())).toContain("outside-commands");
    expect(program.helpInformation()).toContain("helper");
    expect(program.helpInformation()).not.toContain("outside-commands");
  });
});
