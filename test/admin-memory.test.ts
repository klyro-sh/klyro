import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore, memoryFile } from "../src/memory.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import { type AdminDeps, AdminService, type RulingSigner } from "../src/web/admin.js";
import { actionCommand } from "../src/web/shared-actions.js";
import { memoryForgetBody, memoryViewSchema } from "../src/web/schemas-admin.js";
import { FakeClock, tempDir } from "./helpers.js";

/**
 * The Memory page's service, without a server: test/admin.test.ts checks the
 * routes, which bind a local port; these run wherever the suite runs.
 */
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const facts = [
  { id: "M-000001", text: "Run the tests with ./zuke test", seen: [{ at: at(1), by: "w1" }, { at: at(5), by: "w2" }] },
  { id: "M-000002", text: "Docs live in docs/", seen: [{ at: at(3), by: "w3" }], recalled: { count: 2, at: at(4) } },
  { id: "M-000003", text: "Old: run tests with npm test", seen: [{ at: at(2), by: "w1" }], retired: { at: at(6), by: "m1", reason: "moved to zuke" } },
];

/** An ordinary fact retires without a signature: any use of the signer fails the test. */
const NO_SIGNER = {} as RulingSigner;

async function service() {
  const stateDir = await tempDir();
  const clock = new FakeClock(Date.parse(at(10)));
  const admin = new AdminService({ clock, stateDir, memory: new MemoryStore({ stateDir, clock }) } as unknown as AdminDeps);
  const write = async (repo: string, content: unknown) => {
    const file = memoryFile(stateDir, repo);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
    return file;
  };
  return { stateDir, admin, write };
}

describe("AdminService.memory", () => {
  it("lists the repos with counts and the first repo's live facts, newest first, without a write", async () => {
    const { admin, write } = await service();
    const file = await write("o/r", { version: 1, repo: "o/r", facts });
    await write("z/z", "not json");
    const before = await readFile(file);
    const view = memoryViewSchema.parse(await admin.memory({ all: false }));
    expect(view.repos).toEqual([{ repo: "o/r", live: 2, retired: 1 }, { repo: "z/z", error: expect.stringContaining("cannot be read as Klyro's memory") }]);
    expect(view.repo).toBe("o/r");
    expect(view.facts).toEqual([
      { id: "M-000001", text: "Run the tests with ./zuke test", savedAt: at(1), savedBy: "w1", lastSeenAt: at(5), lastSeenBy: "w2", seen: 2 },
      { id: "M-000002", text: "Docs live in docs/", savedAt: at(3), savedBy: "w3", lastSeenAt: at(3), lastSeenBy: "w3", seen: 1, recalled: { count: 2, at: at(4) } },
    ]);
    expect((await admin.memory({ repo: "O/R", words: "TEST run", all: false })).facts.map((f) => f.id)).toEqual(["M-000001"]);
    expect((await admin.memory({ repo: "o/r", words: "test run", all: true })).facts.map((f) => f.id)).toEqual(["M-000001", "M-000003"]);
    expect(await readFile(file)).toEqual(before);
    expect(await admin.memory({ repo: "z/z", all: false })).toMatchObject({ repo: "z/z", facts: [], error: expect.stringContaining("cannot be read") });
  });

  it("answers no repos when memory/ is missing, and an error when it cannot be listed", async () => {
    const { admin, stateDir } = await service();
    expect(await admin.memory({ all: false })).toEqual({ repos: [], facts: [] });
    await writeFile(join(stateDir, "memory"), "a file");
    expect(await admin.memory({ all: false })).toEqual({ repos: [], facts: [], error: expect.stringContaining("could not be listed") });
  });

  it("refuses a repo that is not one, and words that hold a hidden character or run over 200 characters", async () => {
    const { admin } = await service();
    await expect(admin.memory({ repo: "../x", all: false })).rejects.toThrow(InvalidRequest);
    await expect(admin.memory({ words: "a\u202eb", all: false })).rejects.toThrow(InvalidRequest);
    await expect(admin.memory({ words: "a".repeat(201), all: false })).rejects.toThrow(InvalidRequest);
  });

  it("writes a session's hidden character as its escape", async () => {
    const { admin, write } = await service();
    await write("o/r", { version: 1, repo: "o/r", facts: [{ id: "M-000001", text: "evil\u202etext", seen: [{ at: at(1), by: "w\u001b1" }] }] });
    const [row] = (await admin.memory({ all: false })).facts;
    expect(row?.text).not.toContain("\u202e");
    expect(row?.savedBy).not.toContain("\u001b");
  });
});

describe("the Memory view schema", () => {
  it("bounds a forget reason as the store does", () => {
    const body = { repo: "o/r", id: "M-000001" };
    expect(memoryForgetBody.safeParse({ ...body, reason: "x".repeat(240) }).success).toBe(true);
    expect(memoryForgetBody.safeParse({ ...body, reason: "x".repeat(241) }).success).toBe(false);
    expect(memoryForgetBody.safeParse({ ...body, reason: "\u{1F600}".repeat(240) }).success).toBe(true);
    expect(memoryForgetBody.safeParse({ ...body, reason: `${"x ".repeat(100)}\n\n        ${"y".repeat(39)}` }).success).toBe(true);
    expect(memoryForgetBody.safeParse({ ...body, reason: "x".repeat(241) }).error?.issues[0]?.message).toBe("the reason has 241 characters; keep it to 240");
  });

  it("refuses a negative count", () => {
    const row = { id: "M-000001", text: "t", savedAt: at(1), savedBy: "w1", lastSeenAt: at(1), lastSeenBy: "w1", seen: 1 };
    expect(memoryViewSchema.safeParse({ repos: [], facts: [row] }).success).toBe(true);
    expect(memoryViewSchema.safeParse({ repos: [], facts: [{ ...row, seen: -1 }] }).success).toBe(false);
    expect(memoryViewSchema.safeParse({ repos: [], facts: [{ ...row, recalled: { count: -1, at: at(1) } }] }).success).toBe(false);
  });
});

describe("AdminService.forgetFact", () => {
  it("retires a fact for the owner, says so once, and refuses what the store refuses", async () => {
    const { admin, write } = await service();
    const file = await write("o/r", { version: 1, repo: "o/r", facts });
    expect(await admin.forgetFact("O/R", "M-000002", "it's gone", {}, NO_SIGNER)).toEqual({ command: "klyro forget o/r M-000002 --reason 'it'\\''s gone'", text: "Retired M-000002 for o/r." });
    const stored = JSON.parse(await readFile(file, "utf8")) as { facts: Array<{ id: string; retired?: unknown }> };
    expect(stored.facts[1]?.retired).toEqual({ at: at(10), by: "owner", reason: "it's gone" });
    const before = await readFile(file);
    expect((await admin.forgetFact("o/r", "M-000002", "again", {}, NO_SIGNER)).text).toBe("M-000002 is already retired, since 2026-12-10.");
    expect(await readFile(file)).toEqual(before);
    await expect(admin.forgetFact("../x", "M-000001", "gone", {}, NO_SIGNER)).rejects.toThrow(Refusal);
    await expect(admin.forgetFact("o/r", "M-0000ff", "gone", {}, NO_SIGNER)).rejects.toThrow("no fact M-0000ff for o/r");
    await expect(admin.forgetFact("o/r", "M-000001", "x".repeat(241), {}, NO_SIGNER)).rejects.toThrow("the reason has 241 characters; keep it to 240");
    await expect(admin.forgetFact("o/r", "M-000001", "bell\u0007", {}, NO_SIGNER)).rejects.toThrow(Refusal);
  });
});

describe("the klyro forget command", () => {
  it("quotes the reason as the shell reads it", () => {
    expect(actionCommand({ kind: "memory-forget", repo: "o/r", id: "M-abc123", reason: "it's gone" })).toBe("klyro forget o/r M-abc123 --reason 'it'\\''s gone'");
  });
});
