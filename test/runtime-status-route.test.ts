import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import type { PasskeyStore } from "../src/decisions/passkey.js";
import type { RunResult } from "../src/exec.js";
import type { KlyroPaths } from "../src/paths.js";
import type { AdminService } from "../src/web/admin.js";
import { runtimesViewSchema } from "../src/web/schemas-admin.js";
import { RUNTIME_STATES, runtimeBadge } from "../src/web/shared-runtime-status.js";
import type { WebViews } from "../src/web/views.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** What `GET /admin/runtimes` answers, without a port. Every program here is made up; the route itself is in admin.test.ts and remote-full.test.ts. */

const EMAIL = "owner@example.com";
const ALL = { timeZone: "UTC", runtimes: { cx: { kind: "codex", command: "cx-cli" }, flint: { kind: "local-pi", local: { server: "rec", model: "flint" } } } };
const REC = { ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 4096, account: EMAIL };
/** Each also prints an email. */
const GOOD: Readonly<Record<string, string>> = {
  "claude --version": "2.1.350 (Claude Code)",
  "claude auth status --json": JSON.stringify({ loggedIn: true, email: EMAIL }),
  "cx-cli --version": "codex-cli 0.180.0",
  "cx-cli login status": `Logged in as ${EMAIL}`,
  "rec status": JSON.stringify(REC),
};

let paths: KlyroPaths;
let clock: FakeClock;
let lines: string[];
let answers: Record<string, string | Error>;
/** Holds every program back until it settles. */
let gate: Promise<void> | undefined;
let admin: AdminService;

beforeEach(async () => {
  paths = await tempPaths();
  clock = new FakeClock();
  lines = [];
  answers = { ...GOOD };
  gate = undefined;
  await configure(ALL);
  const run = async (name: string, args: readonly string[]): Promise<RunResult> => {
    const line = [name, ...args].join(" ");
    lines.push(line);
    const answer = answers[line];
    await gate;
    if (answer instanceof Error) throw answer;
    return answer === undefined ? { code: 127, stdout: "", stderr: `not found for ${EMAIL}` } : { code: 0, stdout: answer, stderr: EMAIL };
  };
  admin = createAdminService({ env: {}, paths, clock, run }, {} as WebViews, {} as PasskeyStore);
});

async function configure(config: unknown): Promise<void> {
  await mkdir(dirname(paths.configFile), { recursive: true });
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
}

/** Holds the programs back; the answer lets them go. */
function hold(): () => void {
  let release = () => {};
  gate = new Promise((resolve) => {
    release = () => resolve();
  });
  return () => {
    gate = undefined;
    release();
  };
}
const starts = (line: string) => lines.filter((l) => l === line).length;
const started = (line: string, times: number) => vi.waitFor(() => expect(starts(line)).toBe(times));
const CLAUDE = "claude --version";

describe("the runtimes' status for the page", () => {
  it("has a row for every configured runtime, claude-code first, also for one nothing uses", async () => {
    const { runtimes } = runtimesViewSchema.parse(await admin.runtimes(false));
    expect(runtimes.map((r) => [r.id, r.state, r.version, r.used, r.signIn])).toEqual([
      ["claude-code", "ok", "2.1.350", true, "yes"],
      ["cx", "ok", "0.180.0", false, "yes"],
      ["flint", "ok", null, false, "none"],
    ]);
  });

  it.each([false, true])("starts each program once for two reads at once (refresh %s)", async (refresh) => {
    const release = hold();
    const reads = [admin.runtimes(refresh), admin.runtimes(refresh)];
    await started(CLAUDE, 1);
    release();
    const [one, two] = await Promise.all(reads);
    expect(one).toEqual(two);
    for (const line of Object.keys(GOOD)) expect(starts(line), line).toBe(1);
  });

  it("starts its own forced check beside an unforced one, which a later unforced read shares", async () => {
    const release = hold();
    const first = admin.runtimes(false);
    await started(CLAUDE, 1);
    const forced = admin.runtimes(true);
    await started(CLAUDE, 2);
    const later = [admin.runtimes(false), admin.runtimes(true)];
    release();
    const [, own, ...shared] = await Promise.all([first, forced, ...later]);
    expect(starts(CLAUDE)).toBe(2);
    for (const answer of shared) expect(answer.runtimes).toBe(own.runtimes);
  });

  it("shares no check that started before the config changed", async () => {
    const release = hold();
    const before = admin.runtimes(false);
    await started(CLAUDE, 1);
    await configure({ ...ALL, runtimes: { ...ALL.runtimes, late: { kind: "codex", command: "late-cli" } } });
    const after = admin.runtimes(false);
    await started("late-cli --version", 1);
    release();
    expect((await before).runtimes.map((r) => r.id)).toEqual(["claude-code", "cx", "flint"]);
    expect((await after).runtimes.map((r) => r.id)).toEqual(["claude-code", "cx", "flint", "late"]);
  });

  it("starts a program again for a refresh although an ok answer is kept, and not without one", async () => {
    await admin.runtimes(false);
    await admin.runtimes(false);
    expect(starts(CLAUDE)).toBe(1);
    await admin.runtimes(true);
    expect(starts(CLAUDE)).toBe(2);
  });

  it("checks again after a check that failed", async () => {
    await configure("{ nope");
    await expect(admin.runtimes(false)).rejects.toThrow();
    expect(lines).toEqual([]);
    await configure(ALL);
    expect((await admin.runtimes(false)).runtimes).toHaveLength(3);
  });

  it("keeps an email a program prints, or a probe's error holds, out of the answer and every file", async () => {
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const logged = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    answers["cx-cli --version"] = new Error(`spawn failed for ${EMAIL}`);
    const texts = [JSON.stringify(await admin.runtimes(false)), JSON.stringify(await admin.runtimes(true))];
    texts.push(JSON.stringify([said, ...logged].map((spy) => spy.mock.calls)));
    vi.restoreAllMocks();
    expect(JSON.parse(texts[0] ?? "").runtimes[1]).toMatchObject({ id: "cx", state: "failed" });
    for (const folder of [paths.cacheDir, paths.stateDir]) {
      for (const file of await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])) {
        if (file.isFile()) texts.push(await readFile(join(file.parentPath, file.name), "utf8"));
      }
    }
    // The answers, the log and at least the kept probes.
    expect(texts.length).toBeGreaterThan(3);
    for (const text of texts) expect(text).not.toContain(EMAIL);
  });
});

describe("the badge of a state", () => {
  it("has words for each, and no alarm in the tone of a runtime nothing uses", () => {
    for (const state of RUNTIME_STATES) {
      const used = runtimeBadge({ state, used: true });
      expect(runtimeBadge({ state, used: false })).toEqual({ words: used.words, tone: "neutral" });
    }
  });
});
