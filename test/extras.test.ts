import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { AwayMode, SENT_KEEP, inWindow, recordSent, wasSentByKlyro } from "../src/away.js";
import { buildProgram } from "../src/cli.js";

type BuildDeps = Parameters<typeof buildProgram>[0];
import { parseConfig } from "../src/config.js";
import { mcpWriteServices } from "../src/commands/mcp.js";
import { type ContextDeps, mcpServices } from "../src/context.js";
import { runDoctor } from "../src/doctor.js";
import type { KlyroEvent } from "../src/events/bus.js";
import { FindingStore, findingsFile } from "../src/findings.js";
import { type FrictionEntry, FrictionLog } from "../src/friction.js";
import { type RunOptions, type Runner, runProcess } from "../src/exec.js";
import { createMcpServer } from "../src/mcp/server.js";
import { sessionStartContext } from "../src/plugin/hooks.js";
import { recurrences, stageTimes, writeScorecard } from "../src/scorecard.js";
import { localDate } from "../src/local-time.js";
import { EGRESS_FILE_PATTERNS, snapshotDir, takeSnapshot } from "../src/snapshot.js";
import { activityFile } from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { recordTriageStart, recordTriageStartForPulls } from "../src/triage-cost.js";
import { triageHeldFile } from "../src/triage-held.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { EMPTY_SCREEN, MENU_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const GATE_OFF = "The quality gate is off (selfImprovement.qualityGate): do not follow quality-gate.md. When you open a pull request from a branch of the repository, open it ready for review, and still run `klyro triage follow` on it. Mark an open draft of the triage ready once its fix is complete, but leave one as it is that waits for an answer of the owner or in which a scan found a secret. Only when `klyro/security` or `klyro/review` failed on a head, settle that result as quality-gate.md says, and never push only to make it go away. This does not change whether you open pull requests or issues.";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe("away hours", () => {
  const at = (iso: string) => Date.parse(iso);
  it("counts a window that crosses midnight on both sides of it", () => {
    const night = { start: "23:00", end: "07:00" };
    expect(inWindow(night, at("2026-12-10T23:30:00Z"), "UTC")).toBe(true);
    expect(inWindow(night, at("2026-12-11T06:59:00Z"), "UTC")).toBe(true);
    expect(inWindow(night, at("2026-12-11T07:00:00Z"), "UTC")).toBe(false);
    expect(inWindow(night, at("2026-12-10T12:00:00Z"), "UTC")).toBe(false);
  });

  it("reads the window in the owner's time zone, and treats start = end as empty", () => {
    // 21:30 UTC is 23:30 in Sofia in December.
    expect(inWindow({ start: "23:00", end: "07:00" }, at("2026-12-10T21:30:00Z"), "Europe/Sofia")).toBe(true);
    expect(inWindow({ start: "09:00", end: "17:00" }, at("2026-12-10T12:00:00Z"), "UTC")).toBe(true);
    expect(inWindow({ start: "07:00", end: "07:00" }, at("2026-12-10T07:00:00Z"), "UTC")).toBe(false);
  });
});

async function away(config: Record<string, unknown> = {}) {
  const stateDir = await tempDir();
  const clock = new FakeClock(Date.parse("2026-12-10T23:30:00Z"));
  const mode = new AwayMode({ stateDir, clock, config: async () => parseConfig({ timeZone: "UTC", ...config }) });
  return { mode, clock, stateDir };
}

describe("AwayMode", () => {
  it("is on while the flag is set, and an owner prompt turns it off", async () => {
    const { mode } = await away();
    expect(await mode.state()).toEqual({ away: false });
    await mode.set(true);
    expect(await mode.state()).toMatchObject({ away: true, why: "flag" });
    expect(await mode.ownerPrompted()).toBe(true);
    expect(await mode.state()).toEqual({ away: false });
  });

  it("counts away hours only after 30 minutes without an owner prompt", async () => {
    const { mode, clock } = await away({ awayHours: { start: "23:00", end: "07:00" } });
    expect(await mode.state()).toMatchObject({ away: true, why: "hours" });
    await mode.ownerPrompted();
    expect(await mode.state()).toEqual({ away: false });
    clock.advance(29 * 60_000);
    expect((await mode.state()).away).toBe(false);
    clock.advance(60_000);
    expect(await mode.state()).toMatchObject({ away: true, why: "hours" });
    // A prompt inside away hours does not end anything the owner did not set.
    expect(await mode.ownerPrompted()).toBe(false);
  });

  it("tells Klyro's own messages from the owner's", async () => {
    const dir = await tempDir();
    await recordSent(dir, "klyro-worker-a", "Your PR failed CI.\n");
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "Your PR failed CI.")).toBe(true);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "go ahead")).toBe(false);
    expect(await wasSentByKlyro(dir, "klyro-worker-b", "Your PR failed CI.")).toBe(false);
  });

  it("remembers every message queued while the session was busy, and uses each match up", async () => {
    const dir = await tempDir();
    await recordSent(dir, "klyro-worker-a", "CI failed");
    await recordSent(dir, "klyro-worker-a", "please rebase");
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "CI failed")).toBe(true);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "please rebase")).toBe(true);
    // The owner typing the same words afterwards is the owner.
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "CI failed")).toBe(false);
    for (let i = 0; i < SENT_KEEP + 3; i++) await recordSent(dir, "klyro-worker-a", `m${i}`);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", "m0")).toBe(false);
    expect(await wasSentByKlyro(dir, "klyro-worker-a", `m${SENT_KEEP + 2}`)).toBe(true);
  });
});

async function cli(env: Record<string, string> = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
  let out = "";
  let failed = false;
  const run = async (args: string[], stdin = "") => {
    out = "";
    const program = buildProgram({
      env: { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", ...env },
      paths,
      clock,
      run: fakeRunner(() => undefined).run,
      out: (t) => {
        out += t;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      stdin: async () => stdin,
    } satisfies BuildDeps);
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  return { run, paths, clock, failed: () => failed };
}

describe("away hooks", () => {
  it("refuses a manager's AskUserQuestion, and says so when the owner is away", async () => {
    const k = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager" });
    expect(JSON.parse(await k.run(["hook", "ask"], "{}")).hookSpecificOutput.permissionDecisionReason).not.toContain("away");
    await k.run(["away", "on"]);
    const denied = JSON.parse(await k.run(["hook", "ask"], "{}"));
    expect(denied.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(denied.hookSpecificOutput.permissionDecisionReason).toMatch(/^Klyro: The owner is away.*decision inbox/);
  });

  it("ends away mode on a prompt the owner typed, never on one Klyro sent", async () => {
    const k = await cli();
    await k.run(["away", "on"]);
    await recordSent(k.paths.stateDir, "klyro-worker-a", "CI failed on your PR");
    expect(await k.run(["hook", "prompt"], JSON.stringify({ prompt: "CI failed on your PR" }))).toBe("");
    expect(await k.run(["away", "status"])).toContain("on");
    const back = JSON.parse(await k.run(["hook", "prompt"], JSON.stringify({ prompt: "morning" })));
    expect(back.hookSpecificOutput.additionalContext).toContain("the owner is back");
    expect(await k.run(["away", "status"])).toBe("Away mode is off.\n");
  });

  it("says at session start when the owner is away", async () => {
    const rules = join(await tempDir(), "rules.md");
    await writeFile(rules, "# rules\n");
    const env = { KLYRO_ROLE: "triage", KLYRO_SESSION: "klyro-triage" };
    expect(await sessionStartContext(env, { source: "startup" }, rules, true)).toContain("The owner is away now");
    const text = await sessionStartContext(env, { source: "startup" }, rules, false);
    expect(text).toContain("load the `klyro:triage` skill");
    expect(text).not.toContain("away now");
  });
});

describe("friction log", () => {
  it("appends one line per entry, keeps fields on one line, and tracks what waits for triage", async () => {
    const stateDir = await tempDir();
    const log = new FrictionLog({ stateDir, clock: new FakeClock() });
    const a = await log.add({ session: "w", what: "gh pr checks | hung\nfor 5 min", status: "open", cause: "no timeout" });
    const b = await log.add({ session: "w", what: "a red test", status: "expected" });
    const text = await readFile(join(stateDir, "friction.log"), "utf8");
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).toContain(`${a} | 2026-12-10 12:00:00 | w | gh pr checks ¦ hung for 5 min | - | no timeout | open: -`);
    expect((await log.pending()).map((e) => e.id)).toEqual([a]);
    await log.handle(a, "pr", "https://github.com/o/klyro/pull/9", "klyro-triage");
    expect(await log.pending()).toEqual([]);
    await expect(log.handle("F-000000", "fixed", "x", "t")).rejects.toThrow("not an entry");
    await expect(log.handle(b, "fixed", " ", "t")).rejects.toThrow("say how");
  });

  it("adds and lists entries from the CLI, with the session's name", async () => {
    const k = await cli();
    const id = (await k.run(["friction", "add", "--what", "slow: clone took 4 min", "--workaround", "waited"])).trim();
    expect(id).toMatch(/^F-[0-9a-f]{6}$/);
    expect(await k.run(["friction", "list", "--pending"])).toContain(`${id}  2026-12-10 12:00:00  klyro-worker-a  slow: clone took 4 min  [open]`);
    await k.run(["friction", "handle", id, "--outcome", "issue", "--detail", "o/klyro#3"]);
    expect(await k.run(["friction", "list", "--pending"])).toBe("Nothing waits for triage.\n");
  });

  it("lists control and bidi characters escaped, and keeps them raw in the log", async () => {
    const [esc, rlo, bel] = [String.fromCharCode(0x1b), String.fromCharCode(0x202e), String.fromCharCode(0x07)];
    const k = await cli();
    const id = (await k.run(["friction", "add", "--what", `a${esc}[2Jb${rlo}c`, "--detail", `d${bel}`])).trim();
    const out = await k.run(["friction", "list"]);
    expect(out).toContain(`${id}  2026-12-10 12:00:00  klyro-worker-a  a\\u001b[2Jb\\u202ec  [open: d\\u0007]`);
    for (const char of [esc, rlo, bel]) expect(out).not.toContain(char);
    const log = await readFile(join(k.paths.stateDir, "friction.log"), "utf8");
    expect(log).toContain(`a${esc}[2Jb${rlo}c`);
    expect(log).toContain(`d${bel}`);
  });

  it("escapes the time and status of a line appended to the log by hand", async () => {
    const esc = String.fromCharCode(0x1b);
    const k = await cli();
    await mkdir(k.paths.stateDir, { recursive: true });
    await writeFile(join(k.paths.stateDir, "friction.log"), `F-abcdef | 2026${esc}[2J | w | x | - | - | open${esc}[8m: see${esc}[0m\n`);
    const out = await k.run(["friction", "list"]);
    expect(out).toBe("F-abcdef  2026\\u001b[2J  w  x  [open\\u001b[8m: see\\u001b[0m]\n");
    expect(out).not.toContain(esc);
  });
});

function entry(fields: Partial<FrictionEntry> & Pick<FrictionEntry, "id" | "at" | "what">): FrictionEntry {
  return { session: "s", workaround: "-", cause: "-", status: "open", detail: "-", ...fields };
}

describe("scorecard", () => {
  it("finds fixes that did not hold, and leaves unrelated entries alone", () => {
    const entries = [
      entry({ id: "F-aaaaaa", at: "2026-12-01 10:00", what: "gh pr checks hung waiting for the merge queue" }),
      entry({ id: "F-bbbbbb", at: "2026-12-02 10:00", what: "handles F-aaaaaa", status: "pr", handles: "F-aaaaaa" }),
      entry({ id: "F-cccccc", at: "2026-12-05 10:00", what: "gh pr checks hung waiting on merge queue again" }),
      entry({ id: "F-dddddd", at: "2026-12-06 10:00", what: "worktree clone failed", cause: "same as F-aaaaaa" }),
      entry({ id: "F-eeeeee", at: "2026-12-06 11:00", what: "the decision page was slow" }),
      entry({ id: "F-ffffff", at: "2026-12-01 09:00", what: "gh pr checks hung waiting for the merge queue" }),
      // The triage's own reopen is bookkeeping, not a new sighting.
      entry({ id: "F-gggggg", at: "2026-12-07 10:00", what: "reopens F-aaaaaa: gh pr checks hung waiting for the merge queue" }),
    ];
    expect(recurrences(entries).map((r) => [r.later.id, r.verdict])).toEqual([
      ["F-cccccc", "possibly recurred"],
      ["F-dddddd", "recurred"],
    ]);
  });

  it("measures time per stage for tickets merged in the period", () => {
    const t0 = Date.parse("2026-12-08T00:00:00Z");
    let n = 0;
    const ev = (type: KlyroEvent["type"], ticket: string, at: number): KlyroEvent => ({ id: (n += 1), type, track: "o/r#1", ticket, detail: "", at: new Date(at).toISOString() });
    const events = [
      ev("claimed", "o/r#2", t0),
      ev("pr-opened", "o/r#2", t0 + 2 * HOUR),
      ev("merge-needs-approval", "o/r#2", t0 + 3 * HOUR),
      ev("merged", "o/r#2", t0 + 5 * HOUR),
      ev("claimed", "o/r#3", t0),
      ev("merged", "o/r#3", t0 - DAY),
    ];
    expect(stageTimes(events, t0, t0 + DAY)).toEqual({ merged: 1, building: 2 * HOUR, review: HOUR, owner: 2 * HOUR });
  });

  it("writes a report once a week", async () => {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const friction = new FrictionLog({ stateDir, clock });
    await friction.add({ session: "w", what: "x", status: "open" });
    const deps = {
      registry: { list: async () => [] },
      events: { read: async () => [] },
      decisions: { list: async () => [] },
      friction,
      findings: { list: async () => [] },
      clock,
      stateDir,
      timeZone: "UTC",
    };
    const first = await writeScorecard(deps, { ifDue: true });
    expect(first.file).toBe(join(stateDir, "reports", "scorecard-2026-12-10.md"));
    expect(first.text).toContain("New entries: 1 (before: 0); waiting for triage now: 1.");
    clock.advance(5 * DAY);
    expect((await writeScorecard(deps, { ifDue: true })).skipped).toContain("last 7 days");
    clock.advance(2 * DAY);
    expect((await writeScorecard(deps, { ifDue: true })).file).toContain("scorecard-2026-12-17.md");
  });

  it("escapes control and bidi characters in friction text", async () => {
    const esc = String.fromCharCode(0x1b);
    const rlo = String.fromCharCode(0x202e);
    const what = `gh pr checks hung${esc}[2J${rlo}x`;
    const entries = [
      entry({ id: "F-aaaaaa", at: "2026-12-08 10:00", what }),
      entry({ id: "F-bbbbbb", at: "2026-12-08 11:00", what: "handles F-aaaaaa", status: "fixed", handles: "F-aaaaaa" }),
      entry({ id: "F-cccccc", at: `2026-12-09 10:00${esc}[2J`, what }),
    ];
    const stateDir = await tempDir();
    const { text = "" } = await writeScorecard({
      registry: { list: async () => [] },
      events: { read: async () => [] },
      decisions: { list: async () => [] },
      friction: { read: async () => entries },
      findings: { list: async () => [] },
      clock: new FakeClock(),
      stateDir,
      timeZone: "UTC",
    });
    expect(text.split("\n")).toContain(
      "- recurred: F-aaaaaa (gh pr checks hung\\u001b[2J\\u202ex) came back as F-cccccc on 2026-12-09 10:00\\u001b[2J (gh pr checks hung\\u001b[2J\\u202ex).",
    );
    expect(text).not.toContain(esc);
    expect(text).not.toContain(rlo);
    const notHeld = text.split("## Fixes that did not hold")[1]?.split("## ")[0] ?? "";
    expect(notHeld).not.toContain("None.");
  });

  describe("findings", () => {
    async function scorecard(findingsJson?: string) {
      const stateDir = await tempDir();
      const clock = new FakeClock();
      if (findingsJson !== undefined) await writeFile(findingsFile(stateDir), findingsJson);
      const empty = { list: async () => [] };
      const result = await writeScorecard({
        registry: empty,
        events: { read: async () => [] },
        decisions: empty,
        friction: { read: async () => [] },
        findings: new FindingStore({ stateDir, clock }),
        clock,
        stateDir,
        timeZone: "UTC",
      });
      return { stateDir, clock, text: result.text ?? "", written: result.file === undefined ? "" : await readFile(result.file, "utf8") };
    }
    const now = new FakeClock().now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const seen = (...ats: number[]) => ats.map((ms, i) => ({ at: ago(ms), session: `s${i}` }));
    const promoted = (fields: { at?: number; startedAt: number }) => ({
      track: "o/r#1",
      by: "owner",
      startedAt: ago(fields.startedAt),
      body: "b",
      bodyHash: "0".repeat(64),
      ...(fields.at !== undefined ? { at: ago(fields.at), issue: "o/r#9" } : {}),
    });
    const dismissed = (ms: number) => ({ at: ago(ms), by: "owner", reason: "r" });
    const finding = (n: number, rest: object) => ({ id: `N-00000${n}`, repo: "o/r", priority: "low", file: "a.ts", what: `thing ${n}`, ...rest });

    it("counts findings added, promoted, dismissed, fixed and expired in each period, and the open ones", async () => {
      const findings = [
        finding(1, { seen: seen(2 * DAY, DAY) }),
        finding(2, { seen: seen(10 * DAY, DAY) }),
        finding(3, { seen: seen(30 * DAY), promoted: promoted({ at: 3 * DAY, startedAt: 3 * DAY }) }),
        finding(4, { seen: seen(30 * DAY), dismissed: dismissed(3 * DAY) }),
        finding(5, { seen: seen(30 * DAY), promoted: promoted({ startedAt: 3 * DAY }) }),
        // Counted by promoted.at, not startedAt: only in the period before.
        finding(6, { seen: seen(30 * DAY), promoted: promoted({ at: 10 * DAY, startedAt: 3 * DAY }) }),
        // The start of this period is inclusive.
        finding(7, { seen: seen(30 * DAY), dismissed: dismissed(7 * DAY) }),
        finding(8, { seen: seen(40 * DAY), expired: { at: ago(2 * DAY), days: 30 } }),
        finding(9, { seen: seen(50 * DAY), expired: { at: ago(9 * DAY), days: 30 } }),
        ...[1, 2, 8].map((days, i) => finding(i, { id: `N-10000${i}`, seen: seen(40 * DAY), fixed: { ticket: "o/r#2", pr: "o/r#9", at: ago(days * DAY) } })),
        finding(3, { id: "N-100003", seen: seen(40 * DAY), taken: { ticket: "o/r#2", by: "m1", at: ago(DAY) } }),
      ];
      const { text, written } = await scorecard(JSON.stringify({ version: 1, findings }));
      const section = "## Findings\n\n- Added: 1 (before: 1); promoted: 1 (before: 1); dismissed: 2 (before: 0); fixed: 2 (before: 1); expired: 1 (before: 1); open now: 4.\n\n## Triage cost";
      expect(text).toContain(section);
      expect(written).toContain(section);
      expect(text.indexOf("## Fixes that did not hold")).toBeLessThan(text.indexOf("## Findings"));
    });

    it("counts a finding as added only by its first sighting", async () => {
      const { text } = await scorecard(JSON.stringify({ version: 1, findings: [finding(1, { seen: seen(20 * DAY, DAY) })] }));
      expect(text).toContain("- Added: 0 (before: 0); promoted: 0 (before: 0); dismissed: 0 (before: 0); fixed: 0 (before: 0); expired: 0 (before: 0); open now: 1.");
    });

    it("does not count a repeat by the same session as added", async () => {
      const { text } = await scorecard(JSON.stringify({ version: 1, findings: [finding(1, { seen: [{ at: ago(20 * DAY), session: "s0", last: ago(DAY) }] })] }));
      expect(text).toContain("- Added: 0 (before: 0); promoted: 0 (before: 0); dismissed: 0 (before: 0); fixed: 0 (before: 0); expired: 0 (before: 0); open now: 1.");
    });

    it("reports zeros with no findings.json", async () => {
      const { text } = await scorecard();
      expect(text).toContain("## Findings\n\n- Added: 0 (before: 0); promoted: 0 (before: 0); dismissed: 0 (before: 0); fixed: 0 (before: 0); expired: 0 (before: 0); open now: 0.\n");
    });

    it.each([
      ["invalid JSON", "SECRET-MARKER"],
      ["JSON that fails the schema", '{"version":1,"findings":[{"what":"SECRET-MARKER"}]}'],
    ])("still writes the scorecard when findings.json holds %s, without its text or path", async (_name, content) => {
      const { stateDir, text, written } = await scorecard(content);
      // The store's own error quotes the file and its path: the scorecard must not.
      await expect(new FindingStore({ stateDir, clock: new FakeClock() }).list({ all: true })).rejects.toThrow(stateDir);
      expect(written).toBe(text);
      expect(written).toContain("## Findings\n\n- findings.json cannot be read; `klyro finding list` says why.\n\n## Triage cost");
      expect(written).not.toContain("SECRET-MARKER");
      expect(written).not.toContain(stateDir);
    });
  });
});

describe("snapshots", () => {
  async function setup() {
    const paths = await tempPaths();
    const home = await tempDir();
    await mkdir(join(paths.stateDir, "decisions"), { recursive: true });
    await mkdir(join(paths.stateDir, "repos", "o-r"), { recursive: true });
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.stateDir, "decisions", "a.json"), "{}");
    await writeFile(join(paths.stateDir, "decisions", ".lock"), "123\n");
    await writeFile(join(paths.stateDir, "decisions", "o-r-1.lock"), "123\n");
    await writeFile(join(paths.stateDir, "repos", "o-r", "big"), "clone");
    await writeFile(join(paths.configDir, "config.json"), "{}");
    const clock = new FakeClock();
    const deps = { paths, config: parseConfig({ timeZone: "UTC" }), run: runProcess, clock, home };
    return { deps, dir: join(home, "klyro-snapshots"), clock };
  }

  it("archives the state and settings but not clones, once a day, keeping 14 days", async () => {
    const { deps, dir, clock } = await setup();
    const first = await takeSnapshot(deps, { ifDue: true });
    expect(first.file).toBe(join(dir, "klyro-snapshot-2026-12-10.tar.gz"));
    const listing = await runProcess("tar", ["-tzf", first.file ?? ""]);
    expect(listing.stdout.split("\n").filter(Boolean).sort()).toEqual(["config/config.json", "state/decisions/", "state/decisions/a.json"]);
    expect((await takeSnapshot(deps, { ifDue: true })).skipped).toContain("exists");

    await writeFile(join(dir, "klyro-snapshot-2026-11-25.tar.gz"), "");
    await writeFile(join(dir, "klyro-snapshot-2026-11-27.tar.gz"), "");
    await writeFile(join(dir, "notes.txt"), "");
    // Left by a run that died: removed once an hour old.
    await mkdir(join(dir, ".staging-99999"));
    await writeFile(join(dir, "klyro-snapshot-2026-12-09.tar.gz.tmp"), "");
    const old = new Date("2026-12-01T00:00:00Z");
    await utimes(join(dir, ".staging-99999"), old, old);
    await utimes(join(dir, "klyro-snapshot-2026-12-09.tar.gz.tmp"), old, old);
    clock.advance(DAY);
    expect([...(await takeSnapshot(deps, { ifDue: true })).removed].sort()).toEqual([
      ".staging-99999",
      "klyro-snapshot-2026-11-25.tar.gz",
      "klyro-snapshot-2026-11-27.tar.gz",
      "klyro-snapshot-2026-12-09.tar.gz.tmp",
    ]);
    expect((await readdir(dir)).sort()).toEqual(["klyro-snapshot-2026-12-10.tar.gz", "klyro-snapshot-2026-12-11.tar.gz", "notes.txt"]);
  });

  it("refuses a folder inside Klyro's own, and names days in the owner's time zone", async () => {
    const { deps } = await setup();
    const at = (dir: string) => snapshotDir({ ...deps, config: parseConfig({ snapshots: { dir } }) });
    await expect(at(join(deps.paths.stateDir, "snaps"))).rejects.toThrow("inside");
    // A link into the state folder is caught too, and so is a child named "..x".
    const link = join(deps.home, "snaps-link");
    await symlink(deps.paths.stateDir, link);
    await expect(at(join(link, "snaps"))).rejects.toThrow("inside");
    await expect(at(join(deps.paths.stateDir, "..x"))).rejects.toThrow("inside");
    await expect(at(join(deps.home, "snaps"))).resolves.toBe(join(deps.home, "snaps"));
    expect(localDate(Date.parse("2026-12-10T23:30:00Z"), "Europe/Sofia")).toBe("2026-12-11");
  });

  const TODAY = "klyro-snapshot-2026-12-10.tar.gz";

  async function put(stateDir: string, ...files: string[]) {
    for (const file of files) {
      await mkdir(dirname(join(stateDir, file)), { recursive: true });
      await writeFile(join(stateDir, file), "x");
    }
  }

  /** The archive's entries, one per line of `tar -t`. */
  async function entries(file: string | undefined): Promise<string[]> {
    const listing = await runProcess("tar", ["-tzf", file ?? ""]);
    expect(listing).toMatchObject({ code: 0, stderr: "" });
    return listing.stdout.split("\n").filter(Boolean);
  }

  /** Each value of `--exclude` but the fixed ones, for lock files and the egress proxy's session files. */
  function excludes(args: readonly string[]): string[] {
    return args.filter((arg, i) => args[i - 1] === "--exclude" && !arg.endsWith(".lock") && !EGRESS_FILE_PATTERNS.includes(arg));
  }

  /** The temporary archive and the staging folder a `tar` call names. */
  function ownPaths(args: readonly string[]): { tmp: string; staging: string } {
    return { tmp: args[args.indexOf("-czf") + 1] ?? "", staging: args[args.indexOf("-C") + 1] ?? "" };
  }

  /** The real `tar`, with its calls recorded. */
  function recordingRun() {
    const calls: { args: readonly string[]; options: RunOptions | undefined }[] = [];
    const run: Runner = (program, args, options) => {
      calls.push({ args, options });
      return runProcess(program, args, options);
    };
    return { run, calls };
  }

  it("leaves out copies of scanned repositories and managers' checkouts, and keeps what a manager wrote", async () => {
    const { deps } = await setup();
    await put(
      deps.paths.stateDir,
      "checked/o/r.git/HEAD",
      "managers/o/r/1/code-12/.git/HEAD",
      "managers/o/r/1/code-12/src/a.ts",
      "managers/o/r/1/current-state.md",
      "managers/o/r/1/code-notes.md",
      "managers/o/r/1/code-plan/a.md",
      "managers/o/r/1/notes/code-14/.git/HEAD",
      "managers/o/r/1/notes/b.md",
    );
    const listed = await entries((await takeSnapshot(deps)).file);
    expect(listed.filter((name) => /checked|code-12|code-14/.test(name))).toEqual([]);
    expect(listed.filter((name) => name.startsWith("state/managers/") && !name.endsWith("/")).sort()).toEqual([
      "state/managers/o/r/1/code-notes.md",
      "state/managers/o/r/1/code-plan/a.md",
      "state/managers/o/r/1/current-state.md",
      "state/managers/o/r/1/notes/b.md",
    ]);
  });

  it("leaves out the egress proxy's session files and their temporary files, and nothing beside them", async () => {
    const { deps } = await setup();
    const kept = [
      "egress.json",
      "managers/o/r/1/egress.json",
      "sessions/a/.egress.json.tmp",
      "sessions/a/egress.json.md",
      "sessions/a/launch.json",
      "sessions/a/my-egress.json",
    ];
    await put(deps.paths.stateDir, "sessions/a/egress.json", "sessions/a/.egress.json.0a1b2c3d4e5f.tmp", ...kept);
    const listed = await entries((await takeSnapshot(deps)).file);
    expect(listed.filter((name) => /egress|launch/.test(name)).sort()).toEqual(kept.map((name) => `state/${name}`));
  });

  it.each(["code-*", "code-?lan", "code-[p]lan", "code-a\\b", "code-x$"])("leaves out a checkout named %s and nothing beside it", async (name) => {
    const { deps } = await setup();
    await put(deps.paths.stateDir, `managers/o/r/1/${name}/.git/HEAD`, "managers/o/r/1/code-plan/a.md");
    const listed = await entries((await takeSnapshot(deps)).file);
    expect(listed.filter((entry) => entry.startsWith("state/managers/o/r/1/")).sort()).toEqual([
      "state/managers/o/r/1/",
      "state/managers/o/r/1/code-plan/",
      "state/managers/o/r/1/code-plan/a.md",
    ]);
  });

  it("stores a link in a manager's folder as a link, and does not look for checkouts behind one", async () => {
    const { deps } = await setup();
    const outside = await tempDir();
    await put(outside, "repo/.git/HEAD", "code-15/.git/HEAD");
    const manager = join(deps.paths.stateDir, "managers/o/r/1");
    await mkdir(manager, { recursive: true });
    await symlink(join(outside, "repo"), join(manager, "code-13"));
    await symlink(outside, join(manager, "out"));
    const { run, calls } = recordingRun();
    const { file } = await takeSnapshot({ ...deps, run });
    expect(calls.map((call) => excludes(call.args))).toEqual([[]]);
    const listing = await runProcess("tar", ["-tvzf", file ?? ""]);
    const lines = listing.stdout.split("\n").filter((line) => /code-1|\/out/.test(line));
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.startsWith("l"))).toBe(true);
  });

  it("does not look for checkouts behind a link in the place of managers/", async () => {
    const { deps } = await setup();
    const outside = await tempDir();
    await put(outside, "code-15/.git/HEAD");
    await symlink(outside, join(deps.paths.stateDir, "managers"));
    const { run, calls } = recordingRun();
    await takeSnapshot({ ...deps, run });
    expect(calls.map((call) => excludes(call.args))).toEqual([[]]);
  });

  // Root reads every folder, whatever its mode.
  it.skipIf(process.getuid?.() === 0)("starts tar without an exclude for a folder it cannot read", async () => {
    const { deps } = await setup();
    const closed = join(deps.paths.stateDir, "managers/o/r/1");
    await put(deps.paths.stateDir, "managers/o/r/1/code-12/.git/HEAD", "managers/o/r/2/code-13/.git/HEAD");
    await chmod(closed, 0o000);
    try {
      const { run, calls } = fakeRunner((_program, args) => {
        writeFileSync(ownPaths(args).tmp, "archive");
        return {};
      });
      await takeSnapshot({ ...deps, run });
      expect(calls.map((call) => excludes(call.args))).toEqual([["state/managers/o/r/2/code-13"]]);
    } finally {
      await chmod(closed, 0o700);
    }
  });

  it.each([1, 124])("leaves nothing of its own when tar exits with %i, and keeps today's archive", async (code) => {
    const { deps, dir } = await setup();
    const { run, calls } = fakeRunner((_program, args) => {
      writeFileSync(ownPaths(args).tmp, "half");
      return { code, stderr: "tar: stopped" };
    });
    await expect(takeSnapshot({ ...deps, run })).rejects.toThrow("tar failed: tar: stopped");
    expect(calls).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);

    await writeFile(join(dir, TODAY), "earlier");
    await expect(takeSnapshot({ ...deps, run })).rejects.toThrow("tar failed");
    expect(await readdir(dir)).toEqual([TODAY]);
    expect(await readFile(join(dir, TODAY), "utf8")).toBe("earlier");
  });

  it("removes its own temporary archive when the last rename fails", async () => {
    const { deps, dir } = await setup();
    // A folder in the archive's place refuses the rename.
    await mkdir(join(dir, TODAY), { recursive: true });
    await expect(takeSnapshot(deps)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([TODAY]);
  });

  it("lets two runs overlap, each with files of its own", async () => {
    const { deps, dir } = await setup();
    let started = 0;
    let bothStarted = () => {};
    const both = new Promise<void>((done) => {
      bothStarted = done;
    });
    const seen: string[] = [];
    const run: Runner = async (program, args, options) => {
      const own = ownPaths(args);
      seen.push(own.tmp, own.staging);
      if (++started === 2) bothStarted();
      await both;
      return runProcess(program, args, options);
    };
    const results = await Promise.all([takeSnapshot({ ...deps, run }), takeSnapshot({ ...deps, run })]);
    expect(results.map((result) => result.file)).toEqual([join(dir, TODAY), join(dir, TODAY)]);
    expect(new Set(seen).size).toBe(4);
    expect((await entries(join(dir, TODAY))).sort()).toEqual(["config/config.json", "state/decisions/", "state/decisions/a.json"]);
    expect(await readdir(dir)).toEqual([TODAY]);
  });

  it("gives tar 10 minutes", async () => {
    const { deps } = await setup();
    const { run, calls } = recordingRun();
    await takeSnapshot({ ...deps, run });
    expect(calls.map((call) => call.options?.timeoutMs)).toEqual([600_000]);
  });

  it("keeps the archive owner-only while tar writes it", async () => {
    const { deps } = await setup();
    const modes: number[] = [];
    const run: Runner = async (program, args, options) => {
      const result = await runProcess(program, args, options);
      modes.push(statSync(ownPaths(args).tmp).mode & 0o777);
      return result;
    };
    await takeSnapshot({ ...deps, run });
    expect(modes).toEqual([0o600]);
  });

  it("removes what a run that died left once it is over an hour old", async () => {
    const { deps, dir, clock } = await setup();
    const { run, calls } = recordingRun();
    await takeSnapshot({ ...deps, run });
    const { tmp, staging } = ownPaths(calls[0]?.args ?? []);
    const left = [basename(staging), basename(tmp)].sort();
    await mkdir(staging);
    await writeFile(tmp, "half");
    const age = async (ms: number) => {
      const at = new Date(clock.now() - ms);
      await utimes(staging, at, at);
      await utimes(tmp, at, at);
    };
    await age(HOUR - 60_000);
    expect((await takeSnapshot(deps)).removed).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual([...left, TODAY].sort());
    await age(HOUR + 60_000);
    expect([...(await takeSnapshot(deps)).removed].sort()).toEqual(left);
    expect(await readdir(dir)).toEqual([TODAY]);
  });

  it("warns in doctor when the newest snapshot is over 2 days old", async () => {
    const { deps, dir, clock } = await setup();
    await takeSnapshot(deps);
    const doctor = (now: number) =>
      runDoctor({ env: {}, paths: deps.paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0", home: deps.home, now }).then(
        (r) => r.find((c) => c.name === "snapshots"),
      );
    const file = join(dir, "klyro-snapshot-2026-12-10.tar.gz");
    await utimes(file, new Date(clock.now()), new Date(clock.now()));
    expect(await doctor(clock.now() + DAY)).toMatchObject({ status: "ok" });
    expect(await doctor(clock.now() + 3 * DAY)).toMatchObject({ status: "warn", detail: expect.stringContaining("3 days old") });
  });
});

describe("klyro daily", () => {
  it("takes the snapshot, starts the triage once a day when entries wait, and writes the weekly scorecard", async () => {
    const paths = await tempPaths();
    const snapshots = await tempDir();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", snapshots: { dir: snapshots } }));
    const claude = await tempDir();
    const tmux: string[][] = [];
    const runner = fakeRunner((program, args) => {
      if (program === "tmux") {
        tmux.push([...args]);
        return { code: args.includes("list-panes") || args.includes("list-sessions") ? 1 : 0, stderr: "no server running" };
      }
      return undefined;
    });
    let out = "";
    let failed = false;
    const program = () =>
      buildProgram({
        env: { CLAUDE_CONFIG_DIR: claude },
        paths,
        clock: new FakeClock(),
        run: (async (p, a, o) => (p === "tar" ? runProcess(p, a, o) : runner.run(p, a, o))) satisfies Runner,
        out: (t) => {
          out += t;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
      } satisfies BuildDeps);
    await mkdir(paths.stateDir, { recursive: true });
    await new FrictionLog({ stateDir: paths.stateDir, clock: new FakeClock() }).add({ session: "w", what: "x", status: "open" });

    await program().parseAsync(["node", "klyro", "daily"]);
    const lines = out.trim().split("\n");
    expect(lines[0]).toBe(`snapshot: wrote ${join(snapshots, "klyro-snapshot-2026-12-10.tar.gz")}`);
    expect(lines[1]).toBe("triage: started klyro-triage for 1 entry");
    expect(lines[2]).toMatch(/^scorecard: wrote .*scorecard-2026-12-10\.md$/);
    expect(lines[3]).toMatch(/^updates: /);
    expect(lines[4]).toBe("release reminder: off (releaseReminder.repo is not set)");
    expect(lines[5]).toBe("memory digest: no repo memory");
    expect(failed).toBe(false);
    expect(tmux.some((a) => a.includes("new-session") && a.includes("klyro-triage"))).toBe(true);

    out = "";
    await program().parseAsync(["node", "klyro", "daily"]);
    expect(out).toContain("snapshot: today's snapshot exists");
    expect(out).toContain("triage: already ran today");
    expect(out).toContain("scorecard: a scorecard from the last 7 days exists");
    expect(out).toContain("memory digest: already checked today");
  });
});

describe("owner-reported friction", () => {
  const HINT = "the triage is paused; run `klyro triage --resume` to start it";
  const MINUTE = 60_000;

  /** A CLI over one state folder, with a tmux whose only session is the triage, running while `tmux.live` is true. */
  async function setup(options: { selfImprovement?: Record<string, unknown>; env?: Record<string, string>; timeZone?: string } = {}) {
    const paths = await tempPaths();
    const snapshots = await tempDir();
    const configure = async (selfImprovement: Record<string, unknown>) =>
      writeFile(paths.configFile, JSON.stringify({ timeZone: options.timeZone ?? "UTC", snapshots: { dir: snapshots }, selfImprovement }));
    await mkdir(paths.configDir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await configure(options.selfImprovement ?? {});
    const clock = new FakeClock();
    /**
     * `screen` is what `list` captures and `styled` what the read right before a stop does ("fails": tmux refuses).
     * After a kill tmux lists the session for `lingers` more looks; `startFails` makes the next start fail.
     * `atSecondLook` runs at the read right before a stop, after what it captures was drawn.
     */
    const tmux = { live: false, starts: 0, kills: 0, screen: "", styled: "" as string, killError: "", lingers: 0, listFailsAfterKill: false, startFails: false, killed: false, atSecondLook: () => {} };
    /** What GitHub says of the owner's push access to selfImprovement.repo. */
    const github: { push: boolean | "fails" } = { push: true };
    const runner = fakeRunner((program, args) => {
      if (program === "gh" && args[0] === "api") return github.push === "fails" ? { code: 1, stderr: "HTTP 502" } : { stdout: `${github.push}\n` };
      // A snapshot step that failed each day would file a friction entry of its own.
      if (program === "tar") return { code: 0 };
      if (program !== "tmux") return undefined;
      if (args.includes("new-session")) {
        if (tmux.startFails) return { code: 1, stderr: "no space for a new pane" };
        tmux.live = true;
        tmux.killed = false;
        tmux.starts += 1;
      }
      if (args.includes("kill-session")) {
        tmux.kills += 1;
        if (tmux.killError !== "") return { code: 1, stderr: tmux.killError };
        tmux.killed = true;
      }
      if (args.includes("capture-pane")) {
        if (args.includes("-e")) tmux.atSecondLook();
        const screen = args.includes("-e") ? tmux.styled : tmux.screen;
        return screen === "fails" ? { code: 1, stderr: "secret pane text" } : { stdout: screen };
      }
      if (args.includes("list-panes") && tmux.killed && tmux.live) {
        if (tmux.listFailsAfterKill) return { code: 1, stderr: "server \u001b[31mlost" };
        if (tmux.lingers > 0) tmux.lingers -= 1;
        else tmux.live = false;
      }
      if (args.includes("list-panes")) return tmux.live ? { stdout: "klyro-triage|0||1\n" } : { code: 1, stderr: "no server running" };
      return { code: 0 };
    });
    const run = async (...args: string[]) => {
      let out = "";
      await buildProgram({
        env: { CLAUDE_CONFIG_DIR: paths.stateDir, ...options.env },
        paths,
        clock,
        run: runner.run,
        out: (t) => {
          out += t;
        },
        fail: () => {},
        interactive: async () => 0,
      } satisfies BuildDeps).parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const lines = async (file: string) =>
      (await readFile(join(paths.stateDir, file), "utf8").catch(() => "")).split("\n").filter(Boolean);
    const starts = async () => (await lines("triage-runs.jsonl")).map((l) => JSON.parse(l) as Record<string, unknown>);
    /** The triage line of one `klyro daily`. */
    const daily = async () => (await run("daily")).split("\n").find((l) => l.startsWith("triage: "));
    const log = new FrictionLog({ stateDir: paths.stateDir, clock });
    /** The day's ordinary start, its entry handled and its session ended, a minute ago. */
    const ranToday = async () => {
      const id = await log.add({ session: "w", what: "first", status: "open" });
      expect(await daily()).toBe("triage: started klyro-triage for 1 entry");
      tmux.live = false;
      await log.handle(id, "fixed", "done", "klyro-triage");
      clock.advance(MINUTE);
    };
    /** What the newest triage session was told when it started. */
    const prompt = () => runner.calls.filter((c) => c.args.includes("new-session")).at(-1)?.args.join(" ") ?? "";
    /** How many times Klyro asked GitHub through gh. */
    const ghCalls = () => runner.calls.filter((c) => c.program === "gh").length;
    const deps: ContextDeps = { env: { CLAUDE_CONFIG_DIR: paths.stateDir, ...options.env }, paths, clock, run: runner.run };
    return { paths, clock, tmux, github, ghCalls, run, lines, starts, daily, log, ranToday, configure, prompt, deps };
  }

  it("marks the entry in the log and the list, as the owner or as the session that filed it", async () => {
    const owner = await setup();
    const id = (await owner.run("friction", "add", "--what", "x", "--by-owner")).trim();
    expect(await owner.lines("friction.log")).toEqual([`${id} | 2026-12-10 12:00:00 | owner | x | - | - | open: - | owner`]);
    expect(await owner.run("friction", "list")).toContain("owner (owner)  x  [open]");

    const worker = await setup({ env: { KLYRO_SESSION: "klyro-worker-a" } });
    await worker.run("friction", "add", "--what", "x", "--by-owner", "--detail", "a | owner");
    const fields = (await worker.lines("friction.log"))[0]?.split(" | ");
    expect(fields?.[2]).toBe("klyro-worker-a");
    expect(fields?.slice(6)).toEqual(["open: a ¦ owner", "owner"]);
    expect(await worker.log.read()).toMatchObject([{ session: "klyro-worker-a", status: "open", detail: "a ¦ owner", byOwner: true }]);
  });

  it("lists a session name with control characters escaped", async () => {
    const [esc, bel] = [String.fromCharCode(0x1b), String.fromCharCode(0x07)];
    const k = await setup({ env: { KLYRO_SESSION: `w${esc}]0;t${bel}` } });
    await k.run("friction", "add", "--what", "x");
    const out = await k.run("friction", "list");
    expect(out).toContain("w\\u001b]0;t\\u0007  x  [open]");
    for (const char of [esc, bel]) expect(out).not.toContain(char);
  });

  it("reads 7-field lines as before, and skips an 8th field other than owner", async () => {
    const k = await setup();
    const plain = "F-aaaaaa | 2026-12-10 12:00:00 | w | hung | waited | no timeout | open: see log";
    await writeFile(
      join(k.paths.stateDir, "friction.log"),
      [plain, "F-bbbbbb | 2026-12-10 12:00:00 | w | b | - | - | open: - | admin", "F-cccccc | 2026-12-10 12:00:00 | w | c | - | - | open: - | owner | owner", ""].join("\n"),
    );
    const expected = { id: "F-aaaaaa", at: "2026-12-10 12:00:00", session: "w", what: "hung", workaround: "waited", cause: "no timeout", status: "open", detail: "see log" };
    expect(await k.log.read()).toStrictEqual([expected]);
    expect(await k.log.pending()).toStrictEqual([expected]);
  });

  it("refuses --by-owner with a status other than open, and writes nothing", async () => {
    const k = await setup();
    await k.run("friction", "add", "--what", "before");
    const before = await k.lines("friction.log");
    for (const status of ["handled", "fixed"]) {
      await expect(k.run("friction", "add", "--what", "x", "--by-owner", "--status", status)).rejects.toThrow("--by-owner entries are open");
    }
    expect(await k.lines("friction.log")).toEqual(before);
  });

  it("starts an ordinary triage when none ran today", async () => {
    const k = await setup();
    await k.run("friction", "add", "--what", "x", "--by-owner");
    expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry");
    expect(await k.starts()).toEqual([{ at: k.clock.now(), pending: 1, runtime: "claude-code" }]);
  });

  it.each([false, true])("tells the triage where Klyro's fixes go: issues, PRs, or PRs from a fork, whatever the old track key says (a track here: %s)", async (registered) => {
    // The key of a setting that is gone: it changes no prompt and leaves no note.
    const old = { repo: "o/klyro", track: "o/klyro#14", triageStopAfter: 0 };
    const k = await setup({ selfImprovement: old });
    if (registered) await new TrackRegistry(join(k.paths.configDir, "tracks.json")).add(parseTicketRef("o/klyro#14"), new Date(k.clock.now()));
    await k.log.add({ session: "w", what: "x", status: "open" });
    const again = async () => {
      k.tmux.live = false;
      return (await k.run("triage")).trim();
    };
    const STARTED = "triage: started klyro-triage for 1 entry";
    // The default opens issues only, and asks GitHub nothing.
    expect(await k.daily()).toBe(STARTED);
    expect(k.ghCalls()).toBe(0);
    expect(k.prompt()).toContain("Fixes to Klyro itself are issues in o/klyro: open one per cause with its evidence and the fix you propose, and open no PR.");
    expect(k.prompt()).not.toContain("quality gate");
    for (const fixes of ["issues", "prs"]) {
      await k.configure({ ...old, fixes, qualityGate: false });
      expect(await again()).toBe(STARTED);
      expect(k.prompt()).toContain(GATE_OFF);
    }
    await k.configure({ ...old, fixes: "prs" });
    expect(await again()).toBe(STARTED);
    expect(k.prompt()).toContain("Fixes to Klyro itself go to o/klyro as PRs.");
    expect(k.prompt()).not.toMatch(/ticket|o\/klyro#14/);
    // An owner who cannot push to Klyro's repo; when GitHub cannot say, the same: a fork always works, a push might not.
    for (const push of [false, "fails"] as const) {
      k.github.push = push;
      expect(await again()).toBe(STARTED);
      expect(k.prompt()).toContain("Fork it with `gh repo fork o/klyro --clone=false`, push your branch to the fork, and open the PR on o/klyro from it.");
      expect(k.prompt()).not.toMatch(/ticket|o\/klyro#14/);
    }
  });

  it.each([undefined, "Asia/Tokyo"])("forces a start only for an owner entry newer than the last one (TZ %s)", async (tz) => {
    const before = process.env.TZ;
    if (tz !== undefined) process.env.TZ = tz;
    try {
      const k = await setup();
      await k.log.add({ session: "w", what: "older", status: "open", byOwner: true });
      k.clock.advance(MINUTE + 400);
      expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry");
      k.tmux.live = false;
      expect(await k.daily()).toBe("triage: already ran today");
      // Later than the start, but within its second.
      k.clock.advance(300);
      await k.run("friction", "add", "--what", "same second", "--by-owner");
      expect(await k.daily()).toBe("triage: already ran today");
      for (const e of await k.log.pending()) await k.log.handle(e.id, "fixed", "done", "klyro-triage");

      k.clock.advance(1000);
      await k.run("friction", "add", "--what", "newer", "--by-owner");
      expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry, owner-reported");
      expect(await k.starts()).toEqual([expect.not.objectContaining({ forced: true }), { at: k.clock.now(), pending: 1, forced: true, runtime: "claude-code" }]);
      expect((await k.lines("triage-runs.jsonl")).at(-1)).toContain('"forced":true');
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("still forces a start after a newer run for pull requests", async () => {
    const k = await setup();
    await k.ranToday();
    await k.run("friction", "add", "--what", "x", "--by-owner");
    k.clock.advance(MINUTE);
    await recordTriageStartForPulls(k.paths.stateDir, { at: k.clock.now(), runtime: "claude-code", pulls: 1 });
    expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry, owner-reported");
  });

  describe("names the triage's pull requests in the daily prompt", () => {
    const at = "2026-12-10T11:00:00.000Z";
    const entry = (n: number, extra: object = {}) => ({ change: `o/K#${n}`, head: "a".repeat(40), causes: { checks: at, conflict: at }, ...extra });
    const prompted = async (text: string) => {
      const k = await setup();
      const file = join(k.paths.stateDir, "triage-trouble.json");
      await writeFile(file, text);
      await k.log.add({ session: "w", what: "x", status: "open" });
      expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry");
      expect(await readFile(file, "utf8")).toBe(text);
      return k.prompt();
    };
    const file = (...changes: object[]) => JSON.stringify({ version: 1, changes });

    it("each one a cause stands on, with no count, and changes nothing", async () => {
      const text = await prompted(file(entry(7, { notices: 4 }), entry(8, { causes: {}, notices: 1 }), entry(9, { notices: 5 }), entry(10, { causes: { changes: at } })));
      expect(text).toContain("pull-request.md");
      expect(text).toContain("o/K#7 on aaaaaaa: its checks failed; it conflicts with its base branch\no/K#10 on aaaaaaa: changes are asked for");
      for (const other of ["o/K#8", "o/K#9", "notice "]) expect(text).not.toContain(other);
    });

    it.each([
      ["none stands", file(entry(8, { causes: {} }))],
      ["all were told 5 times", file(entry(9, { notices: 5 }))],
      ["the record cannot be read", "{"],
    ])("none when %s", async (_what, text) => {
      expect(await prompted(text)).not.toContain("pull-request.md");
    });
  });

  it("keeps a plain entry waiting until tomorrow", async () => {
    const k = await setup();
    await k.ranToday();
    await k.run("friction", "add", "--what", "x");
    expect(await k.daily()).toBe("triage: already ran today");
  });

  it("forces at most 3 starts a day, and never caps or marks `klyro triage`", async () => {
    const k = await setup({ selfImprovement: { triageStopAfter: 0 } });
    await k.ranToday();
    for (let i = 1; i <= 3; i++) {
      await k.run("friction", "add", "--what", `gripe ${i}`, "--by-owner");
      expect(await k.daily()).toContain("owner-reported");
      k.tmux.live = false;
      k.clock.advance(MINUTE);
    }
    await k.run("friction", "add", "--what", "gripe 4", "--by-owner");
    expect(await k.daily()).toBe("triage: already ran today");
    expect(k.tmux.starts).toBe(4);

    expect(await k.run("triage")).toBe("triage: started klyro-triage for 4 entries\n");
    expect((await k.starts()).map((s) => s.forced)).toEqual([undefined, true, true, true, undefined]);
  });

  it("forces a start when today's was never recorded", async () => {
    const k = await setup();
    await writeFile(join(k.paths.stateDir, "triage.last"), "2026-12-10\n");
    await writeFile(join(k.paths.stateDir, "triage-runs.jsonl"), "");
    await k.run("friction", "add", "--what", "x", "--by-owner");
    expect(await k.daily()).toBe("triage: started klyro-triage for 1 entry, owner-reported");
  });

  it("stays paused by the stop rule, and says how to resume", async () => {
    const k = await setup({ selfImprovement: { triageStopAfter: 1 } });
    await k.log.add({ session: "w", what: "never handled", status: "open" });
    await k.daily();
    k.tmux.live = false;
    k.clock.advance(MINUTE);
    expect(await k.run("friction", "add", "--what", "x", "--by-owner")).toMatch(new RegExp(`^F-[0-9a-f]{6}\\n${HINT}\\n$`));
    expect(await k.run("friction", "add", "--what", "plain")).toMatch(/^F-[0-9a-f]{6}\n$/);
    expect(await k.daily()).toMatch(/^triage: paused: /);
    expect(k.tmux.starts).toBe(1);
  });

  it("answers the same hint to the MCP server's friction_add", async () => {
    const k = await setup({ selfImprovement: { triageStopAfter: 1 } });
    await k.log.add({ session: "w", what: "never handled", status: "open" });
    await k.daily();
    k.tmux.live = false;
    k.clock.advance(MINUTE);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ ...mcpServices(k.deps), ...mcpWriteServices(k.deps) }).connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    const owned = await client.callTool({ name: "friction_add", arguments: { what: "x", byOwner: true } });
    expect(owned.structuredContent).toEqual({ id: expect.stringMatching(/^F-[0-9a-f]{6}$/), hint: HINT });
    const plain = await client.callTool({ name: "friction_add", arguments: { what: "plain" } });
    expect(plain.structuredContent).toMatchObject({ hint: null });
  });

  it("starts nothing and prints only the id while self-improvement is off", async () => {
    const k = await setup();
    await k.ranToday();
    const add = () => k.run("friction", "add", "--what", "x", "--by-owner");
    // An idle run: the stop rule pauses the triage, so only the switch keeps the hint back.
    await recordTriageStart(k.paths.stateDir, k.clock.now(), 1);
    k.clock.advance(MINUTE);
    await k.configure({ triageStopAfter: 1 });
    expect(await add()).toContain(HINT);
    await k.configure({ enabled: false, triageStopAfter: 1 });
    expect(await add()).toMatch(/^F-[0-9a-f]{6}\n$/);
    expect(await k.daily()).toBe("triage: selfImprovement.enabled is off");
    expect(k.tmux.starts).toBe(1);
  });

  it("starts nothing and prints only the id while a triage runs, even when the stop rule pauses it", async () => {
    const k = await setup();
    await k.ranToday();
    k.tmux.live = true;
    const add = () => k.run("friction", "add", "--what", "x", "--by-owner");
    expect(await add()).toMatch(/^F-[0-9a-f]{6}\n$/);
    expect(await k.daily()).toBe("triage: klyro-triage is still running: it is working. Look at it first; `klyro session stop klyro-triage` ends it");
    expect(await k.starts()).toHaveLength(1);

    // Two later idle runs, the newest still working: the stop rule counts the one before it.
    await k.configure({ triageStopAfter: 1 });
    for (const at of [1, 2]) await recordTriageStart(k.paths.stateDir, k.clock.now() + at, 1);
    expect(await add()).toMatch(/^F-[0-9a-f]{6}\n$/);
    k.tmux.live = false;
    expect(await add()).toContain(HINT);
  });

  it("still reports the entry when the hint cannot be worked out", async () => {
    const k = await setup();
    await writeFile(k.paths.configFile, "not json");
    expect(await k.run("friction", "add", "--what", "x", "--by-owner")).toMatch(/^F-[0-9a-f]{6}\n$/);
    expect(await k.lines("friction.log")).toHaveLength(1);
  });

  describe("a triage session that is still there", () => {
    const STARTED = "triage: started klyro-triage for 1 entry";
    const STOP = "`klyro session stop klyro-triage`";
    const PERMISSION = "Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel";
    type Kit = Awaited<ReturnType<typeof setup>>;

    /** A transcript line at `at`, and a file of them whose modification time is the last one's. */
    const work = (at: number, extra: object = {}) => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: [] }, ...extra });
    async function transcript(file: string, at: number, ...lines: string[]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${[...lines, work(at)].join("\n")}\n`);
      await utimes(file, new Date(at), new Date(at));
    }
    const main = (k: Kit) => join(k.paths.stateDir, "projects", "triage", "s1.jsonl");
    const helper = (k: Kit) => join(k.paths.stateDir, "projects", "triage", "s1", "subagents", "agent-1.jsonl");
    const record = (k: Kit, event: string, at: number, extra: object = {}) =>
      writeFile(activityFile(k.paths.stateDir, "klyro-triage"), JSON.stringify({ event, at: new Date(at).toISOString(), transcriptPath: main(k), ...extra }));
    /** The session's turn ended `ago` before now, with an empty input box. */
    async function ended(k: Kit, ago = 2 * HOUR) {
      const at = k.clock.now() - ago;
      await transcript(main(k), at);
      await record(k, "stop", at);
      k.tmux.screen = k.tmux.styled = EMPTY_SCREEN;
    }
    const held = async (k: Kit) => JSON.parse(await readFile(triageHeldFile(k.paths.stateDir), "utf8").catch(() => "null")) as Record<string, string> | null;
    const registry = (k: Kit) => new SessionRegistry(join(k.paths.stateDir, "sessions.json"));
    const inRegistry = async (k: Kit) => (await registry(k).list()).map((r) => r.name);

    /** A day after a start whose session finished, with its entry still waiting. */
    async function nextDay(selfImprovement: Record<string, unknown> = {}) {
      const k = await setup({ selfImprovement });
      // The same screen from the first look on: one that changed would be a sign of life.
      k.tmux.screen = EMPTY_SCREEN;
      await k.log.add({ session: "w", what: "first", status: "open" });
      expect(await k.daily()).toContain(STARTED);
      k.clock.advance(DAY);
      await ended(k);
      return k;
    }

    it("is replaced once it has finished, once a day, and its folder stays", async () => {
      const k = await nextDay();
      const clone = join(k.paths.stateDir, "triage", "klyro");
      await mkdir(clone, { recursive: true });
      const git = async (...args: string[]) => (await runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: clone })).stdout;
      await git("init", "-q", "-b", "main");
      await git("commit", "-q", "--allow-empty", "-m", "base");
      await git("switch", "-q", "-c", "unpushed");
      await git("commit", "-q", "--allow-empty", "-m", "work");
      await writeFile(join(clone, "draft.md"), "not committed");
      const state = async () => [await git("log", "--all", "--format=%H %D %s"), await git("status", "--porcelain"), await readFile(join(clone, "draft.md"), "utf8")];
      const before = await state();
      expect(before[0]).toContain("unpushed");

      expect(await k.daily()).toBe(`${STARTED}; stopped the finished one`);
      expect(k.tmux).toMatchObject({ kills: 1, starts: 2 });
      expect(await k.starts()).toHaveLength(2);
      expect(await k.lines("triage.last")).toEqual(["2026-12-11"]);
      expect(await state()).toEqual(before);
      expect(await held(k)).toBeNull();

      await ended(k);
      expect(await k.daily()).toBe("triage: already ran today");
      expect(k.tmux).toMatchObject({ kills: 1, starts: 2 });
    });

    it("is replaced by `klyro triage` too, with no note on the old track key", async () => {
      const k = await nextDay({ repo: "o/klyro", track: "o/klyro#14", fixes: "prs" });
      expect(await k.run("triage")).toBe(`${STARTED}; stopped the finished one\n`);
    });

    it("is replaced on the same day for an owner-reported entry, at most 3 times", async () => {
      const k = await setup({ selfImprovement: { triageStopAfter: 0 } });
      await k.log.add({ session: "w", what: "first", status: "open" });
      expect(await k.daily()).toBe(STARTED);
      for (let i = 1; i <= 4; i++) {
        k.clock.advance(2 * HOUR);
        await ended(k, 61 * MINUTE);
        await k.run("friction", "add", "--what", `gripe ${i}`, "--by-owner");
        expect(await k.daily()).toBe(i <= 3 ? `triage: started klyro-triage for ${i + 1} entries, owner-reported; stopped the finished one` : "triage: already ran today");
      }
      expect(k.tmux).toMatchObject({ kills: 3, starts: 4 });
    });

    it("is left alone while nothing waits", async () => {
      const k = await nextDay();
      for (const e of await k.log.pending()) await k.log.handle(e.id, "fixed", "done", "klyro-triage");
      expect(await k.daily()).toBe("triage: nothing waits in the friction log");
      expect(k.tmux.kills).toBe(0);
    });

    it("stays stopped when its own run makes the stop rule pause the triage", async () => {
      const k = await nextDay({ triageStopAfter: 1 });
      expect(await k.daily()).toMatch(/^triage: stopped the finished klyro-triage; paused: the last 1 runs fixed nothing/);
      expect(k.tmux).toMatchObject({ kills: 1, starts: 1, live: false });
      expect(await inRegistry(k)).toEqual([]);
      expect(await k.daily()).toMatch(/^triage: paused: /);
    });

    const failure = (k: Kit, extra: object = {}) => record(k, "stop-failure", k.clock.now() - MINUTE, { error: "overloaded", retries: 1, ...extra });
    const soon = (k: Kit) => new Date(k.clock.now() + MINUTE).toISOString();
    it.each<[string, string, string, (k: Kit) => unknown]>([
      ["working", "working", "it is working", (k) => record(k, "prompt", k.clock.now() - MINUTE)],
      ["quiet", "quiet", "its turn has not ended, and it has gone quiet", (k) => record(k, "prompt", k.clock.now() - 90 * MINUTE)],
      ["retrying", "retrying", "it retries after an API error", (k) => failure(k, { retryAt: soon(k) })],
      ["stalled", "stalled", "it is stalled on an API error", (k) => failure(k)],
      ["waiting-input", "waiting-input", "it waits on a question", (k) => record(k, "notification", k.clock.now() - 90 * MINUTE, { notificationType: "input", message: "secret question" })],
      ["waiting-manager", "waiting-manager", "it waits on a manager", (k) => record(k, "worker-ask", k.clock.now() - 90 * MINUTE)],
      ["waiting-permission", "waiting-permission", "it waits on a permission prompt", (k) => (k.tmux.screen = k.tmux.styled = PERMISSION)],
      ["needs-trust", "needs-trust", "it waits on the folder-trust prompt", (k) => (k.tmux.screen = k.tmux.styled = "Do you trust the files in this folder?")],
      ["a helper agent at work after the turn ended", "working", "it is working", (k) => transcript(helper(k), k.clock.now() - MINUTE)],
      ["idle for 59 minutes", "idle-recently", "its turn ended less than 60 minutes ago", (k) => ended(k, 59 * MINUTE)],
      ["no activity record", "quiet", "its turn has not ended, and it has gone quiet", (k) => rm(activityFile(k.paths.stateDir, "klyro-triage"))],
      ["no transcript path", "activity-unreadable", "its activity cannot be read", (k) => record(k, "stop", k.clock.now() - 2 * HOUR, { transcriptPath: undefined })],
      ["no transcript that can be read", "activity-unreadable", "its activity cannot be read", (k) => rm(main(k))],
      ["a background shell open for 5 hours", "background-shell", "a background shell it started is still open", (k) =>
        transcript(main(k), k.clock.now() - 2 * HOUR, work(k.clock.now() - 5 * HOUR, { toolUseResult: { backgroundTaskId: "b1" } }))],
      ["a shell count that cannot be read", "shells-unreadable", "its background shells cannot be read", async (k) => {
        await transcript(helper(k), k.clock.now() - 2 * HOUR);
        await rm(main(k));
      }],
      ["a menu drawn since the first look", "menu", "its screen shows a menu or prompt", (k) => (k.tmux.styled = PERMISSION)],
      ["a menu in the input box", "menu", "its screen shows a menu or prompt", (k) => (k.tmux.styled = MENU_SCREEN)],
      ["text typed in the input box", "typed-text", "its input box holds text that was not sent", (k) => (k.tmux.styled = TYPED_SCREEN)],
      ["no input box", "no-input-box", "its screen shows no input box", (k) => (k.tmux.screen = k.tmux.styled = "secret text\n")],
      ["a screen that cannot be captured", "screen-unreadable", "its screen cannot be read", (k) => (k.tmux.screen = k.tmux.styled = "fails")],
    ])("holds the start back: %s", async (_name, reason, words, change) => {
      const k = await nextDay();
      const startedAt = (await registry(k).get("klyro-triage"))?.startedAt;
      await change(k);
      expect(await k.daily()).toBe(`triage: klyro-triage is still running: ${words}. Look at it first; ${STOP} ends it`);
      expect(k.tmux).toMatchObject({ kills: 0, starts: 1 });
      expect(await k.starts()).toHaveLength(1);
      expect(await held(k)).toEqual({ since: new Date(k.clock.now()).toISOString(), startedAt, reason });
    });

    it.each<[string, string, (k: Kit, now: string) => void]>([
      ["a message starts a turn", "it is working", (k, now) =>
        writeFileSync(activityFile(k.paths.stateDir, "klyro-triage"), JSON.stringify({ event: "prompt", at: now, transcriptPath: main(k) }))],
      ["a turn starts and ends", "its turn ended less than 60 minutes ago", (k, now) =>
        writeFileSync(activityFile(k.paths.stateDir, "klyro-triage"), JSON.stringify({ event: "stop", at: now, transcriptPath: main(k) }))],
      ["its transcript records work", "it is working", (k, now) => appendFileSync(main(k), `${work(Date.parse(now))}\n`)],
    ])("holds when %s after the first look, with the input box empty again", async (_name, words, change) => {
      const k = await nextDay();
      k.tmux.atSecondLook = () => change(k, new Date(k.clock.now()).toISOString());
      expect(await k.daily()).toBe(`triage: klyro-triage is still running: ${words}. Look at it first; ${STOP} ends it`);
      expect(k.tmux).toMatchObject({ kills: 0, starts: 1 });
    });

    it("is never stopped under a role other than triage", async () => {
      const k = await nextDay();
      const kept = await registry(k).get("klyro-triage");
      if (kept === undefined) throw new Error("no record");
      await registry(k).put({ ...kept, role: "manager" });
      await expect(k.run("triage")).rejects.toThrow("klyro-triage is already running");
      expect(k.tmux.kills).toBe(0);
    });

    it("may stay listed for one more look after the kill", async () => {
      const k = await nextDay();
      k.tmux.lingers = 1;
      expect(await k.daily()).toBe(`${STARTED}; stopped the finished one`);
    });

    it.each<[string, (k: Kit) => void, string]>([
      ["tmux refuses the kill", (k) => (k.tmux.killError = "bad \u001b[31mthing"), "tmux could not stop klyro-triage: bad \\u001b[31mthing"],
      ["tmux cannot be asked after it", (k) => (k.tmux.listFailsAfterKill = true), "tmux could not list sessions: server \\u001b[31mlost"],
      ["tmux still lists it after the wait", (k) => (k.tmux.lingers = 1000), "tmux still lists it 5 s after the kill"],
    ])("starts nothing when %s, and the next run tries again", async (_name, fail, why) => {
      const k = await nextDay();
      const runs = await k.lines("triage-runs.jsonl");
      fail(k);
      expect(await k.daily()).toBe(`triage: the finished klyro-triage could not be stopped: ${why}. The next run tries again, or run ${STOP}`);
      expect(k.tmux.starts).toBe(1);
      expect(await k.lines("triage-runs.jsonl")).toEqual(runs);
      expect(await k.lines("triage.last")).toEqual(["2026-12-10"]);
      expect(await inRegistry(k)).toEqual(["klyro-triage"]);
      expect(await readFile(activityFile(k.paths.stateDir, "klyro-triage"), "utf8")).toContain("stop");
      expect((await held(k))?.reason).toBe("not-stopped");
      expect(JSON.stringify(await held(k))).not.toContain("tmux");

      Object.assign(k.tmux, { killError: "", listFailsAfterKill: false, lingers: 0, killed: false });
      expect(await k.daily()).toBe(`${STARTED}; stopped the finished one`);
      expect(await held(k)).toBeNull();
    });

    it("still counts as stopped when only its record cannot be removed", async () => {
      const k = await nextDay({ triageStopAfter: 1 });
      const remove = vi.spyOn(SessionRegistry.prototype, "remove").mockRejectedValue(new Error("secret path"));
      try {
        const line = await k.daily();
        expect(line).toMatch(/^triage: stopped the finished klyro-triage; paused: /);
        expect(line).toMatch(/; the record of the stopped session could not be removed$/);
      } finally {
        remove.mockRestore();
      }
      expect(k.tmux).toMatchObject({ kills: 1, live: false });
      expect(await held(k)).toBeNull();
      await k.configure({});
      expect(await k.daily()).toBe(STARTED);
    });

    it("leaves the next run to start one when the stop worked and the start failed", async () => {
      const k = await nextDay();
      k.tmux.startFails = true;
      expect(await k.run("daily")).toContain("failed: tmux could not start klyro-triage");
      expect(await k.lines("triage.last")).toEqual(["2026-12-10"]);
      expect(await k.starts()).toHaveLength(1);
      k.tmux.startFails = false;
      expect(await k.daily()).toBe(STARTED);
    });

    it("keeps when the hold began while the same session holds, and forgets it on any other outcome", async () => {
      const k = await nextDay();
      const since = new Date(k.clock.now()).toISOString();
      const hold = async () => {
        await record(k, "prompt", k.clock.now());
        expect(await k.daily()).toContain("is still running");
      };
      await hold();
      k.clock.advance(HOUR);
      k.tmux.styled = TYPED_SCREEN;
      await ended(k);
      k.tmux.styled = TYPED_SCREEN;
      expect(await k.daily()).toContain("not sent");
      expect(await held(k)).toMatchObject({ since, reason: "typed-text" });

      // Another session's hold, and one from the future, start over.
      for (const other of [{ startedAt: "2026-12-01T00:00:00.000Z" }, { since: "2027-01-01T00:00:00.000Z" }]) {
        await writeFile(triageHeldFile(k.paths.stateDir), JSON.stringify({ ...(await held(k)), since, ...other }));
        await hold();
        expect((await held(k))?.since).toBe(new Date(k.clock.now()).toISOString());
      }

      await k.configure({ enabled: false });
      expect(await k.daily()).toBe("triage: selfImprovement.enabled is off");
      expect(await held(k)).toBeNull();
      await k.configure({});
      await hold();
      await writeFile(join(k.paths.stateDir, "triage.last"), "2026-12-11\n");
      expect(await k.daily()).toBe("triage: already ran today");
      expect(await held(k)).toBeNull();
      await writeFile(join(k.paths.stateDir, "triage.last"), "");
      await hold();
      for (const e of await k.log.pending()) await k.log.handle(e.id, "fixed", "done", "klyro-triage");
      expect(await k.daily()).toBe("triage: nothing waits in the friction log");
      expect(await held(k)).toBeNull();
    });

    it("says when another run keeps the hold's lock, changes nothing without it, and starts all the same", async () => {
      const k = await nextDay();
      k.tmux.styled = TYPED_SCREEN;
      await k.daily();
      const before = await held(k);
      const lock = join(k.paths.stateDir, "triage-held.lock");
      // Held by a live process: this one.
      await writeFile(lock, `${process.pid}\n`);
      k.tmux.styled = PERMISSION;
      expect(await k.daily()).toMatch(/ends it; triage-held\.json could not be written \(another klyro holds its lock\)$/);
      expect(await held(k)).toEqual(before);
      k.tmux.styled = EMPTY_SCREEN;
      expect(await k.daily()).toMatch(/^triage: started .*; triage-held\.json could not be removed \(another klyro holds its lock\)$/);
      expect(await held(k)).toEqual(before);
      await rm(lock);
      expect(await k.daily()).toBe("triage: already ran today");
      expect(await held(k)).toBeNull();
    });

    it("says when the hold cannot be written or removed, and starts all the same", async () => {
      const k = await nextDay();
      // A folder in the file's place refuses both.
      await mkdir(join(triageHeldFile(k.paths.stateDir), "x"), { recursive: true });
      k.tmux.styled = TYPED_SCREEN;
      expect(await k.daily()).toMatch(/ends it; triage-held\.json could not be written \([A-Z]+\)$/);
      k.tmux.styled = EMPTY_SCREEN;
      expect(await k.daily()).toMatch(/; stopped the finished one; triage-held\.json could not be removed \([A-Z_]+\)$/);
      expect(await k.starts()).toHaveLength(2);
      expect(await k.lines("triage.last")).toEqual(["2026-12-11"]);
    });
  });
});
