import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { claudeCodeRuntime } from "../src/runtimes/claude-code/index.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import { DEFAULT_SCREEN_READER, resolveRuntime, runtimeScreenFor, screenReaderFor } from "../src/runtimes/index.js";
import { DIM_SCREEN, EMPTY_SCREEN, MENU_SCREEN, SUGGESTION, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";

/** The folder line of the trust-prompt fixtures. */
const FIXTURE_FOLDER = "/tmp/klyro-trust-fixture";

describe("the claude-code runtime's screen reader", () => {
  const reader = CLAUDE_CODE_SCREEN;

  it("reads the real trust prompt, and finds no problem with the cursor on No", async () => {
    for (const name of ["trust-prompt-2.1.346.txt", "trust-prompt-git-2.1.346.txt"]) {
      const screen = await readFile(join(import.meta.dirname, "fixtures", "claude-code", name), "utf8");
      expect(reader.state(screen), name).toBe("needs-trust");
      expect(reader.trust.read(screen, FIXTURE_FOLDER, "/home/owner", "no"), name).toEqual([]);
    }
  });

  it("reads the input box: a menu, a typed line, and nothing typed", () => {
    expect(reader.boxShowsMenu(MENU_SCREEN)).toBe(true);
    expect(reader.typedText(MENU_SCREEN)).toBeUndefined();
    expect(reader.typedText(TYPED_SCREEN)).toBe(SUGGESTION);
    expect(reader.typedText(EMPTY_SCREEN)).toBeUndefined();
    expect(reader.typedText(DIM_SCREEN)).toBeUndefined();
  });

  it("says whether it found the input box, apart from what the box holds", () => {
    for (const screen of [MENU_SCREEN, TYPED_SCREEN, EMPTY_SCREEN, DIM_SCREEN]) expect(reader.boxFound(screen)).toBe(true);
    const [top, , ...rest] = EMPTY_SCREEN.split("\n");
    const tall = (rows: number) => [top, ...Array.from({ length: rows }, (_, i) => `${i === 0 ? "\u276f" : " "} row`), ...rest].join("\n");
    expect(reader.boxFound(tall(6))).toBe(true);
    // A box it does not find still reads as nothing typed.
    for (const screen of [tall(7), tall(30), "All done.\n", ""]) expect([reader.boxFound(screen), reader.typedText(screen)]).toEqual([false, undefined]);
  });

  it("reads the permission dialog, the usage limit, the compaction ask and the busy line", () => {
    expect(reader.permissionPrompt("Do you want to proceed?")).toBe(true);
    expect(reader.permissionPrompt("All done.")).toBe(false);
    expect(reader.usageLimit("Claude usage limit reached")).toBe(true);
    expect(reader.usageLimit("All done.")).toBe(false);
    expect(reader.compactAsk("Context low · run /compact")).toBe(true);
    expect(reader.statusLine("✻ Working… (12s · esc to interrupt)")).toBe(true);
    expect(reader.statusLine("PASS test/a.test.ts")).toBe(false);
  });

  it("reads a menu as menu, and a plain screen as running", () => {
    expect(reader.state("Pick one\n❯ 1. Yes\n  2. No\nEnter to confirm")).toBe("menu");
    expect(reader.menuOptions("Pick one\n❯ 1. Yes\n  2. No\nEnter to confirm")).toEqual([1, 2]);
    expect(reader.state("All done.\n")).toBe("running");
  });

  it("answers the trust prompt with Down then Enter, on its trust option", () => {
    expect(reader.trust.keys).toEqual({ toTrust: "Down", confirm: "Enter" });
    expect(reader.trust.option).toBe("Yes, I trust this folder");
    expect(reader.trust.noOption).toBe("No, exit");
  });

  it("is the claude-code runtime's reader, the default one and each role's, with its display name", () => {
    const config = parseConfig({});
    const runtime = claudeCodeRuntime("claude-code", { command: "claude", permissionMode: null, plugin: true });
    expect(runtime.screen).toBe(CLAUDE_CODE_SCREEN);
    expect(runtime.displayName).toBe("Claude Code");
    expect(resolveRuntime(config, "claude-code").displayName).toBe("Claude Code");
    expect(DEFAULT_SCREEN_READER).toBe(CLAUDE_CODE_SCREEN);
    for (const role of ["manager", "worker", "triage"] as const) expect(screenReaderFor(config, role)).toBe(CLAUDE_CODE_SCREEN);
  });
});

describe("runtimeScreenFor", () => {
  it("gives each role its runtime's reader and display name as one pair", () => {
    const config = parseConfig({});
    for (const role of ["worker", "manager", "triage"] as const) {
      expect(runtimeScreenFor(config, role)).toEqual({ reader: CLAUDE_CODE_SCREEN, runtimeName: "Claude Code", kind: "claude-code" });
      expect(runtimeScreenFor(config, role).reader).toBe(screenReaderFor(config, role));
    }
  });
});
