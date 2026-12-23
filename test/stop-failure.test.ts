import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { awayFile } from "../src/away.js";
import { buildProgram } from "../src/cli.js";
import { FAST_HOOKS, runFastHook } from "../src/plugin/fast-hooks.js";
import { pluginDir } from "../src/plugin/hooks.js";
import { InvalidRequest } from "../src/refusal.js";
import { carryOnLauncher, runStopFailureHook } from "../src/plugin/stop-failure-hook.js";
import { type ActivityRecord, activityFile, deriveActivity, readActivity, recordActivity, RECORD_TOLERANCE_MS, RETRY_GRACE_MS } from "../src/sessions/activity.js";
import { clearFailures, failuresFile, failuresLock, readFailures } from "../src/sessions/failures.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { activityText } from "../src/web/shared.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");
const SEC = 1_000;
const MIN = 60 * SEC;
const S = "klyro-worker-a";
const ENV = { KLYRO_SESSION: S, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" };
/** These hooks answer nothing. */
const noPrint = (output: string) => {
  throw new Error(`printed ${output}`);
};
const iso = (at: number) => new Date(at).toISOString();

/** failures.json's lock, held by another hook; `meanwhile` runs once, when someone first waits for it. */
async function heldLock(dir: string, meanwhile: (release: () => Promise<void>) => Promise<void> = async () => {}) {
  const file = `${failuresFile(dir, S)}.lock`;
  await mkdir(join(dir, "sessions", S), { recursive: true });
  await writeFile(file, `${process.pid}\n`);
  const clock = new FakeClock();
  const sleep = clock.sleep.bind(clock);
  clock.sleep = async (ms) => {
    await sleep(ms);
    if (clock.sleeps.length === 1) await meanwhile(() => rm(file));
  };
  // The hooks' own wait, on a fake clock.
  return { ...failuresLock, clock };
}

/** The hook with a fixed time and a launcher that only notes its calls. */
async function hookWorld() {
  const dir = await tempDir();
  const launched: Array<[string, number]> = [];
  const fail = (at: number, input: object | string = { error: "server_error" }) =>
    runStopFailureHook(ENV, typeof input === "string" ? input : JSON.stringify(input), dir, at, async (session, failedAt) => {
      launched.push([session, failedAt]);
    });
  return { dir, launched, fail, record: () => readActivity(dir, S), failures: () => readFailures(dir, S) };
}

describe("the stop-failure hook", () => {
  const retried: Array<[string | undefined, string]> = [
    ["server_error", "a server error or overload"],
    ["overloaded", "a server error or overload"],
    ["rate_limit", "a rate limit"],
    ["unknown", "an unknown API error"],
    [undefined, "an unknown API error"],
  ];
  for (const [error, message] of retried) {
    it(`retries ${error ?? "a missing error"} after 1, 3 and 10 minutes, then stops`, async () => {
      const w = await hookWorld();
      const times = [T0, T0 + 2 * MIN, T0 + 6 * MIN, T0 + 17 * MIN];
      const waits = [60, 180, 600, undefined];
      for (const [i, at] of times.entries()) {
        await w.fail(at, error === undefined ? {} : { error });
        const wait = waits[i];
        const record = await w.record();
        expect(record).toMatchObject({ event: "stop-failure", at: iso(at), error: error ?? "unknown", message, retries: i, runAt: iso(T0) });
        expect(record?.retryAt).toBe(wait === undefined ? undefined : iso(at + wait * SEC));
      }
      expect(w.launched).toEqual(times.slice(0, 3).map((at) => [S, at]));
    });
  }

  it("counts only scheduled retries: a login problem before an overload uses none up", async () => {
    const w = await hookWorld();
    await w.fail(T0, { error: "authentication_failed" });
    await w.fail(T0 + MIN);
    expect(await w.record()).toMatchObject({ retries: 0, runAt: iso(T0), retryAt: iso(T0 + 2 * MIN) });
  });

  it("starts a new run 30 minutes after the last failure, not before", async () => {
    const w = await hookWorld();
    await w.fail(T0);
    await w.fail(T0 + 30 * MIN - 1);
    expect(await w.record()).toMatchObject({ retries: 1, runAt: iso(T0) });
    await w.fail(T0 + 60 * MIN - 1);
    expect(await w.record()).toMatchObject({ retries: 0, runAt: iso(T0 + 60 * MIN - 1), retryAt: iso(T0 + 61 * MIN - 1) });
    expect(await w.failures()).toHaveLength(1);
  });

  const messages: Record<string, string> = {
    authentication_failed: "a login problem",
    oauth_org_not_allowed: "a login problem",
    cloud_credential_error: "a login problem",
    verification_required: "a login problem",
    account_on_hold: "an account or billing problem",
    billing_error: "an account or billing problem",
    invalid_request: "a request the API refused",
    model_not_found: "a model the API does not know",
    max_output_tokens: "the output token limit",
    made_up_error: "an API error",
    toString: "an API error",
  };
  for (const [error, message] of Object.entries(messages)) {
    it(`never retries ${error}`, async () => {
      const w = await hookWorld();
      await w.fail(T0, { error });
      const record = await w.record();
      expect(record).toMatchObject({ event: "stop-failure", message, retries: 0 });
      expect(record?.retryAt).toBeUndefined();
      expect(w.launched).toEqual([]);
      expect((await w.failures())[0]?.retryAt).toBeUndefined();
      if (record === undefined) throw new Error("no record");
      // Only a login, account or billing problem is the owner's to fix.
      const ownerOnly = message === "a login problem" || message === "an account or billing problem";
      expect(deriveActivity({ tmux: "running", record, startedAt: T0 - MIN, now: T0 })).toMatchObject({ state: "stalled", failure: { ownerOnly } });
    });
  }

  it("ignores a subagent's failure, and reads input that is not JSON as an unknown error", async () => {
    const w = await hookWorld();
    await w.fail(T0, { error: "server_error", agent_id: "a1" });
    await expect(access(activityFile(w.dir, S))).rejects.toThrow();
    await expect(access(failuresFile(w.dir, S))).rejects.toThrow();
    expect(w.launched).toEqual([]);
    await w.fail(T0, "not json");
    expect(await w.record()).toMatchObject({ error: "unknown", message: "an unknown API error", retryAt: iso(T0 + MIN) });
  });

  it("leaves a worker with an open question waiting on its manager", async () => {
    const w = await hookWorld();
    await recordActivity(w.dir, S, { event: "worker-ask", message: "Which cache?" }, T0 - MIN);
    await w.fail(T0);
    expect(await w.record()).toEqual({ event: "worker-ask", at: iso(T0), askedAt: iso(T0 - MIN), question: "Which cache?", message: "Which cache?" });
    expect(w.launched).toEqual([]);
    expect(await w.failures()).toEqual([{ at: T0, error: "server_error" }]);
  });

  it("takes the retry back when the process cannot be started", async () => {
    const dir = await tempDir();
    const broken = async () => {
      throw new Error("no such program");
    };
    await runStopFailureHook(ENV, JSON.stringify({ error: "server_error" }), dir, T0, broken);
    const record = await readActivity(dir, S);
    expect(record).toMatchObject({ event: "stop-failure", retries: 0 });
    expect(record?.retryAt).toBeUndefined();
    expect(await readFailures(dir, S)).toEqual([{ at: T0, error: "server_error" }]);
  });

  it("keeps what the session did while a launch failed", async () => {
    const dir = await tempDir();
    await runStopFailureHook(ENV, "{}", dir, T0, async () => {
      await recordActivity(dir, S, { event: "prompt" }, T0 + SEC);
      throw new Error("too late");
    });
    expect((await readActivity(dir, S))?.event).toBe("prompt");
    expect(await readFailures(dir, S)).toEqual([{ at: T0, error: "unknown" }]);
  });

  it("does not undo a delete that lands while it runs", async () => {
    const w = await hookWorld();
    await w.fail(T0);
    // A stop or a /clear deletes the run while this failure waits for its turn.
    const lock = await heldLock(w.dir, async (release) => {
      await rm(failuresFile(w.dir, S));
      await release();
    });
    await runStopFailureHook(ENV, JSON.stringify({ error: "server_error" }), w.dir, T0 + MIN, async () => {}, { lock });
    expect(lock.clock.sleeps).toHaveLength(1);
    expect(await w.failures()).toEqual([{ at: T0 + MIN, error: "server_error", retryAt: T0 + 2 * MIN }]);
    expect(await w.record()).toMatchObject({ retries: 0, runAt: iso(T0 + MIN) });
  });

  it("deletes the run only after a failure that is being written", async () => {
    const w = await hookWorld();
    const lock = await heldLock(w.dir, async (release) => {
      await writeFile(failuresFile(w.dir, S), JSON.stringify({ failures: [{ at: T0, error: "server_error" }] }));
      await release();
    });
    await clearFailures(w.dir, S, lock);
    expect(lock.clock.sleeps).toHaveLength(1);
    await expect(access(failuresFile(w.dir, S))).rejects.toThrow();
  });

  it("does not fail or hang when the lock is never free: the failure is recorded, and not retried uncounted", async () => {
    const w = await hookWorld();
    await w.fail(T0);
    const lock = await heldLock(w.dir);
    const launched: number[] = [];
    await runStopFailureHook(ENV, JSON.stringify({ error: "server_error" }), w.dir, T0 + MIN, async (_, at) => void launched.push(at), { lock });
    await clearFailures(w.dir, S, lock);
    expect(launched).toEqual([]);
    const record = await w.record();
    expect(record).toMatchObject({ event: "stop-failure", at: iso(T0 + MIN), retries: 1, runAt: iso(T0) });
    expect(record?.retryAt).toBeUndefined();
    expect(await w.failures()).toEqual([{ at: T0, error: "server_error", retryAt: T0 + MIN }]);
    // Each of the two gave up after its 2 seconds.
    expect(lock.clock.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(4_000);
  });

  it("takes a retry back under the lock, and leaves a run deleted meanwhile deleted", async () => {
    const w = await hookWorld();
    let lock: Awaited<ReturnType<typeof heldLock>> | undefined;
    const clock = new FakeClock();
    // The launch fails while a stop or a /clear holds the lock, which then deletes the run.
    const launch = async () => {
      lock = await heldLock(w.dir, async (release) => {
        await rm(failuresFile(w.dir, S));
        await release();
      });
      clock.sleep = lock.clock.sleep;
      throw new Error("no such program");
    };
    await runStopFailureHook(ENV, JSON.stringify({ error: "server_error" }), w.dir, T0, launch, { lock: { ...failuresLock, clock } });
    expect(lock?.clock.sleeps).toHaveLength(1);
    await expect(access(failuresFile(w.dir, S))).rejects.toThrow();
    expect((await w.record())?.retryAt).toBeUndefined();
  });

  it("does not fail to end a run for a name that is not a session's", async () => {
    await expect(clearFailures(await tempDir(), "../x")).resolves.toBeUndefined();
  });

  it("treats a broken failures.json as empty", async () => {
    for (const text of ["{", '{"failures":[{"at":"x"}]}']) {
      const w = await hookWorld();
      await mkdir(join(w.dir, "sessions", S), { recursive: true });
      await writeFile(failuresFile(w.dir, S), text);
      await w.fail(T0);
      expect(await w.record()).toMatchObject({ retries: 0, retryAt: iso(T0 + MIN) });
      expect(await w.failures()).toEqual([{ at: T0, error: "server_error", retryAt: T0 + MIN }]);
    }
  });

  it("never keeps the error's own text", async () => {
    const w = await hookWorld();
    await w.fail(T0, { error: "SECRET-word", error_details: "SECRET-details", last_assistant_message: "SECRET-message" });
    await w.fail(T0 + MIN, { error: "server_error", error_details: "SECRET-details", last_assistant_message: "SECRET-message" });
    const kept = (await readFile(activityFile(w.dir, S), "utf8")) + (await readFile(failuresFile(w.dir, S), "utf8"));
    expect(kept).not.toContain("SECRET");
  });

  it("keeps the record through notifications that ask for nothing", async () => {
    const w = await hookWorld();
    await w.fail(T0);
    const before = await w.record();
    for (const notificationType of ["idle_prompt", "auth_success", undefined]) {
      await recordActivity(w.dir, S, { event: "notification", ...(notificationType !== undefined ? { notificationType } : {}) }, T0 + SEC);
      expect(await w.record()).toEqual(before);
    }
    await recordActivity(w.dir, S, { event: "notification", notificationType: "permission_prompt" }, T0 + 2 * SEC);
    expect((await w.record())?.event).toBe("notification");
  });
});

/** The CLI with a tmux that shows `screen` and notes what is typed into it. */
async function cli(options: { screen?: string; alive?: boolean } = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: S, role: "worker", ref: "o/r#2", cwd: "/w", startedAt: iso(T0 - 60 * MIN) });
  const sent: string[] = [];
  const tmux = fakeRunner((program, args) => {
    if (program !== "tmux") return undefined;
    if (args.includes("list-panes")) return options.alive === false ? { stdout: "" } : { stdout: `${S}|0||${(T0 - 60 * MIN) / SEC}\n` };
    if (args.includes("capture-pane")) return { stdout: options.screen ?? "> \n" };
    if (args.includes("set-buffer")) sent.push(args.at(-1) ?? "");
    return { stdout: "" };
  });
  const clock = new FakeClock(T0);
  const detached: string[][] = [];
  let failed = false;
  let out = "";
  const run = async (args: string[], stdin: object | string = "") => {
    const program = buildProgram({
      env: ENV,
      paths,
      clock,
      run: tmux.run,
      detach: async (argv) => {
        detached.push([...argv]);
      },
      out: (text) => {
        out += text;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      stdin: async () => (typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
  };
  return { run, paths, clock, sent, detached, out: () => out, failed: () => failed };
}

describe("klyro session carry-on", () => {
  const PROMPT = (n: number) =>
    `Klyro: your last turn ended on a server error or overload, not because you finished. This is automatic retry ${n} of 3. Carry on where you stopped, and check what already ran before you repeat it.`;
  const fail = (k: Awaited<ReturnType<typeof cli>>) => k.run(["hook", "stop-failure"], { error: "server_error" });

  it("sends the prompt once the retry is due, and names which retry it is", async () => {
    const k = await cli();
    await fail(k);
    await k.run(["session", "carry-on", S, String(T0)]);
    expect(k.clock.sleeps[0]).toBe(MIN);
    expect(k.sent).toEqual([PROMPT(1)]);
    const second = k.clock.now();
    await fail(k);
    // An idle prompt while it waits does not cancel the retry.
    await k.run(["hook", "notification"], { notification_type: "idle_prompt" });
    await k.run(["session", "carry-on", S, String(second)]);
    expect(k.sent).toEqual([PROMPT(1), PROMPT(2)]);
    expect(k.clock.now()).toBeGreaterThanOrEqual(second + 3 * MIN);
    expect(k.out()).toBe("");
    expect(k.failed()).toBe(false);
  });

  it("never sends or prints the error's own text", async () => {
    const k = await cli();
    await k.run(["hook", "stop-failure"], { error: "server_error", error_details: "SECRET-details", last_assistant_message: "SECRET-message" });
    await k.run(["session", "carry-on", S, String(T0)]);
    expect(k.sent).toEqual([PROMPT(1)]);
    expect(k.out()).toBe("");
  });

  it("sends nothing when the session moved on while it waited", async () => {
    const changes: Array<[string, object]> = [
      ["prompt", { prompt: "go on" }],
      ["stop", {}],
      ["stop-failure", { error: "server_error" }],
    ];
    for (const [hook, input] of changes) {
      const k = await cli();
      await fail(k);
      const sleep = k.clock.sleep.bind(k.clock);
      let first = true;
      k.clock.sleep = async (ms) => {
        await sleep(ms);
        if (!first) return;
        first = false;
        await k.run(["hook", hook], input);
      };
      await k.run(["session", "carry-on", S, String(T0)]);
      expect(first).toBe(false);
      expect(k.sent).toEqual([]);
    }
  });

  it("sends nothing, and does not fail, on a menu or a session that is gone", async () => {
    for (const options of [{ screen: "Do you want to proceed?\n❯ 1. Yes\n  2. No\n" }, { alive: false }]) {
      const k = await cli(options);
      await fail(k);
      await k.run(["session", "carry-on", S, String(T0)]);
      expect(k.sent).toEqual([]);
      expect(k.out()).toBe("");
      expect(k.failed()).toBe(false);
    }
  });

  it("refuses a time that is not a whole number", async () => {
    const k = await cli();
    for (const at of ["soon", "1.5", "1e3", ""]) {
      const refused = await k.run(["session", "carry-on", S, at]).then(() => undefined, (error: unknown) => error);
      expect(refused).toBeInstanceOf(InvalidRequest);
      expect((refused as Error).message).toMatch(/whole milliseconds/);
    }
  });

  it("does not count as the owner being back", async () => {
    const k = await cli();
    await fail(k);
    await writeFile(awayFile(k.paths.stateDir), `${iso(T0)}\n`);
    await k.run(["session", "carry-on", S, String(T0)]);
    await k.run(["hook", "prompt"], { prompt: k.sent[0] });
    await expect(access(join(k.paths.stateDir, "last-owner-prompt"))).rejects.toThrow();
    await expect(access(awayFile(k.paths.stateDir))).resolves.toBeUndefined();
  });

  it("ends a run on a normal turn end, a start and a clear, and keeps it on a resume and a compact", async () => {
    const cases: Array<[string, object, number]> = [
      ["stop", {}, 0],
      ["session-start", { source: "startup" }, 0],
      ["session-start", { source: "clear" }, 0],
      ["session-start", { source: "resume" }, 1],
      ["session-start", { source: "compact" }, 1],
    ];
    for (const [hook, input, retries] of cases) {
      const k = await cli();
      await fail(k);
      await k.run(["hook", hook], input);
      k.clock.advance(MIN);
      await fail(k);
      expect((await readActivity(k.paths.stateDir, S))?.retries).toBe(retries);
    }
  });
});

describe("how the hook is started", () => {
  it("launches this build's own bin.js, from the CLI and from the fast path", async () => {
    const k = await cli();
    await k.run(["hook", "stop-failure"], { error: "server_error" });
    const argv = k.detached[0] ?? [];
    expect(k.detached).toHaveLength(1);
    expect(argv[0]).toBe(process.execPath);
    expect(argv[1]).toMatch(/\/bin\.js$/);
    expect(argv.slice(2)).toEqual(["session", "carry-on", S, String(T0)]);

    const direct: string[][] = [];
    await carryOnLauncher({ run: fakeRunner(() => undefined).run, paths: k.paths, env: {}, detach: async (a) => void direct.push([...a]) })(S, T0);
    expect(direct).toEqual([argv]);

    // What bin.ts runs for the plugin's hook command, with only the detached start replaced.
    const fast: string[][] = [];
    const paths = await tempPaths();
    const stdin = async () => JSON.stringify({ error: "server_error" });
    expect(FAST_HOOKS.has("stop-failure")).toBe(true);
    expect(await runFastHook("stop-failure", { env: ENV, stdin, paths, clock: new FakeClock(T0), print: noPrint, detach: async (a) => void fast.push([...a]) })).toBe(true);
    expect(fast).toEqual([argv]);
    expect(await readActivity(paths.stateDir, S)).toMatchObject({ event: "stop-failure", retryAt: iso(T0 + MIN) });
    expect(await readFailures(paths.stateDir, S)).toEqual([{ at: T0, error: "server_error", retryAt: T0 + MIN }]);
  });

  it("leaves the other hooks on their own paths", async () => {
    const paths = await tempPaths();
    const deps = { env: ENV, stdin: async () => "{}", paths, clock: new FakeClock(T0), print: noPrint };
    expect(await runFastHook("stop", deps)).toBe(true);
    expect((await readActivity(paths.stateDir, S))?.event).toBe("stop");
    const unread = async () => {
      throw new Error("must not read stdin");
    };
    for (const hook of ["guard-bash", "session-start", "nonsense"]) expect(await runFastHook(hook, { ...deps, stdin: unread })).toBe(false);
  });

  it("is listed by `klyro hook --help`", () => {
    const program = buildProgram();
    expect(program.commands.find((c) => c.name() === "hook")?.helpInformation()).toContain("stop-failure");
  });

  it("is in the plugin's hooks, only for Klyro sessions", async () => {
    const { hooks } = JSON.parse(await readFile(join(pluginDir(), "hooks", "hooks.json"), "utf8"));
    expect(hooks.StopFailure).toHaveLength(1);
    expect(hooks.StopFailure[0].matcher).toBeUndefined();
    expect(hooks.StopFailure[0].hooks).toHaveLength(1);
    const command: string = hooks.StopFailure[0].hooks[0].command;
    expect(command).toMatch(/ hook stop-failure$/);
    expect(command.replace(/ hook stop-failure$/, " hook stop")).toBe(hooks.Stop[0].hooks[0].command);
  });
});

describe("the retrying and stalled states", () => {
  const record: ActivityRecord = { event: "stop-failure", at: iso(T0), message: "a server error or overload", error: "server_error", retries: 1, runAt: iso(T0 - MIN), retryAt: iso(T0 + 3 * MIN) };
  const derive = (now: number, extra: Partial<ActivityRecord> = {}, transcriptAt = T0) =>
    deriveActivity({ tmux: "running", record: { ...record, ...extra }, transcriptAt, startedAt: T0 - 60 * MIN, now });

  it("is retrying until two minutes after the retry was due, then stalled", () => {
    const due = T0 + 3 * MIN + RETRY_GRACE_MS;
    const failure = { retries: 1, runAt: T0 - MIN, ownerOnly: false, error: "server_error" };
    expect(derive(due - 1)).toEqual({ state: "retrying", since: T0, detail: "a server error or overload", failure });
    expect(derive(due)).toEqual({ state: "stalled", since: T0, detail: "a server error or overload", failure });
  });

  it("carries the record's error word on the stalled failure, and none when the record has none", () => {
    expect(derive(T0 + 10 * MIN, { error: "overloaded", retries: 3 }).failure).toEqual({ retries: 3, runAt: T0 - MIN, ownerOnly: false, error: "overloaded" });
    const { error: _e, ...noError } = record;
    const bare = deriveActivity({ tmux: "running", record: noError, transcriptAt: T0, startedAt: T0 - 60 * MIN, now: T0 + 10 * MIN });
    expect(bare.state).toBe("stalled");
    expect(bare.failure).toEqual({ retries: 1, runAt: T0 - MIN, ownerOnly: false });
  });

  it("is stalled at once when no retry is coming, and says when only the owner can help", () => {
    const { retryAt: _, ...final } = record;
    const state = deriveActivity({ tmux: "running", record: { ...final, error: "billing_error" }, transcriptAt: T0, startedAt: 0, now: T0 });
    expect(state).toMatchObject({ state: "stalled", failure: { ownerOnly: true } });
  });

  it("reads as working once the transcript moves on", () => {
    expect(derive(T0 + 4 * MIN, {}, T0 + RECORD_TOLERANCE_MS).state).toBe("retrying");
    expect(derive(T0 + 4 * MIN, {}, T0 + RECORD_TOLERANCE_MS + 1).state).toBe("working");
  });

  it("says so in one line", () => {
    const at = { since: iso(T0), detail: "a rate limit" };
    expect(activityText({ state: "retrying", ...at }, T0 + MIN)).toBe("retrying after an API error: a rate limit");
    expect(activityText({ state: "stalled", ...at }, T0 + 5 * MIN)).toBe("stalled 5 min: a rate limit");
  });
});
