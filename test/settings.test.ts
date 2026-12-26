import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginDir } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { SettingsService } from "../src/settings.js";
import { FakeClock, tempPaths } from "./helpers.js";

async function setup() {
  const { configFile, configDir, stateDir } = await tempPaths();
  const clock = new FakeClock();
  const settings = new SettingsService({ configFile, configDir, pluginDir: pluginDir(), logFile: join(stateDir, "settings.log"), clock, registry: undefined as never });
  return { settings, clock, stored: async () => JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown> };
}

describe("config changes made at once through one SettingsService", () => {
  it("take turns in one queue, whether they set a config key or a role", async () => {
    const { settings, clock, stored } = await setup();
    // worker.small asks for its turn before its first await, so all four are waiting before any has run.
    await Promise.all([
      settings.setRole("worker.small", "model", "haiku", "page"),
      settings.setConfig("maxWorkingSessions", "7", "page"),
      settings.setConfig("runner.intervalMinutes", "20", "page"),
      settings.setConfig("janitor.intervalMinutes", "90", "page"),
    ]);
    expect(clock.sleeps).toEqual([]);
    expect(await stored()).toMatchObject({
      sessions: { worker: { small: { model: "haiku" } } },
      maxWorkingSessions: 7,
      runner: { intervalMinutes: 20 },
      janitor: { intervalMinutes: 90 },
    });
  });

  it("go on after one that is refused, which keeps its own error", async () => {
    const { settings, clock, stored } = await setup();
    const [first, second, behind] = await Promise.allSettled([
      settings.setConfig("runtimes.new", '{"kind":"codex"}', "page"),
      settings.setConfig("runtimes.new", '{"kind":"codex","command":"/opt/codex"}', "page"),
      settings.setConfig("maxWorkingSessions", "7", "page"),
    ]);
    expect(first.status).toBe("fulfilled");
    const refusal = second.status === "rejected" ? (second.reason as unknown) : undefined;
    expect(refusal).toBeInstanceOf(Refusal);
    expect((refusal as Refusal).message).toContain("a runtime with the id new is configured already");
    expect(behind.status).toBe("fulfilled");
    expect(clock.sleeps).toEqual([]);
    expect(await stored()).toMatchObject({ runtimes: { new: { kind: "codex" } }, maxWorkingSessions: 7 });
  });
});
