import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { wasSentByKlyro } from "../src/away.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import type { ScreenReader } from "../src/runtimes/types.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionError, SessionService } from "../src/sessions/service.js";
import { klyroFiles } from "../src/context.js";
import { Refusal } from "../src/refusal.js";
import { portalActions } from "../src/web/actions.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { DIM_SCREEN, EMPTY_SCREEN, GREY_SCREEN, MENU_SCREEN, SUGGESTION, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";

const TMUX_ERROR = "no server running on /private/tmp/tmux-501/klyro";
const PERMISSION_SCREEN = "Bash command\n  rm -rf build\nDo you want to proceed?\n\u276f 1. Yes\n  2. No, and tell Claude what to do differently\n";
const TRUST_SCREEN = "Do you trust the files in this folder?\n\n\u276f 1. No, exit\n  2. Yes, I trust this folder\n";
const ROW = "hunter2 row";
/** The empty box of the fixture with `rows` typed rows in it. */
const typedRows = (rows: number) => {
  const [top, , ...rest] = EMPTY_SCREEN.split("\n");
  return ["All done.", "", top, ...Array.from({ length: rows }, (_, i) => `${i === 0 ? "\u276f" : " "} ${ROW} ${i + 1}`), ...rest].join("\n");
};
const PLACEHOLDER_SCREEN = EMPTY_SCREEN.replace("\u276f\u00a0", '\u276f\u00a0Try "fix the tests"');

const TYPED = "w has text typed in its input box that was not sent; nothing was typed. Send or clear that line in its terminal first.";
const NO_BOX = "w's input box was not found on its screen; nothing was typed. Look at its terminal first.";
const MENU = "w shows a menu or prompt that waits for a choice; nothing was typed.";
const UNREADABLE = "w's screen could not be read; nothing was typed.";

/** A service over a fake tmux with one running worker `w`; `styled` is what a capture with styles gives, an Error one that fails. */
async function setup(styled: string | Error, reader: ScreenReader = CLAUDE_CODE_SCREEN) {
  const stateDir = await tempDir();
  const calls: unknown[][] = [];
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const clock = new FakeClock();
  await registry.put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(clock.now()).toISOString() });
  const svc = new SessionService({
    tmux: {
      newSession: async () => {},
      list: async () => [{ name: "w", alive: true, createdAt: "" }],
      send: async (name, text) => void calls.push(["send", name, text]),
      capture: async (name, lines, options) => {
        calls.push(["capture", name, lines, options]);
        if (options?.styles !== true) return "all good\n";
        if (styled instanceof Error) throw styled;
        return styled;
      },
      kill: async () => true,
      attachCommand: () => [],
    },
    workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
    registry,
    config: parseConfig({}),
    stateDir,
    clock,
    screens: () => ({ reader, runtimeName: "Claude Code" }),
  });
  return { svc, stateDir, calls, sent: () => calls.filter(([kind]) => kind === "send") };
}

describe("SessionService.send with emptyBox", () => {
  it.each<[string, string | Error, string]>([
    ["a typed line", TYPED_SCREEN, TYPED],
    ["a typed text of 6 rows", typedRows(6), TYPED],
    ["a typed text of 7 rows", typedRows(7), NO_BOX],
    ["a typed text of 15 rows", typedRows(15), NO_BOX],
    ["a typed text of 30 rows", typedRows(30), NO_BOX],
    ["a menu in the box", MENU_SCREEN, MENU],
    ["a menu", PERMISSION_SCREEN, MENU],
    ["a trust prompt", TRUST_SCREEN, MENU],
    ["a screen without a box", "All done.\n", NO_BOX],
    ["an empty screen", "", NO_BOX],
    ["a capture that fails", new Error(TMUX_ERROR), UNREADABLE],
  ])("types nothing on %s, and says why without the text", async (_name, screen, text) => {
    const { svc, sent, stateDir } = await setup(screen);
    const error = await svc.send("w", "go on", { emptyBox: true }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(SessionError);
    expect(error?.message).toBe(text);
    for (const secret of [SUGGESTION, ROW, TMUX_ERROR]) expect(`${error?.message} ${String(error?.cause)}`).not.toContain(secret);
    expect(sent()).toEqual([]);
    expect(await wasSentByKlyro(stateDir, "w", "go on")).toBe(false);
  });

  it.each([
    ["an empty box", EMPTY_SCREEN],
    ["the placeholder", PLACEHOLDER_SCREEN],
    ["a dim suggestion", DIM_SCREEN],
    ["a grey suggestion", GREY_SCREEN],
  ])("sends on %s, read with styles right before", async (_name, screen) => {
    const { svc, calls, stateDir } = await setup(screen);
    await svc.send("w", "go on", { emptyBox: true });
    expect(calls.slice(-2)).toEqual([
      ["capture", "w", undefined, { styles: true }],
      ["send", "w", "go on"],
    ]);
    expect(await wasSentByKlyro(stateDir, "w", "go on")).toBe(true);
  });

  it.each([
    ["typed text", codex.TYPED, TYPED],
    ["a menu", codex.APPROVE_COMMAND, MENU],
    ["no box", "All done.\n", NO_BOX],
  ])("tells %s apart on Codex, whose reader calls all of them typed", async (_name, screen, text) => {
    const { svc, sent } = await setup(screen, CODEX_SCREEN);
    await expect(svc.send("w", "go on", { emptyBox: true })).rejects.toThrow(text);
    expect(sent()).toEqual([]);
  });

  it("sends on Codex's empty box", async () => {
    const { svc, sent } = await setup(codex.EMPTY, CODEX_SCREEN);
    await svc.send("w", "go on", { emptyBox: true });
    expect(sent()).toEqual([["send", "w", "go on"]]);
  });

  it("without the option reads no styled screen and sends over a typed line, as before", async () => {
    const { svc, calls } = await setup(TYPED_SCREEN);
    await svc.send("w", "go on");
    expect(calls).toEqual([
      ["capture", "w", undefined, undefined],
      ["send", "w", "go on"],
    ]);
  });
});

describe("Send a message on the page", () => {
  /** The page's own actions over a tmux whose styled capture of `w` is `styled`, and the tmux commands that type. */
  async function page(styled: string) {
    const paths = await tempPaths();
    await new SessionRegistry(klyroFiles.sessions(paths.stateDir)).put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: "2026-12-10T10:00:00.000Z" });
    const runner = fakeRunner((_program, args) => {
      if (args.includes("list-panes")) return { stdout: "w|0||1765360800\n" };
      if (args.includes("capture-pane")) return { stdout: args.includes("-e") ? styled : "all good\n" };
      return {};
    });
    const typed = () => runner.calls.flatMap((c) => c.args).filter((arg) => ["set-buffer", "paste-buffer", "send-keys"].includes(arg));
    return { actions: portalActions({ env: {}, paths, run: runner.run, clock: new FakeClock() }), typed };
  }

  it("refuses over a typed line, and sends into an empty box", async () => {
    const busy = await page(TYPED_SCREEN);
    const error = await busy.actions.sendSession("w", "go on").catch((e: unknown) => e);
    // The server answers a Refusal with 409 and its text.
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Refusal).message).toBe(TYPED);
    expect(busy.typed()).toEqual([]);

    const free = await page(EMPTY_SCREEN);
    expect(await free.actions.sendSession("w", "go on")).toEqual({ command: "klyro session send w 'go on'", text: "Sent to w." });
    expect(free.typed()).toEqual(["set-buffer", "paste-buffer", "send-keys"]);
  });
});
