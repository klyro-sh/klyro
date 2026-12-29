import { randomUUID } from "node:crypto";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { claudeTranscripts, projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { codexTranscripts } from "../src/runtimes/codex/transcripts.js";
import { resolveRuntime, transcriptSources } from "../src/runtimes/index.js";
import type { AgentRuntime } from "../src/runtimes/types.js";
import { tempDir } from "./helpers.js";

const NOT_A_CONVERSATION = "its transcript is not a Claude Code conversation";

describe("the Claude Code transcript source", () => {
  it("is under CLAUDE_CONFIG_DIR, else the home folder's .claude", () => {
    expect(claudeTranscripts({ CLAUDE_CONFIG_DIR: "/c" }, "/h").location).toBe("/c/projects");
    expect(claudeTranscripts({}, "/h").location).toBe("/h/.claude/projects");
  });

  it("says why the folders cannot be listed when there is no projects folder", async () => {
    const config = join(await tempDir(), "missing");
    const folders = await claudeTranscripts({ CLAUDE_CONFIG_DIR: config }, "/h").folders();
    expect(folders).toEqual({
      unavailable: `there is no Claude Code transcripts folder at ${join(config, "projects")} (ENOENT); check CLAUDE_CONFIG_DIR if Claude Code keeps its files elsewhere`,
    });
  });

  it("lists the project folders, not the files beside them", async () => {
    const config = await tempDir();
    await mkdir(join(config, "projects", "-a-b"), { recursive: true });
    await writeFile(join(config, "projects", "stray.txt"), "");
    expect(await claudeTranscripts({ CLAUDE_CONFIG_DIR: config }, "/h").folders()).toEqual({ names: ["-a-b"] });
  });

  it("gives only the typed fields of each JSON line", () => {
    const source = claudeTranscripts({}, "/h");
    const at = "2026-12-10T12:00:00.000Z";
    const reply = JSON.stringify({
      type: "assistant",
      timestamp: at,
      requestId: "req-1",
      cwd: "/w",
      message: { id: "msg-1", content: [{ type: "text", text: "secret" }], usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } },
    });
    const user = JSON.stringify({ type: "user", timestamp: at, message: { content: "hello", usage: { input_tokens: 9 } } });
    const lines = source.usageLines([reply, "not json", user, "[1]"].join("\n"));
    expect(lines).toEqual([
      { at: Date.parse(at), cwd: "/w", requestId: "req-1", messageId: "msg-1", length: reply.length, usage: { input: 1, cacheCreation: 2, cacheRead: 3, output: 4 } },
      { at: Date.parse(at), length: user.length },
    ]);
  });

  it("counts the background shells started since a time that have no end notice, reading only ids", async () => {
    const dir = await tempDir();
    const file = join(dir, "t.jsonl");
    const at = (m: number) => new Date(Date.parse("2026-12-10T12:00:00Z") + m * 60_000).toISOString();
    const launch = (id: unknown, m: number) => JSON.stringify({ type: "user", timestamp: at(m), toolUseResult: { backgroundTaskId: id } });
    const ended = (id: string, m: number) => JSON.stringify({ type: "user", timestamp: at(m), message: { content: `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>` } });
    const quoted = JSON.stringify({ type: "assistant", timestamp: at(9), message: { content: "<task-notification><task-id>b3</task-id>" } });
    await writeFile(file, [launch("b1", 0), launch("b2", 1), launch(7, 1), ended("b1", 2), launch("b3", 3), quoted, "not json", ""].join("\n"));
    const source = claudeTranscripts({}, "/h");
    // b2 and b3 still run; an assistant's text naming an id ends nothing, and a non-string id is no shell.
    expect(await source.backgroundShells?.(file, Date.parse(at(0)))).toBe(2);
    expect(await source.backgroundShells?.(file, Date.parse(at(2)))).toBe(1);
    // A notice queued while the turn still runs, and a shell the model stopped, end theirs; other queued text does not.
    const queue = (commandMode: string, id: string) => JSON.stringify({ type: "attachment", timestamp: at(5), attachment: { type: "queued_command", commandMode, prompt: `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>` } });
    const stopped = JSON.stringify({ type: "user", timestamp: at(6), toolUseResult: { message: "stopped", task_id: "b5", task_type: "local_bash", command: "sleep 9" } });
    const more = join(dir, "more.jsonl");
    await writeFile(more, [launch("b4", 0), launch("b5", 1), launch("b6", 2), queue("task-notification", "b4"), queue("prompt", "b6")].join("\n"));
    expect(await source.backgroundShells?.(more, 0)).toBe(2);
    await writeFile(more, [launch("b4", 0), launch("b5", 1), launch("b6", 2), queue("task-notification", "b4"), queue("prompt", "b6"), stopped].join("\n"));
    expect(await source.backgroundShells?.(more, 0)).toBe(1);
    expect(await source.backgroundShells?.(join(dir, "missing.jsonl"), 0)).toBe(0);
    expect(await source.backgroundShells?.(dir, 0)).toBe(0);
    // For a caller that must tell none from a count that could not be read.
    expect(await source.openBackgroundShells?.(more, 0)).toBe(1);
    expect(await source.openBackgroundShells?.(more, Date.parse(at(3)))).toBe(0);
    expect(await source.openBackgroundShells?.(join(dir, "missing.jsonl"), 0)).toBeUndefined();
    expect(await source.openBackgroundShells?.(dir, 0)).toBeUndefined();
    const { openBackgroundShells: _left, ...one } = source;
    // @ts-expect-error: a source with one of the two counts is refused.
    const refused: typeof source = one;
    expect(refused.openBackgroundShells).toBeUndefined();
  });

  it("gives a reply's model only with its usage, cleaned and cut", () => {
    const source = claudeTranscripts({}, "/h");
    const model = (message: object, type = "assistant") => source.usageLines(JSON.stringify({ type, message }))[0]?.model;
    expect(model({ model: "claude-opus-5-5", usage: {} })).toBe("claude-opus-5-5");
    expect(model({ model: "us.anthropic/claude@1:0_x", usage: {} })).toBe("us.anthropic/claude@1:0_x");
    expect(model({ model: "a|b\n\u001b", usage: {} })).toBe("a?b??");
    expect(model({ model: "x".repeat(200), usage: {} })).toBe("x".repeat(60));
    for (const other of ["", 7, null, {}]) expect(model({ model: other, usage: {} })).toBeUndefined();
    expect(model({ model: "m" })).toBeUndefined();
    expect(model({ model: "m", usage: {} }, "user")).toBeUndefined();
  });

  it("counts a usage field that is not a safe non-negative integer as 0", () => {
    const source = claudeTranscripts({}, "/h");
    for (const input of [-5, 1.5, "7", null]) {
      const [line] = source.usageLines(JSON.stringify({ type: "assistant", message: { usage: { input_tokens: input, output_tokens: 2 } } }));
      expect(line?.usage, String(input)).toEqual({ input: 0, cacheCreation: 0, cacheRead: 0, output: 2 });
      expect(line?.at).toBeUndefined();
    }
    expect(source.usageLines(JSON.stringify({ type: "assistant", message: { usage: null } }))[0]?.usage).toBeUndefined();
    const odd = JSON.stringify({ type: "assistant", requestId: 5, message: { id: 6, usage: 5 } });
    expect(source.usageLines(odd)).toEqual([{ length: odd.length }]);
  });

  it("gives the cache writes for 1 hour, never more than all of them", () => {
    const source = claudeTranscripts({}, "/h");
    const usage = (cache_creation: unknown) =>
      source.usageLines(JSON.stringify({ type: "assistant", message: { usage: { cache_creation_input_tokens: 100, cache_creation } } }))[0]?.usage;
    const all = { input: 0, cacheCreation: 100, cacheRead: 0, output: 0 };
    expect(usage({ ephemeral_1h_input_tokens: 40 })).toEqual({ ...all, cacheCreation1h: 40 });
    expect(usage({ ephemeral_1h_input_tokens: 900 })).toEqual({ ...all, cacheCreation1h: 100 });
    for (const none of [undefined, null, 7, {}, { ephemeral_1h_input_tokens: -1 }, { ephemeral_1h_input_tokens: "40" }]) expect(usage(none)).toEqual(all);
  });

  it("gives a compaction's id and size, and nothing else of its line", () => {
    const source = claudeTranscripts({}, "/h");
    const at = "2026-12-10T12:00:00.000Z";
    const read = (over: object) => {
      const line = JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "u1", timestamp: at, cwd: "/w", requestId: "r", content: "text", message: { id: "m" }, compactMetadata: { preTokens: 400_000, postTokens: 38_000 }, ...over });
      const [found] = source.usageLines(line);
      return { length: line.length, found };
    };
    const { length, found } = read({});
    expect(found).toEqual({ length, at: Date.parse(at), cwd: "/w", compaction: { id: "u1", before: 400_000 } });
    for (const preTokens of [undefined, "400000", -1, 0, 1.5]) expect(read({ compactMetadata: { preTokens } }).found?.compaction).toEqual({ id: "u1" });
    for (const compactMetadata of [undefined, null, "x"]) expect(read({ compactMetadata }).found?.compaction).toEqual({ id: "u1" });
    for (const over of [{ uuid: undefined }, { uuid: "" }, { uuid: 7 }, { timestamp: undefined }, { timestamp: "soon" }, { subtype: "other" }, { type: "user" }]) expect(read(over).found?.compaction).toBeUndefined();
    expect(source.reportsCompactions).toBe(true);
    expect(codexTranscripts({}, "/h").reportsCompactions).toBeUndefined();
  });

  it("weighs the listed models by exact id or with a date, and no other", () => {
    const cached = (model: string) => claudeTranscripts({}, "/h").tokenWeights?.of(model)?.cacheRead;
    for (const id of ["claude-fable-5-1", "claude-fable-5-2"]) expect(cached(id), id).toBe(0.025);
    for (const id of ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6"]) expect(cached(id), id).toBe(0.05);
    const tenth = ["claude-fable-5", "claude-opus-5", "claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-4-5", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-haiku-5-5"];
    for (const id of tenth) expect(cached(id), id).toBe(0.1);
    expect(claudeTranscripts({}, "/h").tokenWeights?.of("claude-opus-5-6-20261101")).toEqual({ cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.05, output: 5 });
    for (const id of ["claude-opus-5-7", "claude-opus-5-60", "claude-opus-5-6-1", "x-claude-opus-5-6", "constructor", "", "gpt-x"]) expect(cached(id), id).toBeUndefined();
    expect(codexTranscripts({}, "/h").tokenWeights).toBeUndefined();
  });

  describe("the conversation a session may resume", () => {
    async function world() {
      const config = await realpath(await tempDir());
      const projects = join(config, "projects");
      const cwd = await realpath(await tempDir());
      const source = claudeTranscripts({ CLAUDE_CONFIG_DIR: config }, "/h");
      const own = join(projects, projectFolderName(cwd));
      await mkdir(own, { recursive: true });
      const write = async (folder: string, id: string, text = "") => {
        await mkdir(join(projects, folder), { recursive: true });
        const file = join(projects, folder, `${id}.jsonl`);
        await writeFile(file, text);
        return file;
      };
      return { projects, cwd, source, own, write };
    }

    it("gives the id of the session's own transcript", async () => {
      const w = await world();
      const id = randomUUID();
      expect(await w.source.conversation(await w.write(projectFolderName(w.cwd), id), w.cwd)).toEqual({ id });
    });

    it("refuses a path holding ..", async () => {
      const w = await world();
      const id = randomUUID();
      await w.write(projectFolderName(w.cwd), id);
      expect(await w.source.conversation(`${w.projects}/x/../${projectFolderName(w.cwd)}/${id}.jsonl`, w.cwd)).toEqual({ fail: NOT_A_CONVERSATION });
    });

    it("refuses a folder outside the projects folder", async () => {
      const w = await world();
      const elsewhere = join(await realpath(await tempDir()), projectFolderName(w.cwd));
      await mkdir(elsewhere);
      const id = randomUUID();
      await writeFile(join(elsewhere, `${id}.jsonl`), "");
      expect(await w.source.conversation(join(elsewhere, `${id}.jsonl`), w.cwd)).toEqual({ fail: NOT_A_CONVERSATION });
    });

    it("refuses a name that is not a UUID", async () => {
      const w = await world();
      expect(await w.source.conversation(await w.write(projectFolderName(w.cwd), "x;rm -rf ~"), w.cwd)).toEqual({ fail: NOT_A_CONVERSATION });
    });

    it("says when the transcript is gone", async () => {
      const w = await world();
      expect(await w.source.conversation(join(w.own, `${randomUUID()}.jsonl`), w.cwd)).toEqual({ fail: "its transcript is gone" });
    });

    it("refuses a symlink", async () => {
      const w = await world();
      const target = await w.write("-other", randomUUID());
      const link = join(w.own, `${randomUUID()}.jsonl`);
      await symlink(target, link);
      expect(await w.source.conversation(link, w.cwd)).toEqual({ fail: NOT_A_CONVERSATION });
    });

    it("refuses another folder's transcript", async () => {
      const w = await world();
      const id = randomUUID();
      const file = await w.write("-other", id, `${JSON.stringify({ cwd: "/somewhere/else", sessionId: id })}\n`);
      expect(await w.source.conversation(file, w.cwd)).toEqual({ fail: "its transcript belongs to another folder" });
    });

    it("takes another folder's transcript whose first cwd line names the session's folder and the id", async () => {
      const w = await world();
      const id = randomUUID();
      const text = [JSON.stringify({ type: "summary" }), JSON.stringify({ cwd: w.cwd, sessionId: id }), JSON.stringify({ cwd: "/later" })].join("\n");
      expect(await w.source.conversation(await w.write("-renamed", id, `${text}\n`), w.cwd)).toEqual({ id });
      const other = randomUUID();
      const wrongId = JSON.stringify({ cwd: w.cwd, sessionId: randomUUID() });
      expect(await w.source.conversation(await w.write("-renamed", other, `${wrongId}\n`), w.cwd)).toEqual({ fail: "its transcript belongs to another folder" });
    });
  });
});

describe("the roles' transcript sources", () => {
  const withoutTranscripts = (runtime: AgentRuntime): AgentRuntime => {
    const { transcripts: _transcripts, ...rest } = runtime;
    return rest;
  };

  it("gives one Claude source for the default config", () => {
    const config = parseConfig({});
    const found = transcriptSources(config, { CLAUDE_CONFIG_DIR: "/c" }, "/h");
    expect(found.sources.map((s) => s.location)).toEqual(["/c/projects"]);
    expect(found.noUsage).toEqual([]);
    expect(found.unknownRoles).toEqual([]);
    expect(found.runtimeIds).toEqual({ "/c/projects": ["claude-code"] });
  });

  it("reads a folder two claude-code ids share once", () => {
    const config = parseConfig({ runtimes: { second: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" } } });
    const found = transcriptSources(config, {}, "/h");
    expect(found.sources.map((s) => s.location)).toEqual(["/h/.claude/projects"]);
    expect(found.noUsage).toEqual([]);
    expect(found.runtimeIds).toEqual({ "/h/.claude/projects": ["claude-code", "second"] });
    expect(found.roleIds).toEqual({ manager: "claude-code", worker: "second", triage: "claude-code" });
  });

  it("lists a runtime without transcripts as reporting no usage, with the roles bound to it", () => {
    const config = parseConfig({ runtimes: { fake: { kind: "claude-code" } }, sessions: { worker: { runtime: "fake" } } });
    const resolve = (id: string) => (id === "fake" ? withoutTranscripts(resolveRuntime(config, id)) : resolveRuntime(config, id));
    const found = transcriptSources(config, {}, "/h", resolve);
    expect(found.sources).toHaveLength(1);
    expect(found.noUsage).toEqual(["fake"]);
    expect(found.unknownRoles).toEqual(["worker"]);
    expect(found.runtimeIds).toEqual({ "/h/.claude/projects": ["claude-code"] });
    expect(found.roleIds.worker).toBe("fake");
  });
});
