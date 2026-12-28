import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { credentialFilesFile } from "../src/paths.js";
import { runActivityHook } from "../src/plugin/activity-hook.js";
import { CHECK_FAILED_REASON, RUN_TOOL_REASON, runGuardHook, UNKNOWN_TOOL_REASON } from "../src/plugin/guard-hook.js";
import { AWAY_ASK_REASON, INBOX_ASK_REASON, WORKER_ASK_REASON } from "../src/plugin/chat-question.js";
import { GH_ATTACH_REASON, PLAIN_CALL_REASON, PULL_BRANCH_REASON } from "../src/plugin/hooks.js";
import { runStopFailureHook } from "../src/plugin/stop-failure-hook.js";
import { JOURNAL_NAME } from "../src/quality/journal.js";
import { CODEX_HOOKS } from "../src/runtimes/codex/hooks.js";
import { CLAUDE_CODE_HOOKS } from "../src/runtimes/claude-code/hooks.js";
import type { HookAdapter } from "../src/runtimes/types.js";
import { readBudget } from "../src/github/budget.js";
import { readActivity } from "../src/sessions/activity.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** Codex CLI's hook calls, with every field its source has at tag rust-v0.180.0 (codex-rs/hooks/src/schema.rs). */
const CWD = "/klyro-test/w";
const TURN = { session_id: "0199-s", turn_id: "0199-t" };
const COMMON = { transcript_path: "/klyro-test/rollout.jsonl", cwd: CWD, model: "gpt-x", permission_mode: "default" };
const preToolUse = (tool_name: string, tool_input: unknown, more: object = {}) => ({
  ...TURN,
  agent_id: "a1",
  agent_type: "default",
  ...COMMON,
  workspace_roots: [CWD],
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input,
  tool_use_id: "call-1",
  parent_tool_use_id: "call-0",
  workspace_cwd: CWD,
  tool_target_is_remote: false,
  review_only: true,
  ...more,
});
const bash = (command: unknown, more?: object) => preToolUse("Bash", { command }, more);
const patch = (command: unknown, more?: object) => preToolUse("apply_patch", { command }, more);
const patchOf = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const update = (path: string) => [`*** Update File: ${path}`, "@@", "-a", "+b"];

const ENV = { KLYRO_SESSION: "s", KLYRO_ROLE: "worker", KLYRO_ROOT: CWD, HOME: "/klyro-test/home" };
let stateDir = "";
beforeEach(async () => {
  stateDir = await tempDir();
});

const runHook = (hook: string, input: unknown, { kind = "codex", env = ENV as Record<string, string>, adapter }: { kind?: string; env?: Record<string, string>; adapter?: HookAdapter } = {}) =>
  runGuardHook(hook, env, typeof input === "string" ? input : JSON.stringify(input), stateDir, "/klyro-test/c", { kind, ...(adapter !== undefined ? { adapter } : {}) });

/** The reason of a refusal Codex accepts: it drops an answer with any other key, or with a blank reason, and lets the call run. */
function refusal(output: string): string {
  const answer = JSON.parse(output) as { hookSpecificOutput: Record<string, string> };
  expect(Object.keys(answer)).toEqual(["hookSpecificOutput"]);
  expect(Object.keys(answer.hookSpecificOutput).sort()).toEqual(["hookEventName", "permissionDecision", "permissionDecisionReason"]);
  expect(answer.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  const reason = answer.hookSpecificOutput.permissionDecisionReason ?? "";
  expect(reason).toMatch(/^Klyro: \S/);
  return reason;
}

/** `guard-tool`, the one hook a session registers, makes the same checks as the hook of each tool. */
describe.each(["each tool's own hook", "guard-tool"])("the guard on Codex's calls, through %s", (through) => {
  const everyTool = through === "guard-tool";
  const run: typeof runHook = (hook, input, options = {}) =>
    runHook(everyTool && options.kind === undefined && hook !== "guard-helper" ? "guard-tool" : hook, input, options);

  it("refuses a forbidden command, and lets a plain one and an edit in the session's folder run", async () => {
    expect(refusal(await run("guard-bash", bash("gh pr merge 1")))).toContain("merge");
    expect(await run("guard-bash", bash("ls"))).toBe("");
    expect(await run("guard-file", patch(patchOf(...update("src/a.ts"))))).toBe("");
    expect(await run("guard-file", patch(patchOf(...update(`${CWD}/.env`), "*** End of File", "*** Delete File: b", "*** Add File: c", "+*** Environment ID: x", "+*** x")))).toBe("");
    // CRLF line ends, as Codex reads them.
    expect(await run("guard-file", patch(patchOf(...update("src/a.ts")).replaceAll("\n", "\r\n")))).toBe("");
  });

  it("sends a worker whose pull request names no branch to klyro change open", async () => {
    expect(refusal(await run("guard-bash", bash("gh pr create --draft --title x --body-file b.md")))).toBe(`Klyro: ${PULL_BRANCH_REASON}`);
    // With a branch it is no listed command, so it is not sent to the `run` tool.
    expect(await run("guard-bash", bash("gh pr create --head klyro/12 --draft --title x --body-file b.md"))).toBe("");
  });

  it("refuses a worker's gh call with --attach", async () => {
    expect(refusal(await run("guard-bash", bash("gh pr comment 12 --body x --attach a.png")))).toBe(`Klyro: ${GH_ATTACH_REASON}`);
  });

  it("reads a command in the folder it runs in", async () => {
    expect(await run("guard-bash", bash("cat .env"))).toBe("");
    expect(refusal(await run("guard-bash", bash("cat .env", { cwd: "/klyro-test/other" })))).toContain(".env");
  });

  it.each([
    ["the second file", patchOf(...update("a"), ...update("/x/.ssh/id"))],
    ["a deleted file", patchOf("*** Delete File: /x/.ssh/id")],
    ["an added file", patchOf("*** Add File: /x/.ssh/id", "+a")],
    ["a move's target", patchOf("*** Update File: a", "*** Move to: /x/.ssh/id", "@@", "-a", "+b")],
    ["a path relative to cwd", patchOf(...update("../other/.env"))],
    ["a home credential given relative to cwd", patchOf(...update("../home/.npmrc"))],
    ["a header with leading spaces", patchOf(...update("a"), "   *** Delete File: /x/.ssh/id")],
    ["a header line that ends in a carriage return", patchOf("*** Delete File: /klyro-test/other/.env\r")],
    ["a header after U+0085", patchOf(...update("a"), "\u0085*** Delete File: /x/.ssh/id")],
  ])("refuses a patch for %s", async (_, text) => {
    expect(refusal(await run("guard-file", patch(text)))).toMatch(/credentials|\.env/);
  });

  const good = patchOf(...update("a"));
  const unreadable: ReadonlyArray<readonly [string, string, unknown]> = [
    ...["guard-bash", "guard-file"].flatMap((hook) => ["", "not json", "[]", "null", '"s"', "{}"].map((stdin) => [`${hook}: ${JSON.stringify(stdin)}`, hook, stdin] as const)),
    ["no command", "guard-bash", preToolUse("Bash", {})],
    ["no input", "guard-bash", preToolUse("Bash", null)],
    ["an empty command", "guard-bash", bash("")],
    ["a command that is no text", "guard-bash", bash(["ls"])],
    // `guard-tool` takes each tool for what it is.
    ...(everyTool ? [] : [
      ["an unknown tool", "guard-bash", preToolUse("other", { command: "ls" })] as const,
      ["apply_patch at guard-bash", "guard-bash", patch(good)] as const,
      ["Bash at guard-file", "guard-file", bash("ls")] as const,
      ["an unknown tool at guard-file", "guard-file", preToolUse("other", { command: good })] as const,
    ]),
    ...([["guard-bash", bash, "ls"], ["guard-file", patch, good]] as const).flatMap(([hook, call, command]) => [
      [`${hook}: no cwd`, hook, call(command, { cwd: undefined })] as const,
      [`${hook}: a relative cwd`, hook, call(command, { cwd: "w" })] as const,
      [`${hook}: no event name`, hook, call(command, { hook_event_name: undefined })] as const,
      [`${hook}: another event`, hook, call(command, { hook_event_name: "PostToolUse" })] as const,
      [`${hook}: a remote target`, hook, call(command, { tool_target_is_remote: true })] as const,
    ]),
    ...Object.entries({
      "no patch text": undefined,
      "no first line": good.replace("*** Begin Patch\n", ""),
      "no last line": good.replace("\n*** End Patch", ""),
      "no file": patchOf(),
      "an environment": patchOf("*** Environment ID: x", ...update("a")),
      "an indented environment": patchOf("  *** Environment ID: x", ...update("a")),
      "a heredoc": `<<'EOF'\n${good}\nEOF`,
      "a control character": patchOf(...update("a\tb")),
      "U+2028": patchOf(...update("a\u2028b")),
      "a path that ends in U+0085": patchOf(...update("a\u0085")),
      "a trailing space": patchOf(...update("a ")),
      "a leading space": patchOf(...update(" a")),
      "an empty path": patchOf(...update("")),
      "an unknown header": patchOf(...update("a"), "*** Copy File: b"),
    }).map(([name, text]) => [`a patch with ${name}`, "guard-file", patch(text)] as const),
  ];
  it.each(unreadable)("refuses what it cannot read: %s", async (_, hook, input) => {
    expect(refusal(await run(hook, input))).toMatch(/cannot be checked: /);
  });

  it("reads a long patch in linear time", () => {
    const spaces = " ".repeat(200_000);
    for (const text of [patchOf(...update(`a${spaces}b`)), patchOf(...update(`a${"\r".repeat(200_000)}b`)), `${spaces}x${spaces}y`]) {
      expect(CODEX_HOOKS.event("guard-file", JSON.stringify(patch(text)))).toMatchObject({ kind: "tool-call" });
    }
  });

  it("refuses a worker's patch while klyro prove runs when any of its files is in the worktree", async () => {
    const worktree = await tempDir();
    await mkdir(join(worktree, ".git"));
    const env = { ...ENV, KLYRO_ROOT: worktree };
    const call = (...files: string[]) => run("guard-file", patch(patchOf(...files.flatMap(update)), { cwd: worktree }), { env });
    expect(await call("a")).toBe("");
    await writeFile(join(worktree, ".git", JOURNAL_NAME), JSON.stringify({ version: 1, pid: process.pid, pgid: null, head: "0".repeat(40), paths: ["src/a.ts"] }));
    for (const files of [["a"], ["/klyro-test/x", "a"], ["a", "/klyro-test/x"]]) expect(refusal(await call(...files)), files.join()).toContain("klyro prove is running");
    expect(await call("/klyro-test/x", "/klyro-test/y")).toBe("");
  });

  it("refuses when the record of credential files cannot be read; Claude Code's guard goes on", async () => {
    await mkdir(dirname(credentialFilesFile(stateDir)), { recursive: true });
    await writeFile(credentialFilesFile(stateDir), "{ not json");
    expect(refusal(await run("guard-bash", bash("ls")))).toContain(CHECK_FAILED_REASON);
    expect(refusal(await run("guard-file", patch(good)))).toContain(CHECK_FAILED_REASON);
    expect(await run("guard-bash", bash("ls"), { kind: "claude-code" })).toBe("");
  });

  it("refuses when the check throws or gives no tool call; Claude Code's throw reaches bin.ts", async () => {
    const throwing = (adapter: HookAdapter): HookAdapter => ({ ...adapter, event: () => { throw new Error("MARKER"); } });
    expect(refusal(await run("guard-bash", bash("ls"), { adapter: throwing(CODEX_HOOKS) }))).toBe(`Klyro: ${CHECK_FAILED_REASON}`);
    expect(refusal(await run("guard-helper", "{}", { adapter: throwing(CODEX_HOOKS) }))).toBe(`Klyro: ${CHECK_FAILED_REASON}`);
    expect(refusal(await run("guard-bash", bash("ls"), { adapter: { ...CODEX_HOOKS, event: () => undefined } }))).toBe(`Klyro: ${CHECK_FAILED_REASON}`);
    await expect(run("guard-bash", bash("ls"), { kind: "claude-code", adapter: throwing(CLAUDE_CODE_HOOKS) })).rejects.toThrow("MARKER");
    // A kind without an adapter has no reply to give: bin.ts ends with exit code 2.
    await expect(run("guard-bash", bash("ls"), { kind: "local-pi" })).rejects.toThrow("no runtime Klyro has hooks for");
  });

  it("never repeats what the call holds", async () => {
    const outputs = [
      await run("guard-bash", '{"MARKER'),
      await run("guard-bash", bash("gh pr merge 1 --body MARKER")),
      await run("guard-file", patch(patchOf(...update("/x/.ssh/MARKER")))),
      await run("guard-file", patch(patchOf(...update("MARKER ")))),
      await run("guard-file", patch(patchOf("*** MARKER"))),
    ];
    for (const output of outputs) expect(refusal(output)).not.toContain("MARKER");
  });

  it("refuses guard-helper always", async () => {
    expect(refusal(await run("guard-helper", preToolUse("Read", { file_path: "a" })))).toContain("cannot be checked");
  });
});

describe("guard-tool, the hook of every tool", () => {
  const run = (input: unknown, env: Record<string, string> = ENV) => runHook("guard-tool", input, { env });

  it("refuses a question as `klyro hook ask` does", async () => {
    const manager = { ...ENV, KLYRO_ROLE: "manager" };
    for (const tool of ["request_user_input", "request_user_input_async"]) {
      const call = preToolUse(tool, { questions: [{ question: "MARKER?" }] });
      expect(refusal(await run(call)), tool).toBe(`Klyro: ${WORKER_ASK_REASON}`);
      expect(refusal(await run(call, manager)), tool).toBe(`Klyro: ${INBOX_ASK_REASON}`);
    }
    const asked = (away: () => Promise<{ away: boolean }>) => runGuardHook("guard-tool", manager, JSON.stringify(preToolUse("request_user_input", null)), stateDir, "/klyro-test/c", { kind: "codex", away });
    expect(refusal(await asked(async () => ({ away: true })))).toBe(`Klyro: ${AWAY_ASK_REASON}`);
    expect(refusal(await asked(() => Promise.reject(new Error("MARKER"))))).toBe(`Klyro: ${INBOX_ASK_REASON}`);
  });

  it.each(["mcp__klyro__run", "update_plan", "clockcurr_time"])("lets %s run", async (tool) => {
    expect(await run(preToolUse(tool, { command: "gh pr merge 1" }))).toBe("");
  });

  it.each<[unknown]>([
    ["mcp__codex_tui__create_worktree"], ["mcp__klyro__other"], ["mcp__klyro__run "], ["mcp__other__run"], ["spawn_agent"], ["view_image"], ["send_message_to_user_async"],
    ["read_mcp_resource"], ["write_stdin"], ["MARKER"], ["bash"], ["constructor"], [""], [undefined], [null], [["Bash"]], [{ MARKER: 1 }],
  ])("refuses the tool %j", async (tool) => {
    const text = refusal(await run(preToolUse(tool as string, { command: "MARKER" })));
    expect(text).toBe(`Klyro: ${UNKNOWN_TOOL_REASON}`);
    expect(text).not.toContain("MARKER");
    expect(text).toContain("not part of a Klyro session");
  });

  it("sends a worker's listed command to the server's tool, after every other rule, and no other role's", async () => {
    for (const command of ["klyro change view 12", "klyro worker push", " klyro  change view 12 2>&1", "klyro worker ask 'MARKER?'"]) {
      expect(refusal(await run(bash(command))), command).toBe(`Klyro: ${RUN_TOOL_REASON}`);
      expect(await run(bash(command), { ...ENV, KLYRO_ROLE: "manager" }), command).toBe("");
    }
    expect(RUN_TOOL_REASON).toContain("the tool `run` of the server `klyro`");
    expect(refusal(await run(bash("klyro change view 12 | cat")))).toBe(`Klyro: ${PLAIN_CALL_REASON}`);
    for (const command of ["git status", "klyro recall x", "klyro prove", "gh pr view 12", "gh run view 1"]) expect(await run(bash(command)), command).toBe("");
    // The hook of the shell alone does not send it there.
    expect(await runHook("guard-bash", bash("klyro change view 12"))).toBe("");
  });

  it("lets a worker's gh call run in the shell, and counts it once, as a manager's", async () => {
    const calls = async () => (await readBudget(stateDir, Date.now())).calls;
    expect(refusal(await run(bash("klyro change view 12")))).toBe(`Klyro: ${RUN_TOOL_REASON}`);
    expect(await calls()).toBe(0);
    expect(await run(bash("gh pr view 12"))).toBe("");
    expect(await calls()).toBe(1);
    expect(await run(bash("gh pr view 12"), { ...ENV, KLYRO_ROLE: "manager" })).toBe("");
    expect(await calls()).toBe(2);
  });

  it("is no hook of Claude Code", async () => {
    for (const kind of ["claude-code", "nope"]) await expect(runHook("guard-tool", bash("ls"), { kind })).rejects.toThrow("no runtime Klyro has hooks for");
  });
});

describe("Codex's hook adapter", () => {
  const { event, reply } = CODEX_HOOKS;

  it("gives a patch's files as absolute paths, and a command without a claim about the sandbox", () => {
    expect(event("guard-file", JSON.stringify(patch(patchOf("*** Update File: a", "*** Move to: ../b", "@@", "+x", "*** Delete File: /c"))))).toEqual({
      kind: "tool-call", tool: "write", path: `${CWD}/a`, morePaths: ["/klyro-test/b", "/c"], cwd: CWD, transcriptPath: COMMON.transcript_path,
    });
    expect(event("guard-bash", JSON.stringify(bash("ls", { transcript_path: null })))).toEqual({ kind: "tool-call", tool: "shell", command: "ls", outsideSandbox: false, cwd: CWD });
  });

  it("reads a question call, also an unreadable one", () => {
    expect(event("ask", JSON.stringify(preToolUse("request_user_input", { questions: [{ question: "Which?" }] })))).toMatchObject({ tool: "ask-user", question: "Which?" });
    for (const stdin of ["", "[]", "{}", '{"tool_input":{"questions":[null]}}']) expect(event("ask", stdin), stdin).toEqual({ kind: "tool-call", tool: "ask-user", question: "" });
  });

  it("reads a session's start, prompt, stop and end, and has no notification or API error hook", () => {
    const start = (source: string) => event("session-start", JSON.stringify({ session_id: "s", ...COMMON, transcript_path: null, hook_event_name: "SessionStart", source }));
    for (const source of ["startup", "resume", "clear", "compact"]) expect(start(source)).toEqual({ kind: "start", source });
    expect(start("fork")).toEqual({ kind: "start" });
    expect(event("prompt", JSON.stringify({ ...TURN, ...COMMON, hook_event_name: "UserPromptSubmit", prompt: "go on" }))).toEqual({ kind: "prompt", text: "go on", transcriptPath: COMMON.transcript_path });
    expect(event("stop", '{"last_assistant_message":null,"stop_hook_active":true,"transcript_path":null}')).toEqual({ kind: "stop", continued: true });
    expect(event("session-end", '{"reason":"prompt_input_exit"}')).toEqual({ kind: "session-end", byOwner: false, reason: "prompt_input_exit" });
    for (const hook of ["notification", "stop-failure", "nope"]) expect(event(hook, "{}"), hook).toBeUndefined();
  });

  it("answers only with keys Codex knows, and never with a blank reason", () => {
    expect(refusal(reply("guard-bash", { kind: "deny", reason: " " }))).toBe("Klyro: this call is refused.");
    expect(JSON.parse(reply("session-start", { kind: "context", text: "t" }))).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "t" } });
    expect(JSON.parse(reply("prompt", { kind: "context", text: "t" }))).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "t" } });
    expect(JSON.parse(reply("stop", { kind: "go-on", reason: "r" }))).toEqual({ decision: "block", reason: "r" });
    for (const hook of ["guard-bash", "stop", "constructor"]) expect(reply(hook, { kind: "context", text: "t" }), hook).toBe("");
    expect(reply("prompt", { kind: "go-on", reason: "r" })).toBe("");
    expect(reply("guard-bash", { kind: "none" })).toBe("");
  });
});

describe("a session's other hooks on Codex", () => {
  const T0 = Date.parse("2026-12-20T12:00:00.000Z");
  const env = { KLYRO_SESSION: "s", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" };
  const activity = (hook: string, input: object, kind = "codex") => runActivityHook(hook, env, JSON.stringify(input), stateDir, new FakeClock(T0), { kind });
  const stop = { ...TURN, ...COMMON, transcript_path: null, workspace_roots: [CWD], hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done." };

  it("records a stop and a session's end without a transcript, and nothing for a hook or a kind it does not have", async () => {
    expect(await activity("notification", { message: "m" })).toBe("");
    expect(await activity("stop", stop, "nope")).toBe("");
    const launched: string[] = [];
    await runStopFailureHook(env, '{"error":"rate_limit"}', stateDir, T0, async (session) => void launched.push(session), { kind: "codex" });
    expect(launched).toEqual([]);
    expect(await readActivity(stateDir, "s")).toBeUndefined();
    expect(await activity("stop", stop)).toBe("");
    expect(await readActivity(stateDir, "s")).toEqual({ event: "stop", at: new Date(T0).toISOString() });
    await activity("session-end", { session_id: "s", transcript_path: null, cwd: CWD, hook_event_name: "SessionEnd", reason: "other" });
    expect(await readActivity(stateDir, "s")).toEqual({ event: "session-end", at: new Date(T0).toISOString(), message: "other", endedByOwner: false });
  });

  it("sends a manager's turn that ends on a question back once", async () => {
    const question = { ...stop, last_assistant_message: "May I close #59?" };
    expect(JSON.parse(await activity("stop", question))).toEqual({ decision: "block", reason: expect.stringContaining("klyro decision post") });
    expect(await activity("stop", { ...question, stop_hook_active: true })).toBe("");
  });

  it("starts, takes a prompt and refuses a question through the klyro command", async () => {
    const paths = await tempPaths();
    const klyro = async (hook: string, stdin: () => Promise<string>, kind = "codex") => {
      let out = "";
      const program = buildProgram({ env, paths, clock: new FakeClock(T0), run: fakeRunner(() => undefined).run, out: (t) => void (out += t), fail: () => {}, interactive: async () => 0, stdin });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "hook", hook, "--runtime", kind]);
      return out;
    };
    const start = { session_id: "s", ...COMMON, hook_event_name: "SessionStart", source: "resume" };
    expect(JSON.parse(await klyro("session-start", async () => JSON.stringify(start)))).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.stringContaining("Role: manager") } });
    expect(await readActivity(paths.stateDir, "s")).toMatchObject({ event: "start", source: "resume", transcriptPath: COMMON.transcript_path });
    expect(await klyro("prompt", async () => JSON.stringify({ ...TURN, ...COMMON, hook_event_name: "UserPromptSubmit", prompt: "go on" }))).toBe("");
    expect(await readActivity(paths.stateDir, "s")).toMatchObject({ event: "prompt" });
    for (const stdin of ["not json", JSON.stringify(preToolUse("request_user_input", { questions: [] }))]) expect(refusal(await klyro("ask", async () => stdin))).toContain("klyro decision post");
    const broken = () => Promise.reject(new Error("MARKER"));
    expect(refusal(await klyro("ask", broken))).toBe(`Klyro: ${CHECK_FAILED_REASON}`);
    await expect(klyro("ask", broken, "claude-code")).rejects.toThrow("MARKER");
    await expect(klyro("prompt", async () => "{}", "nope")).rejects.toThrow("no runtime Klyro has hooks for");
  });
});
