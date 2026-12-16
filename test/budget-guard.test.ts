import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUDGET_DIR, type BudgetView, GUARD_LOG, GUARD_LOG_CAP, GUARD_MARK, GUARD_WHO, pruneBudget } from "../src/github/budget.js";
import { budgetLow, guardPercent, noteOnce } from "../src/github/budget-guard.js";
import { tempDir } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 16, 10, 30, 0);
const FUTURE = Math.floor(NOW / 1000) + 1800;
const PAST = Math.floor(NOW / 1000) - 60;

const view = (resources: Record<string, { remaining: number; limit: number; reset: number }>): BudgetView => ({
  resources: new Map(Object.entries(resources)),
  callers: [],
  calls: 0,
});

describe("budgetLow", () => {
  it("is low for graphql 999/5000 with a future reset, and not low for 1000/5000", () => {
    expect(budgetLow(view({ graphql: { remaining: 999, limit: 5000, reset: FUTURE } }), NOW, 20)).toEqual({ resource: "graphql", reset: FUTURE });
    expect(budgetLow(view({ graphql: { remaining: 1000, limit: 5000, reset: FUTURE } }), NOW, 20)).toBeUndefined();
  });

  it("is low for core 999/5000 with a future reset, and not low for core 1000/5000", () => {
    expect(budgetLow(view({ core: { remaining: 999, limit: 5000, reset: FUTURE } }), NOW, 20)).toEqual({ resource: "core", reset: FUTURE });
    expect(budgetLow(view({ core: { remaining: 1000, limit: 5000, reset: FUTURE } }), NOW, 20)).toBeUndefined();
  });

  it("is not low for a past reset, at percent 0, or for another resource", () => {
    expect(budgetLow(view({ graphql: { remaining: 0, limit: 5000, reset: PAST } }), NOW, 20)).toBeUndefined();
    expect(budgetLow(view({ graphql: { remaining: 0, limit: 5000, reset: FUTURE } }), NOW, 0)).toBeUndefined();
    expect(budgetLow(view({ search: { remaining: 0, limit: 30, reset: FUTURE } }), NOW, 20)).toBeUndefined();
    expect(budgetLow(view({}), NOW, 20)).toBeUndefined();
  });

  it("picks the later reset when both resources are low", () => {
    const both = view({ graphql: { remaining: 1, limit: 5000, reset: FUTURE + 60 }, core: { remaining: 1, limit: 5000, reset: FUTURE } });
    expect(budgetLow(both, NOW, 20)).toEqual({ resource: "graphql", reset: FUTURE + 60 });
    const other = view({ graphql: { remaining: 1, limit: 5000, reset: FUTURE }, core: { remaining: 1, limit: 5000, reset: FUTURE + 60 } });
    expect(budgetLow(other, NOW, 20)).toEqual({ resource: "core", reset: FUTURE + 60 });
  });
});

describe("guardPercent", () => {
  it("returns 20 for a missing file, invalid JSON or an out-of-range value, and the set value otherwise", async () => {
    const dir = await tempDir();
    const file = join(dir, "config.json");
    expect(guardPercent(file)).toBe(20);
    writeFileSync(file, "{ not json");
    expect(guardPercent(file)).toBe(20);
    for (const value of [70, -1, 20.5, "10", null]) {
      writeFileSync(file, JSON.stringify({ github: { budgetGuardPercent: value } }));
      expect(guardPercent(file), String(value)).toBe(20);
    }
    writeFileSync(file, JSON.stringify({ github: {} }));
    expect(guardPercent(file)).toBe(20);
    for (const value of [0, 35, 50]) {
      writeFileSync(file, JSON.stringify({ github: { budgetGuardPercent: value } }));
      expect(guardPercent(file)).toBe(value);
    }
  });
});

describe("noteOnce", () => {
  const log = (stateDir: string): string => {
    try {
      return readFileSync(join(stateDir, BUDGET_DIR, GUARD_LOG), "utf8");
    } catch {
      return "";
    }
  };

  it("returns true once per who, resource and reset, and false after that", async () => {
    const stateDir = await tempDir();
    expect(noteOnce(stateDir, "runner", "graphql", FUTURE, "one")).toBe(true);
    expect(noteOnce(stateDir, "runner", "graphql", FUTURE, "two")).toBe(false);
    expect(noteOnce(stateDir, "clerk", "graphql", FUTURE, "three")).toBe(true);
    expect(noteOnce(stateDir, "runner", "core", FUTURE, "four")).toBe(true);
    expect(noteOnce(stateDir, "runner", "graphql", FUTURE + 1, "five")).toBe(true);
    expect(log(stateDir)).toBe("one\nthree\nfour\nfive\n");
    expect(readdirSync(join(stateDir, BUDGET_DIR))).toContain(`guard-runner-graphql-${FUTURE}`);
  });

  it("creates github-budget/ with mode 700, and the mark and log with mode 600", async () => {
    const stateDir = await tempDir();
    expect(noteOnce(stateDir, "hook", "core", FUTURE, "x")).toBe(true);
    const dir = join(stateDir, BUDGET_DIR);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, `guard-hook-core-${FUTURE}`)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, GUARD_LOG)).mode & 0o777).toBe(0o600);
  });

  it("writes nothing through a symlinked mark path", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const target = join(stateDir, "target");
    symlinkSync(target, join(dir, `guard-clerk-graphql-${FUTURE}`));
    expect(noteOnce(stateDir, "clerk", "graphql", FUTURE, "x")).toBe(false);
    expect(() => statSync(target)).toThrow();
    expect(log(stateDir)).toBe("");
  });

  it("writes nothing through a symlinked guard.log", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const target = join(stateDir, "target");
    writeFileSync(target, "");
    symlinkSync(target, join(dir, GUARD_LOG));
    expect(noteOnce(stateDir, "clerk", "graphql", FUTURE, "x")).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("");
  });

  it("stops appending to guard.log at 256 KiB", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, GUARD_LOG), "x".repeat(GUARD_LOG_CAP), { mode: 0o600 });
    expect(noteOnce(stateDir, "runner", "graphql", FUTURE, "more")).toBe(false);
    expect(statSync(join(dir, GUARD_LOG)).size).toBe(GUARD_LOG_CAP);
  });

  it("refuses a resource or reset that would not make a plain mark name", async () => {
    const stateDir = await tempDir();
    expect(noteOnce(stateDir, "runner", "../x", FUTURE, "x")).toBe(false);
    expect(noteOnce(stateDir, "runner", "graphql", -1, "x")).toBe(false);
    expect(noteOnce(stateDir, "runner", "graphql", 1.5, "x")).toBe(false);
  });
});

describe("pruneBudget and the guard's files", () => {
  it("matches a mark of every guarded path, and nothing else", () => {
    for (const who of GUARD_WHO) expect(GUARD_MARK.test(`guard-${who}-graphql-${FUTURE}`), who).toBe(true);
    for (const name of [`guard-other-graphql-${FUTURE}`, `guard-hook-graphql-x`, `guard-hook--${FUTURE}`, `guard.log`]) expect(GUARD_MARK.test(name), name).toBe(false);
  });

  it("deletes marks whose reset is more than 2 hours before now, keeps newer ones, and empties a full guard.log", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const old = Math.floor(NOW / 1000) - 2 * 3600 - 1;
    const recent = Math.floor(NOW / 1000) - 2 * 3600 + 60;
    for (const name of [`guard-runner-graphql-${old}`, `guard-wait-review-core-${old}`, `guard-clerk-graphql-${recent}`, `guard-hook-core-${FUTURE}`]) writeFileSync(join(dir, name), "");
    writeFileSync(join(dir, GUARD_LOG), "x".repeat(GUARD_LOG_CAP));
    pruneBudget(stateDir, NOW);
    expect(readdirSync(dir).sort()).toEqual([`guard-clerk-graphql-${recent}`, `guard-hook-core-${FUTURE}`, GUARD_LOG].sort());
    expect(statSync(join(dir, GUARD_LOG)).size).toBe(0);
  });

  it("keeps a guard.log under the cap", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, GUARD_LOG), "line\n");
    pruneBudget(stateDir, NOW);
    expect(readFileSync(join(dir, GUARD_LOG), "utf8")).toBe("line\n");
  });
});
