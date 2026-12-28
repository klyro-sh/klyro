/**
 * `klyro ticket text` (klyro-sh/klyro#788): a manager, the triage and the owner
 * read an issue as a worker does with `klyro worker issue`. The tests hold the
 * two outputs to the same bytes, and that any other session is refused before
 * the argument is read. test/worker-issue.test.ts holds what is printed.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { operations } from "../src/linear/operations.js";
import { TICKET_TEXT_MANAGER_ONLY } from "../src/owner-only.js";
import { Refusal } from "../src/refusal.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { BRIEF_END, BRIEF_START } from "../src/tickets/brief.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const TOKEN = { GITHUB_TOKEN: "fake-test-token" };
const WORKER = { KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: "o/r#2" };
/** What reportMainFailure in build.ts writes; test/main-failure.test.ts holds its form. */
const REPORT = [
  `CI failed on \`main\` at ${"a".repeat(40)}.`,
  "",
  "- [Sandbox on Linux](https://github.com/o/r/actions/runs/7/job/11): failed",
  "",
  "Run: https://github.com/o/r/actions/runs/7/attempts/1",
].join("\n");
const BRIEF = [BRIEF_START, "## Goal", "zz-brief", BRIEF_END].join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
});

async function world() {
  const gh = new FakeGitHub();
  const paths = await tempPaths();
  const cwd = await tempDir();
  const runner = fakeRunner(() => undefined);
  let out = "";
  const klyro = async (env: Record<string, string>, ...args: string[]): Promise<string> => {
    out = "";
    const program = buildProgram({
      env,
      paths,
      cwd,
      run: runner.run,
      out: (text) => {
        out += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock: new FakeClock(),
    });
    for (const command of [program, ...program.commands.flatMap((c) => [c, ...c.commands])]) command.exitOverride().configureOutput({ writeErr: () => {} });
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  /** What the last command printed, also when it failed. */
  const printed = () => out;
  return { gh, paths, cwd, klyro, printed, processes: runner.calls };
}

describe("klyro ticket text", () => {
  it.each([[[]], [["--json"]]])("prints byte for byte what klyro worker issue prints: %j", async (options) => {
    const w = await world();
    await new SessionRegistry(join(w.paths.stateDir, "sessions.json")).put({
      name: WORKER.KLYRO_SESSION,
      role: "worker",
      ref: WORKER.KLYRO_REF,
      cwd: w.cwd,
      worktree: { repoDir: join(w.paths.stateDir, "repos", "o", "r"), path: w.cwd, branch: "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
    } as SessionRecord);
    w.gh.addIssue("o/r#2", { title: "Fix\u001b[2J it", body: `Before.\n\n${BRIEF}\n\nAfter\u202e.` });
    w.gh.addComment("o/r#2", "First.\n\n- one", "alice");
    Object.assign(w.gh.addComment("o/r#2", "Second\u001b[31m.", "klyro-bee"), { type: "Bot", hidden: true });
    const text = await w.klyro(TOKEN, "ticket", "text", "o/r#2", ...options);
    expect(text).toBe(await w.klyro({ ...TOKEN, ...WORKER }, "worker", "issue", "o/r#2", ...options));
    for (const part of ["Before.", "After", "First.", "Second", "hidden"]) expect(text).toContain(part);
    expect(text).not.toMatch(/zz-brief|[\u001b\u202e]/);
  });

  describe("with --trusted", () => {
    const issue = async () => {
      const w = await world();
      w.gh.addIssue("o/r#2", { title: "CI failed", body: "The run." });
      const comment = (body: string, author: string, bot: boolean) => Object.assign(w.gh.addComment("o/r#2", body, author), bot ? { type: "Bot" } : {});
      comment(REPORT, "github-actions", true);
      comment("zz-other-workflow", "github-actions", true);
      comment("from-owner", w.gh.viewer.toUpperCase(), false);
      comment("zz-stranger", "zz-mallory", false);
      comment(REPORT.replace("a".repeat(40), "b".repeat(40)), "github-actions", false);
      comment("zz-other-bot", "zz-bot", true);
      comment("zz-owner-named-bot", w.gh.viewer, true);
      return w;
    };

    it("prints only the reports of a failed main and the owner's comments, and the number of the others", async () => {
      const w = await issue();
      const text = await w.klyro(TOKEN, "ticket", "text", "o/r#2", "--trusted");
      for (const part of ["| CI failed", "| The run.", "comments: 2", "[Sandbox on Linux]", "from-owner"]) expect(text).toContain(part);
      expect(text.trimEnd().split("\n").at(-1)).toBe("  5 comments of others left out");
      expect(text).not.toMatch(/zz-|bbbb/);
    });

    it("does the same with --json, and says a zero too", async () => {
      const w = await issue();
      const text = await w.klyro(TOKEN, "ticket", "text", "o/r#2", "--trusted", "--json");
      expect(JSON.parse(text)).toMatchObject({ commentsLeftOut: 5, comments: [{ author: "github-actions", bot: true }, { bot: false }] });
      expect(text).not.toMatch(/zz-|bbbb/);
      w.gh.addIssue("o/r#3");
      expect(await w.klyro(TOKEN, "ticket", "text", "o/r#3", "--trusted")).toContain("  0 comments of others left out\n");
      expect(await w.klyro(TOKEN, "ticket", "text", "o/r#3")).not.toContain("left out");
      expect(JSON.parse(await w.klyro(TOKEN, "ticket", "text", "o/r#3", "--trusted", "--json"))).toMatchObject({ commentsLeftOut: 0, comments: [] });
      expect(JSON.parse(await w.klyro(TOKEN, "ticket", "text", "o/r#3", "--json"))).not.toHaveProperty("commentsLeftOut");
      w.gh.addComment("o/r#3", "zz-one", "zz-mallory");
      expect(await w.klyro(TOKEN, "ticket", "text", "o/r#3", "--trusted")).toContain("  1 comment of others left out\n");
    });

    it.each(["", undefined])("fails and prints nothing when the owner's login cannot be read: %j", async (login) => {
      const w = await issue();
      Object.assign(w.gh, { viewer: login });
      await expect(w.klyro(TOKEN, "ticket", "text", "o/r#2", "--trusted")).rejects.toThrow();
      expect(w.printed()).toBe("");
    });

    it("refuses a Linear ticket, where a name proves nothing, and a worker as without it", async () => {
      const w = await world();
      await expect(w.klyro(TOKEN, "ticket", "text", "linear:example:o/r:APP-42", "--trusted")).rejects.toThrow("--trusted reads GitHub issues only");
      expect(w.gh.requests).toEqual([]);
      await expect(w.klyro(WORKER, "ticket", "text", "o/r#2", "--trusted")).rejects.toThrow(TICKET_TEXT_MANAGER_ONLY);
    });
  });

  it("reads a Linear issue through the Linear tracker", async () => {
    const w = await world();
    const team = "11111111-1111-4111-8111-111111111111";
    await mkdir(dirname(w.paths.configFile), { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ providers: { tracker: "linear", linear: { workspace: "example", prefix: "APP", team, repo: "o/r" } } }));
    const key = join(w.paths.configDir, "linear.key");
    await writeFile(key, "zz-linear-key");
    await chmod(key, 0o600);
    const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
    const detail = {
      id: "i1", identifier: "APP-42", title: "On Linear", description: "The text.", updatedAt: "2026-03-01T00:00:00.000Z", state: { name: "In Progress" }, team: { id: team },
      parent: null, labels: page([]), inverseRelations: page([]), creator: null, documentContent: null, history: page([]),
    };
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      return Response.json({ data: { issue: query === operations.detail.query ? detail : { comments: page([]) } } });
    });
    const out = await w.klyro(TOKEN, "ticket", "text", "linear:example:o/r:APP-42");
    expect(out.split("\n")[0]).toBe("linear:example:o/r:APP-42  open  https://linear.app/example/issue/APP-42");
    expect(out).toContain("    | On Linear\n");
    expect(out).toContain("    | The text.\n");
    expect(w.gh.requests).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ["a worker", WORKER],
    ["an empty role", { KLYRO_ROLE: "" }],
    ["an unknown role", { KLYRO_ROLE: "owner" }],
    ["a session without a role", { KLYRO_SESSION: "klyro-manager-a" }],
  ])("refuses %s before it reads the ref or signs in", async (_, env) => {
    const w = await world();
    w.gh.addIssue("o/r#2");
    for (const ref of ["o/r#2", "no ref"]) {
      const error = await w.klyro(env, "ticket", "text", ref).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Refusal);
      expect((error as Error).message).toBe(TICKET_TEXT_MANAGER_ONLY);
    }
    expect(TICKET_TEXT_MANAGER_ONLY).toContain("`klyro worker issue`");
    expect(w.gh.requests).toEqual([]);
    expect(w.processes).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ["a manager", { KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-manager-a" }],
    ["the triage", { KLYRO_ROLE: "triage", KLYRO_SESSION: "klyro-triage" }],
    ["no session", {}],
  ])("lets %s through", async (_, env) => {
    const w = await world();
    w.gh.addIssue("o/r#2", { title: "Mine" });
    expect(await w.klyro({ ...TOKEN, ...env }, "ticket", "text", "o/r#2")).toContain("    | Mine\n");
  });
});
