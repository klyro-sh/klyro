import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { codexCommand, codexReadiness } from "../src/sessions/codex.js";
import { codexConversation } from "../src/sessions/restore.js";
import { recordActivity } from "../src/sessions/activity.js";
import { tempDir } from "./helpers.js";

it("keeps Claude as the default and rejects unknown runtime values", () => {
  expect(parseConfig({}).sessions.runtime).toBe("claude");
  expect(() => parseConfig({ sessions: { runtime: "other" } })).toThrow();
});
it("requires a signed-in Codex CLI with hooks", async () => {
  expect((await codexReadiness(async () => ({ code: 0, stdout: "hooks stable false", stderr: "" }))).ok).toBe(false);
  expect((await codexReadiness(async () => ({ code: 0, stdout: "hooks stable true", stderr: "" }))).ok).toBe(true);
});
it("uses the role rules, lifecycle hooks and native approval policy", async () => {
  const args = await codexCommand("worker", join(import.meta.dirname, "../plugin"), "/bin/node", "/dir with space/cli", "owner additions");
  expect(args.slice(0, 5)).toEqual(["codex", "--sandbox", "workspace-write", "--ask-for-approval", "on-request"]);
  expect(args.join(" ")).toContain("skills/worker/SKILL.md");
  expect(args.join(" ")).toContain("owner additions");
  expect(args.join(" ")).toContain("hook guard-bash");
  expect(args.join(" ")).not.toContain("bypass-approvals");
});
it("resumes only a thread with matching Codex session metadata and folder", async () => {
  const root = await tempDir();
  const id = "11111111-1111-1111-1111-111111111111";
  const record = { name: "test", role: "worker" as const, cwd: "/example", startedAt: new Date().toISOString(), ref: "o/r#1" };
  const dir = join(root, "sessions/2026/01/01");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "rollout-test-" + id + ".jsonl");
  await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id, cwd: record.cwd } }));
  await recordActivity(root, record.name, { event: "start", transcriptPath: path }, Date.now());
  expect(await codexConversation(root, record, root)).toEqual({ id });
  expect(await codexConversation(root, { ...record, cwd: "/other" }, root)).toHaveProperty("fail");
});

it("requires enabled, trusted hooks for the actual Klyro executable", async () => {
  const { pendingHooks } = await import("../src/sessions/codex-trust.js");
  const hooks = ["sessionStart", "userPromptSubmit", "preToolUse", "stop"].map((eventName, i) => ({
    eventName, source: "sessionFlags", enabled: true, trustStatus: "trusted", matcher: i === 2 ? "^Bash$" : null,
    command: "'node' 'bin' hook " + ["session-start", "prompt", "guard-bash", "stop"][i],
  }));
  expect(pendingHooks(hooks, "node", "bin")).toEqual([]);
  expect(pendingHooks(hooks, "node", "other")).toHaveLength(4);
  hooks[0]!.enabled = false;
  hooks[1]!.trustStatus = "modified";
  hooks[2]!.trustStatus = "untrusted";
  expect(pendingHooks(hooks.slice(0, 3), "node", "bin")).toHaveLength(4);
});
