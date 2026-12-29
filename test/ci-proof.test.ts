import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";
import { CI_PROOF_FILE, proveInCi } from "../src/quality/ci-proof.js";
import type { Outcome } from "../src/quality/proof.js";

/** The body of `./zuke proveInCi`, with fakes for git and `klyro prove`. */

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const ROOT = "/checkout";

interface Call {
  program: string;
  args: readonly string[];
  options: RunOptions | undefined;
}

let temp: string;
let calls: Call[];
let printed: string[];
/** What `git rev-parse --is-shallow-repository` answers, call by call. */
let shallow: string[];
let fetchedHead: string;
/** The git subcommand that fails, with its stderr. */
let failing: { command: string; stderr: string } | undefined;
/** What `klyro prove` writes to --out; nothing when undefined. */
let written: string | undefined;
let proveEnd: RunResult;

const result = (outcome: Outcome, reason?: string) =>
  JSON.stringify({ version: 1, head: HEAD, mergeBase: OTHER, base: "origin/main", command: ["./zuke", "proof"], tests: [], reverted: [], outcome, ...(reason !== undefined ? { reason } : {}), runs: {} });

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

const run: Runner = async (program, args, options) => {
  calls.push({ program, args, options });
  if (program !== "git") {
    if (written !== undefined) await writeFile(args[args.indexOf("--out") + 1] ?? "", written);
    return proveEnd;
  }
  if (args[0] === failing?.command) return { code: 128, stdout: "", stderr: failing?.stderr ?? "" };
  if (args[0] === "rev-parse") return ok(args[1] === "--is-shallow-repository" ? `${shallow.shift()}\n` : `${fetchedHead}\n`);
  return ok();
};

const event = (over: { number?: unknown; sha?: unknown; ref?: unknown } = {}) => ({
  pull_request: { number: over.number ?? 7, head: { sha: over.sha ?? HEAD, ref: "x" }, base: { ref: over.ref ?? "main" } },
});

async function start(payload: unknown = event(), env: NodeJS.ProcessEnv = {}): Promise<void> {
  const eventPath = join(temp, "event.json");
  await writeFile(eventPath, typeof payload === "string" ? payload : JSON.stringify(payload));
  await proveInCi({
    root: ROOT,
    run,
    env: { PATH: "/bin", GITHUB_EVENT_PATH: eventPath, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: join(temp, "summary.md"), ...env },
    out: (line) => printed.push(line),
  });
}

const gitCalls = () => calls.filter((c) => c.program === "git").map((c) => c.args);
const proveCall = () => calls.find((c) => c.program !== "git");
const summary = () => readFile(join(temp, "summary.md"), "utf8");

/** What the runner would obey: the printed lines outside the stop-commands pair, as the runner reads lines, without the target's own first line. */
function obeyed(): string[] {
  const [first, ...lines] = printed.join("\n").split(/\r\n|\r|\n/);
  expect(first).toBe(`Proving pull request 7 at ${HEAD}. The log shows nothing more until both test runs ended, or for at most 45 minutes.`);
  const token = /^::stop-commands::(.+)$/.exec(lines[0] ?? "")?.[1] ?? "";
  expect(token).not.toBe("");
  const end = lines.indexOf(`::${token}::`);
  expect(end).toBeGreaterThan(0);
  return lines.slice(end + 1);
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "ci-proof-"));
  calls = [];
  printed = [];
  shallow = ["true", "false"];
  fetchedHead = HEAD;
  failing = undefined;
  written = result("proved", "the tests fail without the change");
  proveEnd = ok("Proved: yes\n");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

describe("what it runs", () => {
  it("unshallows with the base and the pull request's head, then proves that head in a worktree of its own", async () => {
    await start(event({ ref: "feat/base" }));
    const worktree = proveCall()?.args[3] ?? "";
    expect(worktree.startsWith(join(temp, "klyro-proof-"))).toBe(true);
    expect(gitCalls()).toEqual([
      ["check-ref-format", "--branch", "feat/base"],
      ["rev-parse", "--is-shallow-repository"],
      ["fetch", "--unshallow", "--no-tags", "origin", "+refs/heads/feat/base:refs/remotes/origin/feat/base", "+refs/pull/7/head:refs/klyro/proof-head"],
      ["rev-parse", "--is-shallow-repository"],
      ["rev-parse", "--verify", "refs/klyro/proof-head^{commit}"],
      ["worktree", "add", "--detach", worktree, HEAD],
    ]);
    expect(calls.every((c) => c.options?.cwd === ROOT)).toBe(true);
    expect(calls.at(-1)).toBe(proveCall());
    expect(proveCall()?.program).toBe(process.execPath);
    expect(proveCall()?.args).toEqual([join(ROOT, "dist/bin.js"), "prove", "--dir", worktree, "--base", "origin/feat/base", "--out", join(temp, CI_PROOF_FILE)]);
  });

  it("leaves --unshallow out in a complete clone", async () => {
    shallow = ["false", "false"];
    await start();
    expect(gitCalls()[2]).toEqual(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", "+refs/pull/7/head:refs/klyro/proof-head"]);
  });

  it("holds the turn, and keeps the job's summary from the tests' own reporters", async () => {
    await start();
    const env = proveCall()?.options?.env;
    expect(env?.["KLYRO_PROVE_TURN"]).toBe("held");
    expect(env?.["PATH"]).toBe("/bin");
    expect(env).not.toHaveProperty("GITHUB_STEP_SUMMARY");
  });
});

describe("the end", () => {
  it.each<Outcome>(["proved", "skipped", "not-proved", "head-failed", "invalid"])("succeeds with the outcome %s, whatever prove's exit code", async (outcome) => {
    written = result(outcome, "why it is so");
    proveEnd = { code: outcome === "proved" || outcome === "skipped" ? 0 : 1, stdout: "", stderr: "" };
    await start();
    expect(await summary()).toBe(`\`\`\`text\nOutcome: ${outcome}\nReason: why it is so\n\`\`\`\n`);
    expect(await readFile(join(temp, CI_PROOF_FILE), "utf8")).toBe(written);
  });

  it("fails with no result file, also when an earlier one is there, and still prints the output", async () => {
    await writeFile(join(temp, CI_PROOF_FILE), result("proved"));
    written = undefined;
    proveEnd = { code: 75, stdout: "Could not prove now\n", stderr: "" };
    await expect(start()).rejects.toThrow("proveInCi: klyro prove left no result file (exit 75)");
    expect(existsSync(join(temp, CI_PROOF_FILE))).toBe(false);
    expect(printed).toContain("Could not prove now");
    expect(obeyed()).toEqual([]);
    expect(existsSync(join(temp, "summary.md"))).toBe(false);
  });

  it.each([
    ["no JSON", "{"],
    ["another shape", JSON.stringify({ version: 1, outcome: "proved" })],
  ])("fails with a result file that is %s", async (_, text) => {
    written = text;
    await expect(start()).rejects.toThrow("the result file of klyro prove cannot be used");
    expect(existsSync(join(temp, "summary.md"))).toBe(false);
  });

  it("stops before the proof when the fetched head is another commit than the event's", async () => {
    fetchedHead = OTHER;
    await expect(start()).rejects.toThrow(`the pull request is at ${OTHER} now, not at this run's ${HEAD}`);
    expect(proveCall()).toBeUndefined();
    expect(gitCalls().some((args) => args[0] === "worktree")).toBe(false);
  });

  it("stops before the proof when the clone is still shallow after the fetch", async () => {
    shallow = ["true", "true"];
    await expect(start()).rejects.toThrow("still shallow");
    expect(proveCall()).toBeUndefined();
  });

  it.each(["check-ref-format", "fetch", "worktree"])("stops when git %s fails, with git's reason on one line", async (command) => {
    failing = { command, stderr: "fatal: no\r::error::x\n" };
    await expect(start()).rejects.toThrow(`proveInCi: git ${command} failed (exit 128): fatal: no\\u000d::error::x`);
    expect(proveCall()).toBeUndefined();
  });
});

describe("the event file", () => {
  it.each<[string, unknown]>([
    ["a base branch that is an option", event({ ref: "--upload-pack=x" })],
    ["a base branch that is an option of allowed characters", event({ ref: "--all" })],
    ["a base branch klyro prove refuses", event({ ref: "fix#1" })],
    ["a short head", event({ sha: "abc1234" })],
    ["a head that is not hex", event({ sha: "g".repeat(40) })],
    ["a head with a line after it", event({ sha: `${HEAD}\n` })],
    ["a number that is text", event({ number: "7" })],
    ["the number 0", event({ number: 0 })],
    ["no pull request", { ref: "refs/heads/main" }],
    ["no JSON", "{"],
  ])("with %s is refused before git runs", async (_, payload) => {
    await expect(start(payload)).rejects.toThrow("proveInCi: the event file");
    expect(calls).toEqual([]);
  });

  it.each([
    ["GITHUB_EVENT_PATH", ""],
    ["GITHUB_EVENT_PATH", "/nowhere/event.json"],
    ["RUNNER_TEMP", ""],
    ["RUNNER_TEMP", "relative"],
  ])("needs %s, not %j", async (name, value) => {
    await expect(start(event(), { [name]: value })).rejects.toThrow(name);
    expect(calls).toEqual([]);
  });
});

describe("text of the pull request", () => {
  const nasty = "``` and ```` close\n```\n<script>alert(1)</script>\n  ::error::x\r::warning::y";

  it("stays inside the summary's code block", async () => {
    written = result("not-proved", nasty);
    await start();
    const lines = (await summary()).split("\n");
    expect(lines[0]).toBe("`````text");
    expect(lines.slice(-2)).toEqual(["`````", ""]);
    const inner = lines.slice(1, -2);
    expect(inner).toEqual(["Outcome: not-proved", "Reason: ``` and ```` close", "```", "<script>alert(1)</script>", "  ::error::x", "::warning::y"]);
    // Nothing inside is as long a fence as the one around it.
    expect(inner.some((line) => line.includes("`````"))).toBe(false);
  });

  it("is printed only while the runner's commands are stopped, with a new token each run", async () => {
    written = result("head-failed", nasty);
    proveEnd = { code: 1, stdout: "Last lines of its output:\n  ::error::x\n::add-mask::y\n", stderr: "::set-output name=a::b" };
    await start();
    expect(printed).toEqual(expect.arrayContaining(["  ::error::x", "::add-mask::y", "::set-output name=a::b", "Outcome: head-failed", "::warning::y"]));
    expect(obeyed()).toEqual([]);
    const first = printed[1];
    printed = [];
    shallow = ["true", "false"];
    await start();
    expect(printed[1]).toMatch(/^::stop-commands::[0-9a-f-]{36}$/);
    expect(printed[1]).not.toBe(first);
  });
});
