import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SIGN_IN_NOT_PROVED, SIGN_IN_OPEN } from "../src/runtimes/codex/session-keychain.js";
import { buildProgram } from "../src/cli.js";
import { bypassGaps, ruleGaps, tokenGaps } from "../src/doctor.js";
import { WAITING_REASON } from "../src/janitor/janitor.js";
import { type CheckResult, fixText, formatReport, PROTECTION_CACHE_MS, PROTECTION_RETRY_MS, LOCAL_MODEL_RETRY_MS, runDoctor, SANDBOX_CACHE_MS, tmuxTooOld, type DoctorDeps } from "../src/doctor.js";
import { settingHelp } from "../src/web/shared-settings-help.js";
import { FakeGitHub } from "./fake-github.js";
import { SearchCache } from "../src/github/search-cache.js";
import { parseTicketRef } from "../src/refs.js";
import { parseGitHubRef } from "../src/github/refs.js";
import { trackKey } from "../src/tracks/service.js";
import { createGitHubClient, fetchViewer } from "../src/github/client.js";
import { NoTokenError, resolveToken, tokenVariable } from "../src/github/token.js";
import type { KeyExchange } from "../src/remote/key-exchange.js";
import { HELPER_ISOLATED } from "../src/runtimes/codex/sandbox.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { type ClerkState, ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import { appendBudget } from "../src/github/budget.js";
import { EventBus } from "../src/events/bus.js";
import { decidedDetail, unsignedAnswerDetail } from "../src/gates.js";
import { recordCredentialFiles } from "../src/sessions/credential-files.js";
import { autoFile } from "../src/autoupdate.js";
import { channelPaths, doctorLine, releaseWorld, type ReleaseWorld } from "./release-world.js";
import { checkAutoUpdate } from "../src/doctor.js";
import { runProcess, type RunOptions } from "../src/exec.js";
import { unwrap } from "../src/markdown-lines.js";
import { RUNTIME_PROBE_CACHE_MS } from "../src/runtimes/probes.js";
import { sessionSandboxReadiness } from "../src/runtimes/codex/session-readiness.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

// A worker's sandbox refuses /tmp, so a helper's check uses another temp folder here.
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return tmpdir(); } }));

// The answers are scripted: a test's state folder is in a temp folder, where the real check always says no.
vi.mock("../src/runtimes/codex/session-readiness.js", () => ({ sessionSandboxReadiness: vi.fn(async () => { throw new Error("a doctor test ran the Codex session check"); }) }));

const viewerBody = {
  data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } },
};

const allToolsWork = (program: string, args: readonly string[] = []) => ({
  code: 0,
  stdout: program === "claude" ? (args[0] === "auth" ? '{"loggedIn":true}' : "2.1.336 (Claude Code)\n") : program === "tmux" ? "tmux 3.5a\n" : `${program} 1.0\nmore`,
});

async function deps(overrides: Partial<DoctorDeps> = {}): Promise<DoctorDeps> {
  return {
    env: { GITHUB_TOKEN: "test-token" },
    paths: await tempPaths(),
    run: fakeRunner(allToolsWork).run,
    platform: "darwin",
    nodeVersion: "v26.13.1",
    clock: new FakeClock(),
    github: { fetch: fakeGraphQlFetch({ body: viewerBody }).fetch, throttle: false },
    keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
    ...overrides,
  };
}

/** One sign-in device, as `identity/devices.json` holds it. */
const DEVICE = { id: "d1", kind: "remote-browser", label: "Fake Phone", credentialId: "fake-credential-id", alg: -7, scopes: ["read"], enrolledAt: "2026-12-10T12:00:00.000Z", lastSeenAt: "2026-12-10T12:00:00.000Z" };
const DEVICES = JSON.stringify({ version: 1, devices: [DEVICE] });

/** Records a sign-in device, as an owner who has signed in has. */
async function signedInOnce(d: DoctorDeps): Promise<void> {
  await mkdir(join(d.paths.stateDir, "identity"), { recursive: true });
  await writeFile(join(d.paths.stateDir, "identity", "devices.json"), DEVICES);
}

describe("runDoctor", () => {
  it.each(["ready", "Claude Code's folder not recorded", "other home", "recorded home", "relative home", "signed-out", "not isolated"])("probes only the active blind-pick Codex alias: %s", async mode => {
    const calls: string[] = [];
    const fallback = fakeRunner(allToolsWork).run;
    const d = await deps({ env: { GITHUB_TOKEN: "test-token", HOME: await tempDir(), ...(mode.endsWith("home") ? { CODEX_HOME: mode === "relative home" ? "codex" : "/klyro-test/codex" } : {}), ...(mode.startsWith("Claude Code") ? { CLAUDE_CONFIG_DIR: "/klyro-test/claude" } : {}) }, run: async (program, args, options) => {
      if (program !== "cx-cli" && program !== "unused-cli") return fallback(program, args, options);
      calls.push(program + " " + args[0]);
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "--version") return ok("codex-cli 0.177.4");
      if (args[0] === "login") return ok(mode === "signed-out" ? "Not logged in" : "Logged in using ChatGPT");
      return mode === "not isolated" ? { code: 1, stdout: "", stderr: "" } : ok("KLYRO_READ_ONLY_OK");
    } });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({
      runtimes: { cx: { kind: "codex", command: "cx-cli" }, unused: { kind: "codex", command: "unused-cli" } },
      inbox: { blindPickRuntime: "cx" },
    }));
    if (mode === "recorded home") await recordCredentialFiles(d.paths.stateDir, d.env);
    const checks = await runDoctor(d);
    const check = checks.find(row => row.name === "runtime cx");
    expect(check?.status).toBe(mode === "ready" || mode === "recorded home" || mode.startsWith("Claude Code") ? "ok" : mode === "other home" ? "warn" : "fail");
    const fix = mode === "other home" ? /Run `klyro install` in this shell/ : mode === "relative home" ? /CODEX_HOME is a relative path.*Set it to a plain absolute path, or unset it, then run `klyro install`/ : undefined;
    if (fix !== undefined) expect(check?.detail).toMatch(fix);
    else expect(check?.detail).not.toContain("CODEX_HOME");
    expect(calls).toEqual(["cx-cli --version", "cx-cli login", ...(mode === "signed-out" || mode === "relative home" ? [] : ["cx-cli sandbox"])]);
  });
  it("names a role its runtime cannot run in the runtime's own row, and leaves the sandbox row to the sandbox", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    const rows = async (enabled: boolean) => {
      await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex" } }, sessions: { triage: { runtime: "cx" }, sandbox: { enabled } } }));
      const checks = await runDoctor(d);
      return (name: string) => checks.find((r) => r.name === name);
    };
    const on = await rows(true);
    const refusal = { status: "fail", detail: expect.stringContaining("triage cannot run on runtime cx: Codex CLI runs only worker sessions in Klyro") };
    expect(on("runtime cx")).toMatchObject(refusal);
    expect(on("runtime claude-code")?.status).toBe("ok");
    expect(on("sandbox")?.status).toBe("ok");
    const off = await rows(false);
    expect(off("runtime cx")).toMatchObject(refusal);
    expect(off("sandbox")).toMatchObject({ status: "warn", detail: expect.stringContaining("off (sessions.sandbox.enabled)") });
  });

  it("fails the sandbox row while its setting is off for a worker on Codex, and warns as before for one on Claude Code", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    const row = async (runtime: string) => {
      await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime, allowPreviewRuntime: true }, sandbox: { enabled: false } } }));
      return (await runDoctor(d)).find((r) => r.name === "sandbox");
    };
    const fixes = [expect.objectContaining({ setting: "sessions.sandbox.enabled", command: "klyro config set sessions.sandbox.enabled true" })];
    expect(await row("cx")).toEqual({ name: "sandbox", status: "fail", detail: "off (sessions.sandbox.enabled): no worker starts on Codex CLI without it", fixes });
    expect(await row("claude-code")).toEqual({ name: "sandbox", status: "warn", detail: "off (sessions.sandbox.enabled): workers run without deny rules or the Bash sandbox", fixes });
  });

  it("names a manager on Codex, which runs workers alone", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex" } }, sessions: { manager: { runtime: "cx" }, triage: { runtime: "claude-code" } } }));
    const row = (await runDoctor(d)).find((r) => r.name === "runtime cx");
    expect(row).toMatchObject({ status: "fail", detail: expect.stringMatching(/\. manager cannot run on runtime cx: Codex CLI runs only worker sessions in Klyro$/) });
  });

  it("checks no runtime that only the track author, which cannot be started yet, would run on", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    const own = { runtime: "claude-code" };
    const rows = async (more: object, author?: object) => {
      const sessions = { manager: own, worker: own, triage: own, ...(author === undefined ? {} : { "track-author": author }) };
      await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex" } }, sessions, inbox: { blindPickRuntime: "claude-code" }, ...more }));
      return (await runDoctor(d)).filter((r) => r.name.startsWith("runtime "));
    };
    const plain = await rows({});
    expect(plain.map((r) => r.name)).toEqual(["runtime claude-code"]);
    expect(await rows({ defaultRuntime: "cx" })).toEqual(plain);
    expect(await rows({}, { runtime: "cx" })).toEqual(plain);
  });

  describe("the sessions of a worker on Codex", () => {
    const WORKER = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };
    const PICK = { ...WORKER, inbox: { blindPickRuntime: "cx" } };
    const HELPER = { ...WORKER, sessions: { ...WORKER.sessions, agentRuntimes: { "klyro-code-reviewer": "cx" } } };
    const IN = "Klyro's sessions are signed in";
    const OUT = "Klyro's Codex CLI sessions are not signed in";
    const tooOld = (version: string) => `Codex CLI ${version} is too old for sessions: Klyro needs 0.180.0 or newer`;
    /** Doctor's row of the runtime, for what Codex prints about itself and the owner's own sign-in, and the sessions' sign-in. */
    async function setUp(config: unknown, { version = "0.180.0", own = "Not logged in", sessions = false, installed = true } = {}) {
      vi.mocked(sessionSandboxReadiness).mockResolvedValue({ ok: true, detail: "it held" });
      const { run } = fakeRunner((program, args) => {
        if (program !== "codex") return allToolsWork(program, args);
        if (!installed) return { code: 127 };
        if (args[0] === "--version") return { stdout: `codex-cli ${version}` };
        return { stdout: args[0] === "login" ? own : "KLYRO_READ_ONLY_OK" };
      });
      const d = await deps({ run, env: { GITHUB_TOKEN: "test-token", HOME: await tempDir() }, home: await tempDir(), now: Date.UTC(2026, 11, 10, 12) });
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify(config));
      const home = join(await realpath(d.paths.stateDir).catch(() => d.paths.stateDir), "codex-home");
      await mkdir(home, { recursive: true });
      const auth = join(home, "auth.json");
      if (sessions) await writeFile(auth, "made up");
      const row = async (name = "runtime cx", at = 0) => (await runDoctor({ ...d, now: (d.now ?? 0) + at })).find((r) => r.name === name);
      return { d, auth, row, command: "klyro runtime sign-in cx --sessions" };
    }
    const signIns = (row: CheckResult | undefined) => (row?.fixes ?? []).flatMap((fix) => (fix.kind === "page" && fix.command.startsWith("klyro runtime sign-in") ? [fix.command] : []));

    it("fails while the preview switch is off, with everything else in place", async () => {
      const { row, command } = await setUp({ ...WORKER, sessions: { worker: { runtime: "cx" } } }, { own: "Logged in using ChatGPT", sessions: true });
      const result = await row();
      expect(result).toMatchObject({
        status: "fail",
        detail: expect.stringContaining("worker cannot run on runtime cx: it is a preview (no real Codex has run a worker or Klyro's hooks); sessions.worker.allowPreviewRuntime lets it run"),
      });
      expect(signIns(result)).not.toContain(command);
    });

    it("fails while they are signed out, though the owner's own home is signed in", async () => {
      const { row, command } = await setUp(WORKER, { own: "Logged in using ChatGPT" });
      const result = await row();
      expect(result).toMatchObject({ status: "fail", detail: `Codex CLI 0.180.0; ${OUT}` });
      expect(signIns(result)).toEqual([command]);
      expect(result?.fixes).toEqual([{ kind: "page", page: "/settings", setting: "runtimes.cx.command", label: "Sign in Klyro's Codex CLI sessions in Settings", command }]);
    });

    it.each(["Not logged in", "something else"])("is ok while they are signed in and only the worker uses it, whatever the owner's home says: %s", async (own) => {
      const { row } = await setUp(WORKER, { own, sessions: true });
      expect(await row()).toEqual({ name: "runtime cx", status: "ok", detail: `Codex CLI 0.180.0; ${IN}` });
      expect(await row("sandbox")).toEqual({ name: "sandbox", status: "ok", detail: "it held" });
    });

    it.each([["the blind pick", PICK], ["a helper", HELPER]])("keeps the owner's own sign-in while %s uses it", async (_name, config) => {
      const out = await (await setUp(config, { sessions: true })).row();
      expect(out).toMatchObject({ status: "fail", detail: `Codex CLI (codex) 0.180.0 is not signed in; ${IN}` });
      expect(signIns(out)).toEqual(["klyro runtime sign-in cx"]);
      const unknown = await (await setUp(config, { own: "something else", sessions: true })).row();
      expect(unknown).toMatchObject({ status: "warn", detail: `Codex CLI 0.180.0; could not tell whether it is signed in; ${IN}` });
    });

    it("says only that Codex is missing while it is not installed, and gives no sign-in command", async () => {
      const result = await (await setUp(WORKER, { installed: false })).row();
      expect(result?.status).toBe("fail");
      expect(result?.detail).toContain("codex not found or not working");
      expect(result?.detail).not.toContain(OUT);
      expect(signIns(result)).toEqual([]);
      expect(JSON.stringify(result?.fixes)).not.toMatch(/login|sign-in/);
    });

    it("warns when it cannot tell, with the code", async () => {
      const { row, auth } = await setUp(WORKER);
      await mkdir(auth);
      expect(await row()).toEqual({ name: "runtime cx", status: "warn", detail: "Codex CLI 0.180.0; could not tell whether Klyro's Codex CLI sessions are signed in (not a file)" });
    });

    it.each(["0.146.0", "0.179.9", "0.180.0-alpha.1"])("fails version %s, which is too old for sessions", async (version) => {
      const result = await (await setUp(WORKER, { version, sessions: true })).row();
      expect(result?.status).toBe("fail");
      expect(result?.detail).toContain(tooOld(version));
    });

    it("says only what the sessions need below both minimums, and both while the blind pick uses it", async () => {
      const old = { version: "0.146.0", sessions: true };
      expect((await (await setUp(WORKER, old)).row())?.detail).toBe(`${tooOld("0.146.0")}; ${IN}`);
      const both = await (await setUp(PICK, { ...old, own: "Logged in using ChatGPT" })).row();
      expect(both).toMatchObject({ status: "fail", detail: `Codex CLI 0.146.0 is too old: Klyro needs 0.147.0 or newer; ${tooOld("0.146.0")}; ${IN}` });
    });

    it("gives only today's warning for a version it cannot read", async () => {
      const result = await (await setUp(WORKER, { version: "soon", sessions: true })).row();
      expect(result).toEqual({ name: "runtime cx", status: "warn", detail: `Codex CLI (version unknown); could not read its version, so could not tell whether it is 0.147.0 or newer; ${IN}` });
    });

    it("says both when they are signed out and it is too old", async () => {
      const { row, command } = await setUp(WORKER, { version: "0.179.9" });
      const result = await row();
      expect(result).toMatchObject({ status: "fail", detail: `Codex CLI 0.179.9; ${tooOld("0.179.9")}; ${OUT}` });
      expect(signIns(result)).toEqual([command]);
    });

    it("shows the refusals of the other roles, the text and the command with every role on it", async () => {
      const { row, command } = await setUp({ runtimes: { cx: { kind: "codex" } }, defaultRuntime: "cx", sessions: { worker: { allowPreviewRuntime: true } } });
      const result = await row();
      expect(result?.status).toBe("fail");
      for (const text of ["manager cannot run on runtime cx", "triage cannot run on runtime cx", OUT]) expect(result?.detail).toContain(text);
      expect(result?.detail).not.toContain("worker cannot run");
      expect(signIns(result)).toEqual(["klyro runtime sign-in cx", command]);
    });

    it("looks again on every run, also while the probe is kept", async () => {
      const { row, auth, d } = await setUp(WORKER, { own: "Logged in using ChatGPT", sessions: true });
      expect((await row())?.status).toBe("ok");
      const kept = await readFile(join(d.paths.cacheDir, "runtime-probe.json"), "utf8");
      expect(JSON.parse(kept)).toHaveProperty("cx");
      expect(kept).not.toMatch(/session|codex-home/i);
      await rm(auth);
      expect(await row("runtime cx", 60_000)).toMatchObject({ status: "fail", detail: expect.stringContaining(OUT) });
    });
  });

  it("fails a second Claude Code that only a worker uses while it is signed out, with its own sign-in as the fix", async () => {
    const { run } = fakeRunner((program, args) => (program === "/x/claude" ? { stdout: args[0] === "auth" ? '{"loggedIn":false}' : "2.1.350" } : allToolsWork(program, args)));
    const d = await deps({ run });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cc2: { kind: "claude-code", command: "/x/claude" } }, sessions: { worker: { runtime: "cc2" } } }));
    expect((await runDoctor(d)).find((r) => r.name === "runtime cc2")).toMatchObject({
      status: "fail",
      detail: "Claude Code (/x/claude) 2.1.350 is not signed in",
      fixes: [{ kind: "page", setting: "runtimes.cc2.command", command: "klyro runtime sign-in cc2" }],
    });
  });

  it("shows Codex's own sandbox check for a worker bound to it, and that none starts on a no, guard-only or not", async () => {
    const readiness = vi.mocked(sessionSandboxReadiness);
    readiness.mockClear();
    let used = "";
    const rows = async (support: { ok: boolean; detail: string }, whenUnavailable: string, role = "worker") => {
      // A new cache each time: doctor keeps the answer for an hour.
      const made = await deps();
      const d = { ...made, env: { ...made.env, PATH: "/klyro-test/bin" }, home: await tempDir() };
      used = d.paths.stateDir;
      if (role === "worker") readiness.mockResolvedValueOnce(support);
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex", command: "cx-cli" } }, sessions: { [role]: { runtime: "cx", ...(role === "worker" ? { allowPreviewRuntime: true } : {}) }, sandbox: { whenUnavailable } } }));
      const checks = await runDoctor(d);
      return { sandbox: checks.find((r) => r.name === "sandbox"), runtime: checks.find((r) => r.name === "runtime cx") };
    };
    const yes = await rows({ ok: true, detail: "it held" }, "refuse");
    expect(yes.sandbox).toEqual({ name: "sandbox", status: "ok", detail: "it held" });
    expect(yes.runtime?.detail).not.toContain("cannot run");
    expect(readiness).toHaveBeenCalledExactlyOnceWith("cx-cli", "darwin", expect.any(Function), { stateDir: used, path: "/klyro-test/bin" });
    for (const [whenUnavailable, detail] of [["refuse", "it did not hold"], ["guard-only", "it did not hold"], ["guard-only", SIGN_IN_OPEN], ["guard-only", SIGN_IN_NOT_PROVED]] as const) {
      const no = await rows({ ok: false, detail }, whenUnavailable);
      expect(no.sandbox).toEqual({ name: "sandbox", status: "fail", detail: `${detail}; no worker starts without it, whatever sessions.sandbox.whenUnavailable says` });
      expect(no.runtime?.detail).not.toContain("cannot run");
    }
    readiness.mockClear();
    const { sandbox } = await rows({ ok: true, detail: "" }, "refuse", "triage");
    expect(sandbox?.detail).toContain("Claude Code");
    await runDoctor(await deps());
    expect(readiness).not.toHaveBeenCalled();
  });

  describe("the writable folders a worker on Codex cannot write to", () => {
    const HELD = "it held";
    const readiness = vi.mocked(sessionSandboxReadiness);
    /** A home of real folders, and doctor's sandbox row for a worker on `runtime`. */
    async function setUp({ held = true, writable = [] as string[] } = {}) {
      readiness.mockReset();
      readiness.mockResolvedValue({ ok: held, detail: held ? HELD : "it did not hold" });
      const base = await realpath(await tempDir());
      const home = join(base, "home");
      const elsewhere = join(base, "elsewhere");
      for (const folder of [home, elsewhere]) await mkdir(folder);
      const d = await deps({ now: Date.UTC(2026, 11, 10, 12) });
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      const row = async ({ runtime = "cx", at = home } = {}) => {
        await writeFile(d.paths.configFile, JSON.stringify({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime, allowPreviewRuntime: true }, sandbox: { writable } } }));
        return (await runDoctor({ ...d, home: at })).find((r) => r.name === "sandbox");
      };
      return { base, home, elsewhere, row, d };
    }

    it("warns with the name of a linked folder and of a package cache below a link, and not for a worker on Claude Code", async () => {
      const { home, elsewhere, row } = await setUp({ writable: ["~/linked", "~/plain"] });
      await mkdir(join(home, "plain"));
      await symlink(elsewhere, join(home, "linked"));
      await symlink(elsewhere, join(home, ".cargo"));
      expect(await row()).toEqual({
        name: "sandbox",
        status: "warn",
        detail: `${HELD}; ~/.cargo/registry, ~/linked are links or below one, so a worker on Codex CLI cannot write to them`,
      });
      const other = await row({ runtime: "claude-code" });
      expect(other?.status).toBe("ok");
      expect(other?.detail).not.toMatch(/linked|cargo/);
    });

    it("stays a fail when the sandbox check failed", async () => {
      const { home, elsewhere, row } = await setUp({ held: false, writable: ["~/linked"] });
      await symlink(elsewhere, join(home, "linked"));
      expect(await row()).toEqual({ name: "sandbox", status: "fail", detail: "it did not hold; no worker starts without it, whatever sessions.sandbox.whenUnavailable says" });
    });

    it("names a link made after a first run, though the sandbox check's answer was kept", async () => {
      const { home, elsewhere, row } = await setUp({ writable: ["~/later"] });
      expect(await row()).toEqual({ name: "sandbox", status: "ok", detail: HELD });
      await symlink(elsewhere, join(home, "later"));
      expect(await row()).toEqual({ name: "sandbox", status: "warn", detail: `${HELD}; ~/later is a link or below one, so a worker on Codex CLI cannot write to it` });
      expect(readiness).toHaveBeenCalledTimes(1);
    });

    it("does not use an answer kept by a check without the question to Codex's proxy or without the attempts at the Keychain", async () => {
      const { row, d } = await setUp({ held: false });
      expect((await row())?.status).toBe("fail");
      const file = join(d.paths.cacheDir, "sandbox.json");
      const { check, ...older } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      expect(check).toBe(6);
      for (const kept of [older, { ...older, check: 1 }, { ...older, check: 2 }, { ...older, check: 3 }, { ...older, check: 4 }, { ...older, check: 5 }]) {
        readiness.mockClear();
        await writeFile(file, JSON.stringify({ ...kept, support: { ok: true, detail: "kept by the older check" } }));
        expect((await row())?.detail).toContain("it did not hold");
        expect(readiness).toHaveBeenCalledTimes(1);
      }
    });

    it("stays ok with a home folder that is itself a link, and no other one", async () => {
      const { base, home, row } = await setUp({ writable: ["~/plain"] });
      const alias = join(base, "alias");
      await symlink(home, alias);
      expect(await row({ at: alias })).toEqual({ name: "sandbox", status: "ok", detail: HELD });
    });

    it("skips a folder that is no plain path, which the start refuses, and escapes a name", async () => {
      const { home, elsewhere, row } = await setUp({ writable: ["~/a/../linked", "~/odd\u009b"] });
      await symlink(elsewhere, join(home, "linked"));
      await symlink(elsewhere, join(home, "odd\u009b"));
      expect((await row())?.detail).toBe(`${HELD}; ~/odd\\u009b is a link or below one, so a worker on Codex CLI cannot write to it`);
    });
  });

  it("passes every check on a healthy setup", async () => {
    const d = await deps();
    await signedInOnce(d);
    const home = dirname(d.paths.configDir);
    await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
    for (const job of ["runner", "clerk", "inbox", "daily", "autoupdate"]) await writeFile(join(home, "Library", "LaunchAgents", `dev.klyro.${job}.plist`), "");
    const results = await runDoctor({ ...d, home });
    expect(results.filter((r) => r.status !== "ok")).toEqual([]);
    expect(results.map((r) => r.name)).toEqual(["node", "platform", "git", "gh", "tmux", "runtime claude-code", "config", "gates", "state dir", "jobs", "scanners", "verify", "snapshots", "auto update", "triage", "job steps", "sandbox", "environments", "secret store", "egress proxy", "disk", "sessions", "stalls", "remote", "identity", "key exchange", "push", "providers", "github", "github budget", "session sign-in", "branch protection", "checks app"]);
    expect(results.find((r) => r.name === "github")?.detail).toBe(
      "signed in as octo (token from GITHUB_TOKEN); 4900/5000 API points left",
    );
    expect(results.find((r) => r.name === "tmux")?.detail).toBe("tmux 3.5a");
    expect(results.find((r) => r.name === "providers")).toMatchObject({ status: "ok", detail: "tracker github, code host github; in use: github" });
  });

  describe("the gates check", () => {
    const LOOSE = '{"gates":{"autoMerge":true}}';
    const PENDING = "o/r#5: gate record comment not posted yet";
    const record = (fields: Record<string, unknown> = {}) => ({ at: 0, track: "o/r#1", ticket: "o/r#2", pr: "o/r#5", head: "abc", gate: "autoMerge", line: "merged", confirmed: true, ...fields });

    /** The check with these files; `config` and `tracks` are the files' text, `own` what track o/r#1 stores. */
    async function gates(files: { config?: string; own?: Record<string, boolean>; tracks?: string; records?: Record<string, unknown> }) {
      const d = await deps();
      await mkdir(d.paths.configDir, { recursive: true });
      await mkdir(d.paths.stateDir, { recursive: true });
      if (files.config !== undefined) await writeFile(d.paths.configFile, files.config);
      const tracks = files.tracks ?? (files.own && JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: files.own }] }));
      if (tracks !== undefined) await writeFile(join(d.paths.configDir, "tracks.json"), tracks);
      if (files.records !== undefined) await new ClerkStateStore(join(d.paths.stateDir, "clerk.json")).write({ ...emptyState(), gateRecords: files.records as NonNullable<ClerkState["gateRecords"]> }, 0);
      return (await runDoctor(d)).find((r) => r.name === "gates");
    }
    const ok = (detail: string) => ({ name: "gates", status: "ok", detail });

    it("names each looser gate where it is set, and each record that waits", async () => {
      const own = { holdNewDependencies: false };
      const listed = "looser than the default: gates.autoMerge is on; o/r#1: holdNewDependencies is off";
      expect(await gates({})).toEqual(ok("every gate at its default"));
      expect(await gates({ config: LOOSE, own })).toEqual(ok(listed));
      expect(await gates({ config: LOOSE, own, records: { "o/r#5": record() } })).toEqual(ok(`${listed}; ${PENDING}`));
      expect(await gates({ records: { "o/r#5": record() } })).toEqual(ok(`every gate at its default; ${PENDING}`));
      expect(await gates({ records: { "o/r#5": record({ confirmed: false }) } })).toEqual(ok("every gate at its default"));
      expect(await gates({ config: '{"gates":{"autoMerge":true,"requireSignature":false}}' })).toEqual(ok("looser than the default: gates.autoMerge is on; gates.requireSignature is off"));
      expect(await gates({ config: '{"selfImprovement":{"autoMerge":true}}' })).toEqual(ok("looser than the default: selfImprovement.autoMerge is on"));
      expect(await gates({ config: '{"selfImprovement":{"autoMerge":true},"updates":{"auto":true,"channel":"branch"}}' })).toEqual(ok("looser than the default: selfImprovement.autoMerge is on, but does nothing while updates.auto is on and updates.channel is branch"));
      expect(await gates({ config: '{"selfImprovement":{"autoMerge":true},"updates":{"auto":true,"channel":"release"}}' })).toEqual(ok("looser than the default: selfImprovement.autoMerge is on"));
      expect(await gates({ config: '{"selfImprovement":{"autoMerge":true,"requireSignature":false}}' })).toEqual(ok("looser than the default: selfImprovement.autoMerge is on; selfImprovement.requireSignature is off"));
      expect(await gates({ config: '{"selfImprovement":{"qualityGate":false}}' })).toEqual(ok("looser than the default: selfImprovement.qualityGate is off"));
      expect(await gates({ config: '{"selfImprovement":{"qualityGate":true}}' })).toEqual(ok("every gate at its default"));
      expect(await gates({ config: '{"selfImprovement":{"requireSignature":true}}' })).toEqual(ok("every gate at its default"));
      expect(await gates({ config: '{"selfImprovement":{"autoMerge":false}}' })).toEqual(ok("every gate at its default"));
      expect(await gates({ config: '{"gates":{"acceptResults":"auto"}}' })).toEqual(ok("looser than the default: gates.acceptResults is auto"));
      for (const value of ["fix", "ask"]) expect(await gates({ config: JSON.stringify({ gates: { upheldFindings: value } }) }), value).toEqual(ok("every gate at its default"));
      expect(await gates({ config: '{"gates":{"sensitiveExcept":["build.ts"]}}' })).toEqual(ok("looser than the default: gates.sensitiveExcept has 1 entry"));
      expect(await gates({ config: '{"gates":{"folderTrust":["o/r","o/s"]}}' })).toEqual(ok("looser than the default: gates.folderTrust has 2 entries"));
    });

    describe("decisions made without asking", () => {
      const NOW = Date.UTC(2026, 11, 20, 12);
      const DAY = 24 * 60 * 60 * 1000;
      const TRACKS = JSON.stringify({ version: 1, tracks: ["o/r#1", "o/r#3"].map((ref) => ({ ref, addedAt: "2026-12-01T00:00:00.000Z", switches: {} })) });
      const TWO_GATES = '{"gates":{"acceptResults":"auto","messagePeople":"decide","breakingChanges":"decide"}}';
      const LOOSER = "looser than the default: gates.acceptResults is auto; gates.messagePeople is decide; gates.breakingChanges is decide";

      /** The check at NOW, with a decided event on each track of `ages` that many days before it. */
      async function decided(files: { config?: string; ages?: ReadonlyArray<readonly [string, number]>; unreadable?: string; records?: Record<string, unknown> }) {
        const d = { ...(await deps()), now: NOW };
        await mkdir(d.paths.configDir, { recursive: true });
        await mkdir(join(d.paths.stateDir, "events"), { recursive: true });
        if (files.config !== undefined) await writeFile(d.paths.configFile, files.config);
        await writeFile(join(d.paths.configDir, "tracks.json"), TRACKS);
        for (const [track, days] of files.ages ?? []) {
          const detail = decidedDetail({ session: "m1", askFirst: "message-people", question: "Tell them?", recommended: "yes", key: "k" });
          // An answer taken unsigned is a skipped gate too, but nobody decided it without asking.
          const other = unsignedAnswerDetail("d1", "gates");
          await new EventBus({ dir: join(d.paths.stateDir, "events"), clock: new FakeClock(NOW - days * DAY) }).append(parseTicketRef(track), [{ type: "gate-skipped", detail }, { type: "gate-skipped", detail: other }]);
        }
        if (files.unreadable !== undefined) await mkdir(join(d.paths.stateDir, "events", files.unreadable));
        if (files.records !== undefined) await new ClerkStateStore(join(d.paths.stateDir, "clerk.json")).write({ ...emptyState(), gateRecords: files.records as NonNullable<ClerkState["gateRecords"]> }, 0);
        return (await runDoctor(d)).find((r) => r.name === "gates");
      }
      const uses = (n: number) => `${n} decided without asking in the last 7 days (klyro events)`;

      it("names the gates alone while there are none", async () => {
        expect(await decided({ config: TWO_GATES })).toEqual(ok(LOOSER));
      });

      it("counts the last 7 days over the registered tracks, after the gates and before the records that wait", async () => {
        expect(await decided({ config: TWO_GATES, ages: [["o/r#1", 8], ["o/r#1", 6], ["o/r#3", 1], ["o/r#9", 1]] })).toEqual(ok(`${LOOSER}; ${uses(2)}`));
        expect(await decided({ ages: [["o/r#1", 1]] })).toEqual(ok(`every gate at its default; ${uses(1)}`));
        expect(await decided({ ages: [["o/r#1", 1]], records: { "o/r#5": record() } })).toEqual(ok(`every gate at its default; ${uses(1)}; ${PENDING}`));
        expect(await decided({ config: "not json", ages: [["o/r#1", 1]] })).toEqual(ok(`global gates not checked: the config cannot be read; ${uses(1)}`));
      });

      it("names a track whose event log cannot be read", async () => {
        const unread = "o/r#3: event log not readable, uses not counted";
        expect(await decided({ unreadable: "o__r__3.jsonl", ages: [["o/r#1", 1]], records: { "o/r#5": record() } })).toEqual(ok(`every gate at its default; ${uses(1)}; ${unread}; ${PENDING}`));
      });
    });

    it("still names a track's own gate when the config cannot be read", async () => {
      expect(await gates({ config: "not json", own: { autoMerge: true } })).toEqual(ok("global gates not checked: the config cannot be read; o/r#1: autoMerge is on"));
    });

    it("fails when the tracks cannot be read", async () => {
      expect(await gates({ tracks: "not json" })).toMatchObject({ status: "fail", detail: expect.stringContaining("tracks.json: not valid JSON") });
    });

    it("lets no control character through", async () => {
      const check = await gates({ records: { "o/r#5": record({ pr: "o/r#5\u001b[31m" }) } });
      expect(check).toEqual(ok("every gate at its default; o/r#5\\u001b[31m: gate record comment not posted yet"));
    });
  });

  describe("the triage check", () => {
    const NOW = Date.UTC(2026, 11, 20, 12);
    const HOUR = 60 * 60_000;
    const iso = (at: number) => new Date(at).toISOString();
    const STARTED = iso(NOW - 40 * HOUR);
    const HOLD = { since: iso(NOW - 25 * HOUR), startedAt: STARTED, reason: "typed-text" };

    /** The check at NOW: `pane` is tmux's answer on Klyro's own socket, "fails" when it cannot be asked; `runs` idle runs are recorded. */
    async function triage(options: { hold?: unknown; pane?: "alive" | "ended" | "none" | "fails"; startedAt?: string; waiting?: number; runs?: number; stopAfter?: number }) {
      const pane = options.pane ?? "alive";
      const run = fakeRunner((program, args) => {
        if (program !== "tmux" || args[0] === "-V") return allToolsWork(program, args);
        // Any other socket has no such session.
        if (args[0] !== "-L" || args[1] !== "klyro" || pane === "none") return { code: 1, stderr: "no server running" };
        if (pane === "fails") return { code: 1, stderr: "secret failure" };
        return args.includes("list-panes") ? { stdout: `klyro-triage|${pane === "ended" ? "1|0" : "0|"}|1\n` } : { code: 0 };
      }).run;
      const d = { ...(await deps({ run })), now: NOW };
      const state = (file: string, text: string) => writeFile(join(d.paths.stateDir, file), text);
      await mkdir(d.paths.configDir, { recursive: true });
      await mkdir(d.paths.stateDir, { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify({ timeZone: "UTC", selfImprovement: { triageStopAfter: options.stopAfter ?? 3 } }));
      await state("sessions.json", JSON.stringify({ version: 1, sessions: [{ name: "klyro-triage", role: "triage", ref: "friction", cwd: "/t", startedAt: options.startedAt ?? STARTED }] }));
      await state("friction.log", Array.from({ length: options.waiting ?? 2 }, (_, i) => `F-00000${i} | 2026-12-19 12:00:00 | w | x | - | - | open: -\n`).join(""));
      await state("triage-runs.jsonl", Array.from({ length: options.runs ?? 1 }, (_, i) => `${JSON.stringify({ at: NOW - (50 - i) * HOUR, pending: 1 })}\n`).join(""));
      if (options.hold !== undefined) await state("triage-held.json", typeof options.hold === "string" ? options.hold : JSON.stringify(options.hold));
      return (await runDoctor(d)).find((r) => r.name === "triage");
    }

    it("warns when a session has held a due triage back for more than a day, with the command that ends it", async () => {
      const check = await triage({ hold: { ...HOLD, note: "text of a session" } });
      expect(check).toEqual({
        name: "triage",
        status: "warn",
        detail: "held back since 2026-12-19 11:00 by the klyro-triage session started 2026-12-18 20:00: its input box holds text that was not sent; 2 friction entries wait",
        fixes: [{ kind: "command", command: "klyro session stop klyro-triage", why: "ends that session, so look at it first; the next hourly run then starts a new triage" }],
      });
    });

    it.each<[string, Parameters<typeof triage>[0]]>([
      ["a hold of 23 hours", { hold: { ...HOLD, since: iso(NOW - 23 * HOUR) } }],
      ["a session that has ended", { hold: HOLD, pane: "ended" }],
      ["a session that is gone", { hold: HOLD, pane: "none" }],
      ["a tmux that cannot be asked", { hold: HOLD, pane: "fails" }],
      ["a newer session", { hold: HOLD, startedAt: iso(NOW - HOUR) }],
      ["no waiting entry", { hold: HOLD, waiting: 0 }],
      ["no hold", {}],
      ["a file that is not JSON", { hold: "not json" }],
      ["an unknown reason", { hold: { ...HOLD, reason: "run this command" } }],
      ["a time that is no date-time", { hold: { ...HOLD, since: "yesterday" } }],
      ["a hold that begins in the future", { hold: { ...HOLD, since: iso(NOW + 48 * HOUR) } }],
    ])("does not warn for %s", async (_name, options) => {
      expect(await triage(options)).toEqual({ name: "triage", status: "ok", detail: "1 run recorded" });
    });

    it("does not count a run at work as an idle one, and shows only the stop rule's warning when both hold", async () => {
      expect(await triage({ runs: 1, stopAfter: 1 })).toMatchObject({ status: "ok" });
      expect(await triage({ runs: 1, stopAfter: 1, pane: "ended" })).toMatchObject({ status: "warn", detail: expect.stringContaining("paused: the last 1 runs") });
      const both = await triage({ runs: 2, stopAfter: 1, hold: HOLD });
      expect(both).toMatchObject({ status: "warn", detail: expect.stringMatching(/^paused: the last 1 runs/) });
      expect(both?.fixes).toHaveLength(1);
    });
  });

  it("warns on a tmux older than 3.2, which the web terminal needs", async () => {
    expect(["tmux 3.1c", "tmux 2.9", "tmux 1.0"].map(tmuxTooOld)).toEqual([true, true, true]);
    expect(["tmux 3.2", "tmux 3.8a", "tmux 4.0", "tmux master", "tmux next-3.6"].map(tmuxTooOld)).toEqual([false, false, false, false, false]);
    const d = await deps({ run: fakeRunner((program, args) => (program === "tmux" ? { code: 0, stdout: "tmux 3.1c\n" } : allToolsWork(program, args))).run });
    expect((await runDoctor(d)).find((r) => r.name === "tmux")).toMatchObject({ status: "warn", detail: "tmux 3.1c: the Sessions page's terminal needs tmux 3.2 or newer" });
  });

  it("fails an old Node, a missing tool, a broken config and an unsupported platform", async () => {
    const d = await deps({
      nodeVersion: "v24.11.0",
      platform: "win32",
      run: fakeRunner((program, args) => (program === "tmux" ? undefined : allToolsWork(program, args))).run,
    });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, '{"maxWorkingSessions": "lots"}');
    const failed = (await runDoctor(d)).filter((r) => r.status === "fail").map((r) => r.name);
    expect(failed).toEqual(["node", "platform", "tmux", "config", "jobs"]);
  });

  it("passes on Linux with the systemd units enabled, and warns when lingering is off", async () => {
    let linger = "yes";
    const show = "LoadState=loaded\nActiveState=active\nSubState=waiting\nUnitFileState=enabled\nExecMainStatus=0\nExecMainExitTimestampMonotonic=5\n";
    const run = fakeRunner((program, args) => {
      if (program === "systemctl") return { code: 0, stdout: show };
      if (program === "loginctl") return { code: 0, stdout: `${linger}\n` };
      return allToolsWork(program, args);
    }).run;
    const d = await deps({ platform: "linux", run });
    await signedInOnce(d);
    const home = dirname(d.paths.configDir);
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    for (const job of ["runner", "clerk", "inbox", "daily", "autoupdate"]) await writeFile(join(units, `klyro-${job}.service`), "");
    for (const job of ["runner", "clerk", "daily", "autoupdate"]) await writeFile(join(units, `klyro-${job}.timer`), "");
    const results = await runDoctor({ ...d, home });
    expect(results.filter((r) => r.status !== "ok")).toEqual([]);
    expect(results.find((r) => r.name === "platform")?.detail).toBe("linux, jobs via systemd");
    linger = "no";
    const jobs = (await runDoctor({ ...d, home })).find((r) => r.name === "jobs");
    expect(jobs).toMatchObject({ status: "warn", fixes: [{ kind: "command", command: "loginctl enable-linger $USER" }] });
    // The command is named once, in the fix, not again in the detail.
    expect(jobs?.detail).not.toContain("loginctl");
    expect(formatReport(jobs === undefined ? [] : [jobs]).match(/loginctl enable-linger/g)).toHaveLength(1);
    // With a job missing too, the two warnings and the fixes read as one line.
    await rm(join(units, "klyro-daily.service"));
    const both = (await runDoctor({ ...d, home })).find((r) => r.name === "jobs");
    expect(formatReport(both === undefined ? [] : [both])).toContain(
      "daily not scheduled; these jobs stop when you log out, and after a reboot; run `klyro install` and `loginctl enable-linger $USER`",
    );
    // Every command is needed, so the terminal joins them with "and".
    expect(fixText([{ kind: "command", command: "brew install gitleaks", why: "" }, { kind: "command", command: "brew install semgrep", why: "" }])).toBe("; run `brew install gitleaks` and `brew install semgrep`");
  });

  it("warns when the scheduled jobs are not installed", async () => {
    const d = await deps();
    const results = await runDoctor({ ...d, home: dirname(d.paths.configDir) });
    const jobs = results.find((r) => r.name === "jobs");
    expect(jobs).toMatchObject({ status: "warn", detail: "runner, clerk, inbox, daily, autoupdate not scheduled" });
    // The Health page shows a button for it; the terminal shows the command.
    expect(jobs?.fixes).toEqual([{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }]);
    expect(formatReport(results)).toContain("runner, clerk, inbox, daily, autoupdate not scheduled; run `klyro install`");
  });

  it("counts the egress job only while its setting is on", async () => {
    const d = await deps();
    const jobs = async () => (await runDoctor({ ...d, home: dirname(d.paths.configDir) })).find((r) => r.name === "jobs")?.detail;
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ sessions: { network: { egressProxy: true } } }));
    expect(await jobs()).toBe("runner, clerk, inbox, daily, autoupdate, egress not scheduled");
    await writeFile(d.paths.configFile, JSON.stringify({ sessions: { network: { egressProxy: false } } }));
    expect(await jobs()).toBe("runner, clerk, inbox, daily, autoupdate not scheduled");
  });

  it("checks Klyro's tailscale serve route only while remote access is on", async () => {
    const host = "mac.tail1234.ts.net";
    let serve: unknown = {};
    const run = fakeRunner((program, args) => {
      if (program !== "tailscale") return allToolsWork(program, args);
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.0.2"], DNSName: `${host}.`, UserID: 1 }, User: { "1": { LoginName: "o@x" } } }) };
      return { stdout: JSON.stringify(serve) };
    });
    const d = await deps({ run: run.run });
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toEqual({ name: "remote", status: "ok", detail: "off" });
    expect(run.calls.some((c) => c.program === "tailscale")).toBe(false);
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ remote: { enabled: true, login: "o@x" } }));
    await mkdir(d.paths.stateDir, { recursive: true });
    await writeFile(join(d.paths.stateDir, "remote-serve.json"), JSON.stringify({ host, port: 8443, backend: "http://127.0.0.1:6780", adopted: false, addedAt: "2026-12-10T12:00:00.000Z" }));
    const missing = (await runDoctor(d)).find((r) => r.name === "remote");
    expect(missing).toMatchObject({ status: "warn", detail: expect.stringContaining("missing") });
    expect(missing?.detail.endsWith("; full portal off")).toBe(true);
    serve = { TCP: { "8443": { HTTPS: true } }, Web: { [`${host}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } } };
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "ok", detail: `on for o@x: https://${host}:8443 → http://127.0.0.1:6780; no remote passkeys; full portal off` });
    await writeFile(d.paths.configFile, JSON.stringify({ remote: { enabled: true, login: "o@x", full: true } }));
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "ok", detail: `on for o@x: https://${host}:8443 → http://127.0.0.1:6780; no remote passkeys; full portal on` });
    await writeFile(d.paths.configFile, JSON.stringify({ remote: { enabled: true, login: "o@x" } }));
    serve = { TCP: { "8443": { HTTPS: true } }, Web: { [`${host}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } } } };
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "warn", detail: expect.stringContaining("points elsewhere") });
  });

  describe("identity", () => {
    const SECRET = DEVICE.credentialId;
    const PASSKEY = JSON.stringify({ id: SECRET, publicKey: "fake-public-key", counter: 0, registeredAt: "2026-12-10T12:00:00.000Z" });
    const CODE = "klyro identity code";
    const ON = "klyro config set identity.signIn true";

    /** The identity check over these files; `denied` files exist but may not be read. */
    const check = async (files: { config?: string; devices?: string; passkey?: string; denied?: ReadonlyArray<"devices" | "passkey"> }) => {
      const d = await deps();
      await mkdir(d.paths.configDir, { recursive: true });
      await mkdir(join(d.paths.stateDir, "identity"), { recursive: true });
      const at = { devices: join(d.paths.stateDir, "identity", "devices.json"), passkey: join(d.paths.stateDir, "passkey.json") };
      if (files.config !== undefined) await writeFile(d.paths.configFile, files.config);
      for (const name of ["devices", "passkey"] as const) {
        const text = files[name];
        if (text !== undefined) await writeFile(at[name], text);
        if (files.denied?.includes(name) === true) await chmod(at[name], 0o000);
      }
      const found = (await runDoctor(d)).find((r) => r.name === "identity");
      if (found === undefined) throw new Error("no identity check");
      const text = JSON.stringify(found);
      for (const hidden of [SECRET, DEVICE.label, d.paths.stateDir, d.paths.configDir, ".json"]) expect(text).not.toContain(hidden);
      expect(found.status).not.toBe("fail");
      return { status: found.status, detail: found.detail, commands: (found.fixes ?? []).map((f) => f.command) };
    };

    it("is ok once a sign-in device is recorded", async () => {
      expect(await check({ devices: DEVICES, passkey: PASSKEY })).toEqual({ status: "ok", detail: "sign-in on, with a sign-in device recorded", commands: [] });
    });

    it("warns with no device, and says what the first sign-in needs", async () => {
      const none = await check({});
      expect(none).toMatchObject({ status: "warn", commands: [CODE] });
      expect(none.detail).toMatch(/asks for a sign-in.*first one needs a one-time code.*registers your passkey/);
      const kept = await check({ config: JSON.stringify({ timeZone: "UTC" }), passkey: PASSKEY });
      expect(kept).toMatchObject({ status: "warn", commands: ["klyro passkey status", CODE] });
      expect(kept.detail).toMatch(/first one needs a one-time code.*registered passkey is yours/);
    });

    const signInOff = async () => {
      const d = await deps();
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify({ identity: { signIn: false } }));
      return d;
    };

    it("warns while sign-in is off, and says who is let in", async () => {
      const off = (remote: object) => check({ config: JSON.stringify({ identity: { signIn: false }, remote }), devices: DEVICES });
      const local = await off({});
      expect(local).toMatchObject({ status: "warn", commands: [ON] });
      const found = (await runDoctor(await signInOff())).find((r) => r.name === "identity");
      expect(found?.fixes).toEqual([{ kind: "page", page: "/settings", setting: "identity.signIn", label: expect.stringContaining(" in Settings"), command: "klyro config set identity.signIn true" }]);
      expect(formatReport(found === undefined ? [] : [found])).toMatch(/get in without a sign-in; run `klyro config set identity\.signIn true`$/);
      expect(local.detail).toContain("local programs");
      expect(local.detail).not.toContain("Tailscale");
      const remote = await off({ enabled: true });
      expect(remote).toMatchObject({ status: "warn", commands: [ON] });
      expect(remote.detail).toContain("over Tailscale");
      expect(remote.detail).not.toContain("full portal");
      const full = await off({ enabled: true, full: true });
      expect(full).toMatchObject({ status: "warn", commands: [ON] });
      expect(full.detail).toContain("the full portal is open to those devices");
      expect((await off({ full: true })).detail).toBe(local.detail);
    });

    it("warns about a device store or a passkey record it cannot use", async () => {
      expect(await check({ devices: "{", passkey: PASSKEY })).toMatchObject({ status: "warn", commands: ["klyro identity reset"] });
      const torn = await check({ passkey: "{" });
      expect(torn).toMatchObject({ status: "warn", commands: ["klyro passkey remove", CODE] });
      expect(torn.detail).toContain("the passkey was not checked");
    });

    // The superuser reads a file whatever its mode.
    it.skipIf(process.getuid?.() === 0)("is ok where it may not read them, and says what was not checked", async () => {
      const devices = await check({ devices: DEVICES, passkey: PASSKEY, denied: ["devices", "passkey"] });
      expect(devices).toMatchObject({ status: "ok", commands: [] });
      expect(devices.detail).toContain("the sign-in devices were not checked");
      const passkey = await check({ passkey: PASSKEY, denied: ["passkey"] });
      expect(passkey).toMatchObject({ status: "ok", commands: [] });
      expect(passkey.detail).toContain("the passkey was not checked");
      // A broken record beside an unreadable one still warns.
      expect((await check({ devices: DEVICES, passkey: "{", denied: ["devices"] })).status).toBe("warn");
      expect((await check({ devices: "{", passkey: PASSKEY, denied: ["passkey"] })).status).toBe("warn");
    });

    it("leaves a config that does not load to the config check", async () => {
      expect(await check({ config: "{" })).toEqual({ status: "ok", detail: "see the config check", commands: [] });
    });
  });

  it("reads the remote portal's TLS key exchange only while remote access is on", async () => {
    const host = "mac.tail1234.ts.net";
    let backend = "Running";
    const run = fakeRunner((program, args) => {
      if (program !== "tailscale") return allToolsWork(program, args);
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: backend, Self: { TailscaleIPs: ["100.64.0.2"], DNSName: `${host}.`, UserID: 1 }, User: { "1": { LoginName: "o@x" } } }) };
      return { stdout: "{}" };
    });
    const probed: Array<[string, number]> = [];
    let answer: () => Promise<KeyExchange> = async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" });
    const keyExchange = (h: string, p: number) => {
      probed.push([h, p]);
      return answer();
    };
    const d = await deps({ run: run.run, keyExchange, openssl: "3.5.7" });
    const check = async () => (await runDoctor(d)).find((r) => r.name === "key exchange");

    expect(await check()).toEqual({ name: "key exchange", status: "ok", detail: "remote access off; Klyro terminates no TLS itself" });
    expect(probed).toEqual([]);

    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ remote: { enabled: true, login: "o@x" } }));
    expect(await check()).toMatchObject({ status: "ok", detail: "not checked: see the remote check" });
    expect(probed).toEqual([]);
    await mkdir(d.paths.stateDir, { recursive: true });
    await writeFile(join(d.paths.stateDir, "remote-serve.json"), JSON.stringify({ host, port: 8443, backend: "http://127.0.0.1:6780", adopted: false, addedAt: "2026-12-10T12:00:00.000Z" }));

    expect(await check()).toEqual({ name: "key exchange", status: "ok", detail: `https://${host}:8443: TLSv1.3, X25519MLKEM768 (hybrid ML-KEM)` });
    expect(probed).toEqual([[host, 8443]]);
    // The remote and key exchange checks share one tailscale status read per doctor run.
    const statusReads = () => run.calls.filter((c) => c.program === "tailscale" && c.args[0] === "status").length;
    const before = statusReads();
    await runDoctor(d);
    expect(statusReads() - before).toBe(1);

    answer = async () => ({ protocol: "TLSv1.3", group: "X25519" });
    const classical = await check();
    expect(classical?.status).toBe("warn");
    expect(classical?.detail).toContain("update Tailscale");

    answer = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const refused = await check();
    expect(refused?.status).toBe("warn");
    expect(refused?.detail.startsWith("could not connect to https://")).toBe(true);
    expect(refused?.detail).toBe(`could not connect to https://${host}:8443: connect ECONNREFUSED`);

    backend = "Stopped";
    probed.length = 0;
    expect(await check()).toEqual({ name: "key exchange", status: "ok", detail: "not checked: see the remote check" });
    expect(probed).toEqual([]);
  });

  it("warns which quality gate scanners are missing, with install hints, and which one is required", async () => {
    const run = fakeRunner((program, args) => (program === "gitleaks" || program === "semgrep" ? undefined : allToolsWork(program, args))).run;
    const result = (await runDoctor(await deps({ run }))).find((r) => r.name === "scanners");
    expect(result?.status).toBe("warn");
    expect(result?.detail).toBe("not installed: gitleaks (required: klyro/security cannot pass without it), semgrep (optional)");
    // Installing a program is the owner's to do: shown as commands to copy, with why.
    expect(result?.fixes?.map((f) => (f.kind === "command" ? f.command : f.kind))).toEqual(["brew install gitleaks", "pipx install semgrep"]);
    expect(result?.fixes?.[1]).toMatchObject({ kind: "command", why: expect.stringContaining("(or `brew install semgrep`)") });
    const noCveLite = fakeRunner((program, args) => (program === "cve-lite" ? undefined : allToolsWork(program, args))).run;
    const optional = (await runDoctor(await deps({ run: noCveLite }))).find((r) => r.name === "scanners");
    expect(optional).toMatchObject({ status: "warn", detail: "not installed: cve-lite (optional)", fixes: [{ command: "brew install cve-lite-cli", why: expect.stringContaining("(or `npm install -g cve-lite-cli`)") }] });
  });

  it("warns when the API points are nearly used up", async () => {
    const low = { data: { ...viewerBody.data, rateLimit: { remaining: 10, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };
    const results = await runDoctor(await deps({ github: { fetch: fakeGraphQlFetch({ body: low }).fetch, throttle: false } }));
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "warn", detail: expect.stringContaining("resets") });
  });

  it("fails GitHub when no token exists, and never prints a token", async () => {
    const results = await runDoctor(
      await deps({ env: {}, run: fakeRunner((program, args) => (program === "gh" && args[0] === "auth" ? { code: 1 } : allToolsWork(program, args))).run }),
    );
    expect(results.find((r) => r.name === "github")).toEqual({
      name: "github",
      status: "fail",
      detail: new NoTokenError().message,
      fixes: [{ kind: "page", page: "/settings", setting: "providers.codeHost", label: "Sign in to GitHub in Settings", command: "gh auth login" }],
    });
    const report = formatReport(results);
    expect(report).toContain("; run `gh auth login`");
    expect(report).not.toContain("test-token");
  });

  it("does not say you are signed out when gh was only slow to answer", async () => {
    const slow = fakeRunner((program, args) => (program === "gh" && args[0] === "auth" ? { code: 124 } : allToolsWork(program, args))).run;
    const d = await deps({ env: {}, run: slow });
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(join(d.paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} }] }));
    const results = await runDoctor(d);
    expect(results.find((r) => r.name === "branch protection")).toMatchObject({ status: "warn", detail: "not checked: `gh auth token` did not answer within 30 seconds" });
    const github = results.find((r) => r.name === "github");
    expect(github).toEqual({
      name: "github",
      status: "warn",
      detail: "not checked: `gh auth token` did not answer within 30 seconds. The machine may be busy; run the checks again",
    });
  });

  it("fails the sandbox where workers cannot get it or Claude Code is too old, and warns where they run guard-only", async () => {
    const noBwrap = fakeRunner((program, args) => (program === "bwrap" ? undefined : allToolsWork(program, args))).run;
    const d = await deps({ platform: "linux", run: noBwrap });
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")).toMatchObject({ status: "fail", detail: expect.stringContaining("bubblewrap missing") });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }));
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")).toMatchObject({ status: "warn", detail: expect.stringContaining("guard-only") });

    // An older Claude Code would ignore the allowlist and write keys without a word: no worker starts.
    const old = await deps({ run: fakeRunner((program, args) => (program === "claude" ? { code: 0, stdout: "2.1.200 (Claude Code)" } : allToolsWork(program, args))).run });
    expect((await runDoctor(old)).find((r) => r.name === "sandbox")).toMatchObject({ status: "fail", detail: expect.stringContaining("older than 2.1.314") });
  });

  it("links a sandbox that is turned off to its setting, and one that is not available here to none", async () => {
    const sandbox = async (d: Awaited<ReturnType<typeof deps>>) => (await runDoctor(d)).find((r) => r.name === "sandbox");
    const off = await deps();
    await mkdir(dirname(off.paths.configFile), { recursive: true });
    await writeFile(off.paths.configFile, JSON.stringify({ sessions: { sandbox: { enabled: false } } }));
    expect(await sandbox(off)).toEqual({
      name: "sandbox",
      status: "warn",
      detail: "off (sessions.sandbox.enabled): workers run without deny rules or the Bash sandbox",
      fixes: [{ kind: "page", page: "/settings", setting: "sessions.sandbox.enabled", label: expect.stringContaining(" in Settings"), command: "klyro config set sessions.sandbox.enabled true" }],
    });
    const noBwrap = await deps({ platform: "linux", run: fakeRunner((program, args) => (program === "bwrap" ? undefined : allToolsWork(program, args))).run });
    expect((await sandbox(noBwrap))?.fixes).toBeUndefined();
    expect((await sandbox(await deps()))?.fixes).toBeUndefined();
  });

  it("links a snapshot folder Klyro cannot use to its setting, and a good one to none", async () => {
    const snapshots = async (dir: (d: Awaited<ReturnType<typeof deps>>) => string) => {
      const d = await deps();
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify({ snapshots: { dir: dir(d) } }));
      return (await runDoctor(d)).find((r) => r.name === "snapshots");
    };
    const link = { kind: "page", page: "/settings", setting: "snapshots.dir", label: expect.stringContaining(" in Settings"), command: "klyro config explain snapshots.dir" };
    const inside = await snapshots((d) => join(d.paths.stateDir, "snapshots"));
    expect(inside).toMatchObject({ status: "fail", detail: expect.stringContaining("is inside"), fixes: [link] });
    const good = await tempDir();
    const fine = await snapshots(() => good);
    expect(fine?.status).toBe("ok");
    expect(fine?.fixes).toBeUndefined();
    // A file in the folder's place.
    const plain = join(good, "plain");
    await writeFile(plain, "");
    expect(await snapshots(() => plain)).toMatchObject({ status: "fail", detail: expect.stringContaining("ENOTDIR"), fixes: [link] });
  });

  it("names only settings the catalogue explains", () => {
    for (const key of ["identity.signIn", "sessions.sandbox.enabled", "github.checksApp.id", "snapshots.dir", "runtimes.claude-code.command", "runtimes.cx.command"]) expect(settingHelp(key), key).toBeDefined();
  });

  it("keeps the sandbox probe and Claude Code's version for an hour", async () => {
    const { run, calls } = fakeRunner(allToolsWork);
    const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
    const probes = () => calls.filter((c) => c.program === "/usr/bin/sandbox-exec").length;
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")?.status).toBe("ok");
    await runDoctor({ ...d, now: (d.now ?? 0) + SANDBOX_CACHE_MS });
    expect(probes()).toBe(1);
    await runDoctor({ ...d, now: (d.now ?? 0) + SANDBOX_CACHE_MS + 1 });
    expect(probes()).toBe(2);
  });

  it("checks branch protection of every repo the tracks work in, and keeps the answer for hours", async () => {
    const requests: string[] = [];
    const protectedRules = [
      { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1 } },
      { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [{ context: "Tests" }] } },
    ];
    const answers: Record<string, { status: number; body: unknown }> = {
      "/repos/o/r": { status: 200, body: { default_branch: "main" } },
      "/repos/o/r/rules/branches/main": { status: 200, body: protectedRules },
      "/repos/o/r/branches/main/protection": { status: 404, body: { message: "Branch not protected" } },
      // Read once for both rules; nobody may bypass it.
      "/repos/o/r/rulesets/7": { status: 200, body: { name: "main", bypass_actors: [] } },
      "/repos/o/lib": { status: 200, body: { default_branch: "trunk" } },
      "/repos/o/lib/rules/branches/trunk": { status: 200, body: [] },
      "/repos/o/lib/branches/trunk/protection": {
        status: 200,
        body: { required_pull_request_reviews: { required_approving_review_count: 0 }, required_status_checks: null, enforce_admins: { enabled: false } },
      },
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/graphql") return new Response(JSON.stringify(viewerBody), { status: 200, headers: { "content-type": "application/json" } });
      const answer = answers[url.pathname] ?? { status: 404, body: { message: "Not Found" } };
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const d = await deps({ github: { fetch: fetchImpl, throttle: false }, now: Date.UTC(2026, 11, 10, 12) });
    // A track in o/r whose last read has a ticket in o/lib.
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(join(d.paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} }] }));
    const cache = new SearchCache({ dir: join(d.paths.cacheDir, "graphql"), clock: new FakeClock(), spacingMs: 0 });
    await cache.search(trackKey(parseTicketRef("o/r#1")), async () => ({ tickets: [{ ref: parseGitHubRef("o/lib#5") }] }));

    const check = async () => (await runDoctor(d)).find((r) => r.name === "branch protection");
    expect(await check()).toEqual({
      name: "branch protection",
      status: "warn",
      fixes: [expect.objectContaining({ kind: "setting", value: '["o/lib"]' })],
      detail:
        "o/lib trunk: pull requests need no approval, no status check is required, admins (classic protection does not include administrators) can bypass it. Add a branch ruleset that requires a pull request with at least one approval and your CI checks. Remove the bypass on GitHub, or keep it and stop this warning",
    });
    // Branch protection's own calls only: the github check reads /repos/o/r and /repos/o/lib on every run.
    const ownCalls = () => requests.filter((p) => p !== "/graphql" && p !== "/repos/o/r" && p !== "/repos/o/lib").length;
    // Each repo read: the github check's one per run, plus branch protection's default-branch read when it reads again.
    const repoReads = () => ["/repos/o/r", "/repos/o/lib"].map((path) => requests.filter((p) => p === path).length);
    const restCalls = ownCalls();
    expect(restCalls).toBe(5);
    expect(repoReads()).toEqual([2, 2]);
    // Read again within the cache time: no new GitHub calls.
    await check();
    expect(ownCalls()).toBe(restCalls);
    expect(repoReads()).toEqual([3, 3]);
    // Hours later the repos are read again.
    expect((await runDoctor({ ...d, now: (d.now ?? 0) + PROTECTION_CACHE_MS + 1 })).find((r) => r.name === "branch protection")?.status).toBe("warn");
    expect(ownCalls()).toBe(restCalls * 2);
    expect(repoReads()).toEqual([5, 5]);

    // An accepted bypass is left out; the missing rules still warn.
    const accept = (repos: string[]) => writeFile(d.paths.configFile, JSON.stringify({ github: { acceptedBypass: repos } }));
    await accept(["O/Lib"]);
    expect((await check())?.detail).toBe(
      "o/lib trunk: pull requests need no approval, no status check is required. Add a branch ruleset that requires a pull request with at least one approval and your CI checks",
    );
    // A bypass on top of full rules gets advice about the bypass alone.
    const later = { ...d, now: (d.now ?? 0) + 3 * PROTECTION_CACHE_MS };
    const checkLater = async () => (await runDoctor(later)).find((r) => r.name === "branch protection");
    answers["/repos/o/lib/rules/branches/trunk"] = { status: 200, body: protectedRules.map((r) => ({ ...r, ruleset_id: 8 })) };
    answers["/repos/o/lib/branches/trunk/protection"] = { status: 404, body: { message: "Branch not protected" } };
    answers["/repos/o/lib/rulesets/8"] = { status: 200, body: { name: "main", bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5 }, { actor_type: "OrganizationAdmin" }, { actor_type: "RepositoryRole", actor_id: 2 }, { actor_type: "Integration" }] } };
    await accept(["o/other"]);
    expect(await checkLater()).toMatchObject({
      status: "warn",
      detail: 'o/lib trunk: repository admins and organization admins and a repository role and an app (ruleset "main") can bypass it. Remove the bypass on GitHub, or keep it and stop this warning',
      // The button adds to the list as it is when pressed; the command shows it as of now.
      fixes: [{ kind: "setting", key: "github.acceptedBypass", value: '["o/lib"]', add: true, command: `klyro config set github.acceptedBypass '["o/other","o/lib"]'` }],
    });
    await accept(["o/lib"]);
    expect(await checkLater()).toMatchObject({
      status: "ok",
      detail: "o/lib, o/r: default branch requires a PR, an approval and status checks; bypass accepted for o/lib",
    });
  });

  it("names the providers in use and how many repos have their own code host", async () => {
    const providers = async (config: object) => {
      const d = await deps();
      await mkdir(dirname(d.paths.configFile), { recursive: true });
      await writeFile(d.paths.configFile, JSON.stringify(config));
      return (await runDoctor(d)).find((r) => r.name === "providers");
    };
    expect(await providers({ providers: { repoCodeHosts: { "o/a": "github", "o/b": "github" } } })).toMatchObject({
      status: "ok",
      detail: "tracker github, code host github, own code host for 2 repos; in use: github",
    });
    expect(await providers({ providers: { repoCodeHosts: { "o/a": "github" } } })).toMatchObject({
      status: "ok",
      detail: "tracker github, code host github, own code host for 1 repo; in use: github",
    });
  });

  it("checks the default providers when the config cannot be read, and still checks GitHub", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, "{ nope");
    const results = await runDoctor(d);
    expect(results.find((r) => r.name === "providers")).toMatchObject({
      status: "warn",
      detail: "not read: see the config check; checking the defaults (in use: github)",
    });
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "ok" });
  });

  it("never prints the GitHub token in the providers checks, signed in or not", async () => {
    const env = { GITHUB_TOKEN: "doctorSecret-test-token" };
    for (const fetch of [fakeGraphQlFetch({ body: viewerBody }).fetch, fakeGraphQlFetch({ status: 401, body: { message: "Bad credentials" } }).fetch]) {
      const results = await runDoctor(await deps({ env, github: { fetch, throttle: false } }));
      expect(results.map((r) => r.name)).toContain("github");
      expect(formatReport(results)).not.toContain("doctorSecret");
      expect(JSON.stringify(results)).not.toContain("doctorSecret");
    }
  });

  it("fails GitHub on bad credentials", async () => {
    const results = await runDoctor(
      await deps({ github: { fetch: fakeGraphQlFetch({ status: 401, body: { message: "Bad credentials" } }).fetch, throttle: false } }),
    );
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "fail" });
  });
});

describe("doctor: the AI runtime check", () => {
  /** A runner where the claude-code runtime's `--version` and `auth status --json` print these; every other tool works. */
  const runtimeRun = (version: { code?: number; stdout?: string; stderr?: string }, auth: { code?: number; stdout?: string; stderr?: string }, command = "claude") =>
    fakeRunner((program, args) => {
      if (program === command && args[0] === "--version") return version;
      if (program === command && args[0] === "auth") return auth;
      return allToolsWork(program, args);
    });
  const withConfig = async (d: DoctorDeps, config: unknown) => {
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify(config));
  };
  const check = async (d: DoctorDeps) => {
    const results = await runDoctor(d);
    return { result: results.find((r) => r.name === "runtime claude-code"), all: JSON.stringify(results) };
  };

  it("sits after tmux, where the claude row was, and is ok when signed in, keeping no account detail", async () => {
    const { run } = runtimeRun({ stdout: "2.1.350 (Claude Code)" }, { stdout: '{"loggedIn":true,"email":"a@b.c"}' });
    const results = await runDoctor(await deps({ run }));
    const names = results.map((r) => r.name);
    expect(names.indexOf("runtime claude-code")).toBe(names.indexOf("tmux") + 1);
    expect(names).not.toContain("claude");
    expect(results.find((r) => r.name === "runtime claude-code")).toEqual({ name: "runtime claude-code", status: "ok", detail: "Claude Code 2.1.350, signed in" });
    expect(JSON.stringify(results)).not.toContain("a@b.c");
  });

  it("fails a signed-out CLI with a link to its card, which leads to the sign-in, and Klyro's command", async () => {
    const { result } = await check(await deps({ run: runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":false}' }).run }));
    expect(result).toMatchObject({
      status: "fail",
      detail: "Claude Code (claude) 2.1.350 is not signed in",
      fixes: [{ kind: "page", page: "/settings", setting: "runtimes.claude-code.command", label: "Sign in to Claude Code in Settings", command: "klyro runtime sign-in claude-code" }],
    });
    expect(formatReport(result === undefined ? [] : [result])).toMatch(/is not signed in; run `klyro runtime sign-in claude-code`$/);
  });

  it("gives that link too beside the refusal of a role that names the runtime", async () => {
    const { run } = fakeRunner((program, args) => (program !== "codex" ? allToolsWork(program, args) : { stdout: args[0] === "--version" ? "codex-cli 0.180.0" : "Not logged in" }));
    const d = await deps({ run });
    await withConfig(d, { runtimes: { cx: { kind: "codex" } }, inbox: { blindPickRuntime: "cx" }, sessions: { manager: { runtime: "cx" } } });
    const result = (await runDoctor(d)).find((r) => r.name === "runtime cx");
    expect(result).toMatchObject({ status: "fail", detail: expect.stringContaining("manager cannot run on runtime cx") });
    expect(result?.fixes).toContainEqual({ kind: "page", page: "/settings", setting: "runtimes.cx.command", label: "Sign in to Codex CLI in Settings", command: "klyro runtime sign-in cx" });
  });

  it("fails a missing CLI with the install hint and a link to its command's setting", async () => {
    const { result } = await check(await deps({ run: runtimeRun({ code: 127 }, {}).run }));
    expect(result).toEqual({
      name: "runtime claude-code",
      status: "fail",
      detail: "claude not found or not working (Claude Code); install Claude Code: https://docs.claude.com/en/docs/claude-code/setup",
      fixes: [{ kind: "page", page: "/settings", setting: "runtimes.claude-code.command", label: expect.stringContaining(" in Settings"), command: "klyro config explain runtimes.claude-code.command" }],
    });
  });

  it("links a missing program to its own runtime's command, also beside a role it cannot run, and one with no such setting to none", async () => {
    const missing = async (id: string, config: unknown) => {
      const { run } = fakeRunner((program, args) => (program === "gone-cli" || program === "pi" ? { code: 127 } : allToolsWork(program, args)));
      const d = await deps({ run });
      await withConfig(d, config);
      return (await runDoctor(d)).find((r) => r.name === `runtime ${id}`);
    };
    const link = (id: string) => ({ kind: "page", page: "/settings", setting: `runtimes.${id}.command`, label: expect.stringContaining(" in Settings"), command: `klyro config explain runtimes.${id}.command` });
    const cx = { cx: { kind: "codex", command: "gone-cli" } };
    const blind = await missing("cx", { runtimes: cx, inbox: { blindPickRuntime: "cx" } });
    expect(blind).toMatchObject({ status: "fail", detail: expect.stringContaining("not found or not working"), fixes: [link("cx")] });
    const refused = await missing("cx", { runtimes: cx, sessions: { triage: { runtime: "cx" } } });
    expect(refused).toMatchObject({ status: "fail", detail: expect.stringContaining("triage cannot run on runtime cx"), fixes: [link("cx")] });
    const second = await missing("cc2", { runtimes: { cc2: { kind: "claude-code", command: "gone-cli" } }, sessions: { worker: { runtime: "cc2" } } });
    expect(second).toMatchObject({ status: "fail", fixes: [link("cc2")] });
    const local = { server: "openai-compatible", model: "tiny", baseUrl: "http://127.0.0.1:11434/v1" };
    const pi = await missing("desk", { runtimes: { desk: { kind: "local-pi", local } }, inbox: { blindPickRuntime: "desk" } });
    expect(pi).toMatchObject({ status: "fail", detail: expect.stringContaining("not found or not working") });
    expect(pi?.fixes).toBeUndefined();
  });

  it("warns on a CLI that is too old or cannot say, and fails one both signed out and too old", async () => {
    const old = await check(await deps({ run: runtimeRun({ stdout: "2.1.200 (Claude Code)" }, { stdout: '{"loggedIn":true}' }).run }));
    expect(old.result?.status).toBe("warn");
    expect(old.result?.detail).toContain("2.1.200");
    expect(old.result?.detail).toBe("Claude Code 2.1.200 is too old: Klyro needs 2.1.314 or newer");
    const unknown = await check(await deps({ run: runtimeRun({ stdout: "2.1.350" }, { code: 1, stderr: "error: unknown command 'auth'" }).run }));
    expect(unknown.result).toMatchObject({ status: "warn", detail: "Claude Code 2.1.350; could not tell whether it is signed in" });
    const both = await check(await deps({ run: runtimeRun({ stdout: "2.1.200" }, { stdout: '{"loggedIn":false}' }).run }));
    expect(both.result?.status).toBe("fail");
    expect(both.result?.detail).toContain("is not signed in");
  });

  it("warns on a version it cannot read, rather than showing ok", async () => {
    const { result } = await check(await deps({ run: runtimeRun({ stdout: "Claude Code" }, { stdout: '{"loggedIn":true}' }).run }));
    expect(result).toMatchObject({
      status: "warn",
      detail: "Claude Code (version unknown); could not read its version, so could not tell whether it is 2.1.314 or newer",
    });
    const neither = await check(await deps({ run: runtimeRun({ stdout: "Claude Code" }, { stdout: "error: unknown command 'auth'", code: 1 }).run }));
    expect(neither.result).toMatchObject({
      status: "warn",
      detail: "Claude Code (version unknown); could not read its version, so could not tell whether it is 2.1.314 or newer; could not tell whether it is signed in",
    });
  });

  it("runs the configured command, never a bare claude", async () => {
    const { run, calls } = runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":true}' }, "/opt/cc/bin/claude");
    const d = await deps({ run });
    await withConfig(d, { runtimes: { "claude-code": { kind: "claude-code", command: "/opt/cc/bin/claude" } } });
    expect((await check(d)).result?.status).toBe("ok");
    expect(calls).toContainEqual({ program: "/opt/cc/bin/claude", args: ["--version"] });
    expect(calls.some((c) => c.program === "claude")).toBe(false);
  });

  it("passes an odd command as one program, and names only the runtime's id in the fix", async () => {
    const odd = "/opt/my cc/cl'aude;x";
    const { run, calls } = runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":false}' }, odd);
    const d = await deps({ run });
    await withConfig(d, { runtimes: { "claude-code": { kind: "claude-code", command: odd } } });
    const { result } = await check(d);
    expect(calls).toContainEqual({ program: odd, args: ["auth", "status", "--json"] });
    expect(result?.fixes).toEqual([expect.objectContaining({ kind: "page", setting: "runtimes.claude-code.command", command: "klyro runtime sign-in claude-code" })]);
  });

  it("checks the default runtime when the config cannot be read", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, "{ nope");
    expect((await runDoctor(d)).map((r) => r.name)).toContain("runtime claude-code");
  });

  it("keeps no account detail in its cache or details, from good, truncated or failing output", async () => {
    const d = await deps({ run: runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":true,"email":"a@b.c","orgName":"Acme"}' }).run });
    expect((await check(d)).result?.status).toBe("ok");
    const cached = await readFile(join(d.paths.cacheDir, "runtime-probe.json"), "utf8");
    expect(cached).not.toContain("a@b.c");
    expect(cached).not.toContain("Acme");
    const truncated = '{"loggedIn":true,"email":"a@b.c"';
    for (const auth of [{ stdout: truncated }, { code: 1, stdout: truncated, stderr: truncated }]) {
      const { result, all } = await check(await deps({ run: runtimeRun({ stdout: "2.1.350" }, auth).run }));
      expect(result?.status).toBe("warn");
      expect(all).not.toContain("a@b.c");
    }
  });

  it("keeps an ok probe for 10 minutes, and probes a problem again on the next run", async () => {
    const ok = runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":true}' });
    const d = await deps({ run: ok.run, now: Date.UTC(2026, 11, 10, 12) });
    const probes = (calls: ReadonlyArray<{ program: string; args: readonly string[] }>) => calls.filter((c) => c.program === "claude" && c.args[0] === "auth").length;
    await runDoctor(d);
    await runDoctor({ ...d, now: (d.now ?? 0) + RUNTIME_PROBE_CACHE_MS });
    expect(probes(ok.calls)).toBe(1);
    await runDoctor({ ...d, now: (d.now ?? 0) + RUNTIME_PROBE_CACHE_MS + 1 });
    expect(probes(ok.calls)).toBe(2);

    const out = runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":false}' });
    const signedOut = await deps({ run: out.run, now: Date.UTC(2026, 11, 10, 12) });
    await runDoctor(signedOut);
    await runDoctor(signedOut);
    expect(probes(out.calls)).toBe(2);
  });

  describe("an opencode runtime", () => {
    const OC = { runtimes: { oc: MINIMAL_ENTRIES.opencode } };
    const USED = { ...OC, inbox: { blindPickRuntime: "oc" } };
    interface Scene {
      readonly config?: unknown;
      readonly version?: { code?: number; stdout?: string };
      readonly program?: boolean;
      readonly names?: readonly string[];
      readonly managed?: boolean;
      readonly holds?: boolean;
      readonly ripgrep?: boolean;
    }
    const findRipgrep = vi.fn<NonNullable<NonNullable<DoctorDeps["openCode"]>["findRipgrep"]>>();
    const ocChecks = async ({ config = USED, version = { stdout: "opencode v2.6.7\n" }, program = true, names = ["opencode-key"], managed = false, holds = true, ripgrep = true }: Scene = {}) => {
      findRipgrep.mockReset().mockResolvedValue(ripgrep ? { file: "/opt/rg", libraries: [] } : { reason: "rg (ripgrep) was not found; install ripgrep" });
      const { run } = fakeRunner((name, args) => (name === "/opt/oc/opencode" ? version : allToolsWork(name, args)));
      const secrets = new FakeSecretStore();
      for (const name of names) secrets.data.values.set(name, "a made-up value for this test");
      const d = await deps({
        run,
        secretStore: secrets,
        openCode: {
          findProgram: async () => (program ? { file: "/opt/oc/opencode" } : { reason: "none" }),
          refuseManaged: async () => {
            if (managed) throw new Error("/etc/opencode holds a managed configuration of OpenCode, which Klyro cannot turn off");
          },
          sandboxHolds: async () => ({ ok: holds, detail: holds ? "the sandbox holds" : "the sandbox does not hold" }),
          findRipgrep,
        },
      });
      await withConfig(d, config);
      const [read, readAll] = [vi.spyOn(secrets, "read"), vi.spyOn(secrets, "readAll")];
      const results = await runDoctor(d);
      // The runtime's check reads the names alone. The `secret store` check opens the store once, when it has a name.
      expect(read).not.toHaveBeenCalled();
      expect(readAll).toHaveBeenCalledTimes(names.length > 0 ? 1 : 0);
      return results.filter((r) => r.name === "runtime oc");
    };

    it("is ok in one check with a version, a stored key and a sandbox that holds", async () => {
      expect(await ocChecks()).toEqual([{ name: "runtime oc", status: "ok", detail: expect.stringContaining("OpenCode 2.6.7") }]);
      // The blind pick reads no folder.
      expect(findRipgrep).not.toHaveBeenCalled();
    });

    it("looks for rg while a helper is bound to it, and fails with what to install", async () => {
      const config = { ...OC, sessions: { agentRuntimes: { "klyro-code-reviewer": "oc" } } };
      expect(await ocChecks({ config })).toEqual([{ name: "runtime oc", status: "ok", detail: expect.stringContaining("rg starts in it") }]);
      expect(findRipgrep).toHaveBeenCalledOnce();
      expect(await ocChecks({ config, ripgrep: false })).toEqual([expect.objectContaining({ status: "fail", detail: expect.stringContaining("install ripgrep") })]);
      expect(await ocChecks({ config, holds: false })).toEqual([expect.objectContaining({ status: "fail", detail: expect.stringContaining("does not hold") })]);
      expect(findRipgrep).not.toHaveBeenCalled();
    });

    it.each<[string, Scene, string]>([
      ["there is no program", { program: false }, "opencode not found or not working"],
      ["the version is 3.0.0", { version: { stdout: "opencode v3.0.0" } }, "Klyro knows OpenCode 2 only"],
      ["the secret is missing", { names: ["other"] }, "klyro secret set opencode-key"],
      ["a managed configuration exists", { managed: true }, "holds a managed configuration of OpenCode"],
      ["the sandbox does not hold", { holds: false }, "the sandbox does not hold"],
    ])("fails when %s", async (_what, scene, text) => {
      const checks = await ocChecks(scene);
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ status: "fail", detail: expect.stringContaining(text) });
    });

    it.each<[string, string]>([
      ["is too old", "opencode v2.6.6"],
      ["cannot be read", "something else"],
    ])("warns when the version %s", async (_what, stdout) => {
      expect(await ocChecks({ version: { stdout } })).toEqual([expect.objectContaining({ status: "warn" })]);
    });

    it("has no check of it while nothing uses it", async () => {
      expect(await ocChecks({ config: OC })).toEqual([]);
      expect(await ocChecks({ config: OC, program: false, managed: true, holds: false })).toEqual([]);
    });
  });

  describe("a local runtime", () => {
    const REC = { runtimes: { flint: { kind: "local-pi", local: { server: "rec", model: "flint" } } } };
    const USED = { ...REC, inbox: { blindPickRuntime: "flint" } };
    const ready = { stdout: JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 4096 }) };
    const recCheck = async (config: unknown, status: { code?: number; stdout?: string }) => {
      const { run, calls } = fakeRunner((program, args) => (program === "rec" ? status : allToolsWork(program, args)));
      const d = await deps({ run });
      await withConfig(d, config);
      const checks = (await runDoctor(d)).filter((r) => r.name.includes("flint"));
      return { checks, probes: () => calls.filter((c) => c.program === "rec").length, d };
    };

    it("is ok with no sign-in when the blind pick uses it, in one check and one probe", async () => {
      const { checks, probes, d } = await recCheck(USED, ready);
      expect(checks).toEqual([{ name: "runtime flint", status: "ok", detail: expect.stringMatching(/^Local Pi \(version unknown\); Rec serves flint, context 4096 tokens/) }]);
      expect(checks[0]?.detail).not.toContain("signed in");
      expect(probes()).toBe(1);
      // Never kept: the owner may stop the server at any time.
      await runDoctor(d);
      expect(probes()).toBe(2);
    });

    it("fails when it is stopped and the blind pick uses it, and names the step", async () => {
      const { checks } = await recCheck(USED, { code: 3, stdout: "private diagnostics" });
      expect(checks).toEqual([{ name: "runtime flint", status: "fail", detail: "Local Pi (version unknown) is not ready: `rec status` exited 3; start Flint in Rec" }]);
    });

    it("is ok and says so when it is stopped or not installed and nothing uses it", async () => {
      const stopped = await recCheck(REC, { stdout: '{"ready":false}' });
      expect(stopped.checks).toEqual([{ name: "runtime flint", status: "ok", detail: "only `klyro local-ask` uses it; Local Pi (version unknown) is not ready: Rec says Flint is not ready; start Flint in Rec" }]);
      expect(stopped.probes()).toBe(1);
      const missing = await recCheck(REC, { code: 127 });
      expect(missing.checks).toEqual([{ name: "runtime flint", status: "ok", detail: expect.stringMatching(/^only `klyro local-ask` uses it; rec not found or not working/) }]);
    });

    it("reports Pi's version and the versions known to work, and does not fail another one", async () => {
      vi.stubGlobal("fetch", () => {
        throw new Error("the global fetch was used");
      });
      try {
        const { run } = fakeRunner((program, args) => (program === "pi" ? { stdout: "9.9.9\n" } : allToolsWork(program, args)));
        const d = await deps({ run, localFetch: async () => Response.json({ data: [{ id: "tiny" }] }) });
        await withConfig(d, { runtimes: { desk: { kind: "local-pi", local: { server: "openai-compatible", model: "tiny", baseUrl: "http://127.0.0.1:11434/v1" } } }, inbox: { blindPickRuntime: "desk" } });
        expect((await runDoctor(d)).find((r) => r.name === "runtime desk")).toEqual({
          name: "runtime desk",
          status: "ok",
          detail: "Local Pi 9.9.9; known to work with Pi 1.10.0; http://127.0.0.1:11434/v1 lists tiny",
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("a codex runtime with a local model", () => {
    const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
    const bound = { sessions: { agentRuntimes: { "klyro-code-reviewer": "desk" } } };

    async function row({ uses = {}, up = true, env = {} }: { uses?: object; up?: boolean; env?: Record<string, string> }) {
      const { run, calls } = fakeRunner((program, args) =>
        program !== "codex" ? allToolsWork(program, args) : { stdout: args[0] === "--version" ? "codex-cli 0.180.0\n" : HELPER_ISOLATED },
      );
      const base = await deps({ run, localFetch: async () => { if (!up) throw new Error("off"); return Response.json({ data: [{ id: "tiny" }] }); } });
      const d = { ...base, env: { ...base.env, HOME: await tempDir(), ...env } };
      await withConfig(d, { runtimes: { desk: { kind: "codex", localModel } }, ...uses });
      const found = (await runDoctor(d)).find((r) => r.name === "runtime desk");
      expect(calls.filter((call) => call.program === "codex" && call.args[0] === "login")).toEqual([]);
      return found ?? expect.fail("no row");
    }

    it("fails for a stopped server only when something uses it", async () => {
      expect(await row({ uses: bound, up: false })).toMatchObject({ status: "fail", detail: expect.stringContaining("no model server answers at http://127.0.0.1:11434/v1") });
      expect(await row({ up: false })).toMatchObject({ status: "ok", detail: expect.stringMatching(/^nothing uses it; .*no model server answers/) });
    });

    it("names the address and the model, says what it cannot see, and asks for no sign-in", async () => {
      for (const env of [{}, { CODEX_HOME: "/klyro-test/codex" }] as Record<string, string>[]) {
        const { status, detail } = await row({ uses: bound, env });
        expect(status, detail).toBe("ok");
        expect(detail).toContain("http://127.0.0.1:11434/v1 lists tiny; Klyro does not see how much context the server really gives it");
        expect(detail).not.toMatch(/sign|log ?in|CODEX_HOME/i);
      }
    });

    it("asks for no sign-in for a worker on it either", async () => {
      vi.mocked(sessionSandboxReadiness).mockResolvedValue({ ok: false, detail: "it did not hold" });
      const { status, detail, fixes } = await row({ uses: { sessions: { worker: { runtime: "desk", allowPreviewRuntime: true } } } });
      expect(status, detail).toBe("ok");
      expect(detail).not.toMatch(/sign|log ?in/i);
      expect(fixes ?? []).toEqual([]);
    });

    describe("the kept answer of the sandbox check with a worker on it", () => {
      const NOW = Date.UTC(2026, 11, 10, 12);
      /** Doctor's sandbox row for a worker on `local`, or on plain Codex for null, and how often the check ran. */
      async function setUp(held = true) {
        const readiness = vi.mocked(sessionSandboxReadiness);
        readiness.mockReset();
        readiness.mockImplementation(async () => ({ ok: held, detail: held ? "it held" : "it did not hold" }));
        const server = { up: true };
        const called = `data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", namespace: "mcp__klyro", name: "run", arguments: '{"command":"x"}' } })}\n\ndata: {"type":"response.completed"}\n\n`;
        const localFetch: typeof fetch = async (_url, init) => {
          if (!server.up) throw new Error("off");
          return init?.method === "POST" ? new Response(called) : Response.json({ data: [{ id: "tiny" }, { id: "big" }] });
        };
        const base = await deps({ localFetch, home: await tempDir() });
        const sandbox = async (local: object | null = localModel, at = 0) => {
          const d = { ...base, now: NOW + at, paths: { ...base.paths, configFile: join(await tempDir(), "config.json") } };
          await withConfig(d, { runtimes: { desk: { kind: "codex", ...(local === null ? {} : { localModel: local }) } }, sessions: { worker: { runtime: "desk", allowPreviewRuntime: true } } });
          return (await runDoctor(d)).find((r) => r.name === "sandbox");
        };
        return { readiness, server, sandbox };
      }
      const OK = { name: "sandbox", status: "ok", detail: "it held. The model server called Klyro's tool" };

      it("is not used for another address, model or context, nor without localModel", async () => {
        const { readiness, sandbox } = await setUp();
        expect(await sandbox()).toEqual(OK);
        expect(await sandbox()).toEqual(OK);
        expect(readiness).toHaveBeenCalledTimes(1);
        let ran = 1;
        for (const other of [{ ...localModel, baseUrl: "http://127.0.0.1:1234/v1" }, { ...localModel, model: "big" }, { ...localModel, contextTokens: 131_072 }, null, localModel]) {
          expect(await sandbox(other)).toEqual(other === null ? { ...OK, detail: "it held" } : OK);
          expect(readiness).toHaveBeenCalledTimes((ran += 1));
        }
      });

      it("is asked again after 5 minutes when it failed, and after an hour when it did not", async () => {
        const { readiness, server, sandbox } = await setUp();
        server.up = false;
        const down = await sandbox();
        expect(down).toEqual({ name: "sandbox", status: "fail", detail: "no worker starts on runtime desk: no model server answers at http://127.0.0.1:11434/v1; start it" });
        expect(down?.detail).not.toMatch(/sandbox/i);
        server.up = true;
        expect(await sandbox(localModel, LOCAL_MODEL_RETRY_MS)).toEqual(down);
        const good = LOCAL_MODEL_RETRY_MS + 1;
        expect(await sandbox(localModel, good)).toEqual(OK);
        expect(await sandbox(localModel, good + SANDBOX_CACHE_MS)).toEqual(OK);
        expect(readiness).toHaveBeenCalledTimes(2);
        await sandbox(localModel, good + SANDBOX_CACHE_MS + 1);
        expect(readiness).toHaveBeenCalledTimes(3);
        expect(LOCAL_MODEL_RETRY_MS).toBe(300_000);
      });

      it("keeps the text of a sandbox that did not hold", async () => {
        const { sandbox } = await setUp(false);
        expect(await sandbox()).toEqual({ name: "sandbox", status: "fail", detail: "it did not hold; no worker starts without it, whatever sessions.sandbox.whenUnavailable says" });
      });

      it("is shared by two checks at once, but not by two with different settings", async () => {
        for (const [second, times] of [[localModel, 1], [{ ...localModel, model: "big" }, 2]] as const) {
          const { readiness, sandbox } = await setUp();
          let release = () => {};
          const gate = new Promise<void>((resolve) => (release = resolve));
          readiness.mockImplementation(async () => { await gate; return { ok: true, detail: "it held" }; });
          const both = Promise.all([sandbox(), sandbox(second)]);
          await vi.waitFor(() => expect(readiness).toHaveBeenCalledTimes(times));
          release();
          expect(await both).toEqual([OK, OK]);
          expect(readiness).toHaveBeenCalledTimes(times);
        }
      });
    });
  });

  it("keeps the entries of two runtimes probed in one run, so neither runs again within 10 minutes", async () => {
    const { run, calls } = fakeRunner((program, args) => (program === "/x/claude" ? allToolsWork("claude", args) : allToolsWork(program, args)));
    const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
    await withConfig(d, { runtimes: { cc2: { kind: "claude-code", command: "/x/claude" } }, sessions: { worker: { runtime: "cc2" } } });
    const first = await runDoctor(d);
    expect(first.filter((r) => r.name.startsWith("runtime ")).map((r) => [r.name, r.status])).toEqual([
      ["runtime cc2", "ok"],
      ["runtime claude-code", "ok"],
    ]);
    const cached = JSON.parse(await readFile(join(d.paths.cacheDir, "runtime-probe.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(cached).sort()).toEqual(["cc2", "claude-code"]);
    await runDoctor({ ...d, now: (d.now ?? 0) + 60_000 });
    const auth = (program: string) => calls.filter((c) => c.program === program && c.args[0] === "auth").length;
    expect([auth("/x/claude"), auth("claude")]).toEqual([1, 1]);
  });

  it("drops the entry of a runtime no longer in use once it is older than 10 minutes", async () => {
    const { run } = fakeRunner((program, args) => (program === "/x/claude" ? allToolsWork("claude", args) : allToolsWork(program, args)));
    const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
    await withConfig(d, { runtimes: { cc2: { kind: "claude-code", command: "/x/claude" } }, sessions: { worker: { runtime: "cc2" } } });
    await runDoctor(d);
    await withConfig(d, { runtimes: { cc2: { kind: "claude-code", command: "/x/claude" } } });
    const keys = async () => Object.keys(JSON.parse(await readFile(join(d.paths.cacheDir, "runtime-probe.json"), "utf8")) as Record<string, unknown>).sort();
    await runDoctor({ ...d, now: (d.now ?? 0) + RUNTIME_PROBE_CACHE_MS });
    expect(await keys()).toEqual(["cc2", "claude-code"]);
    await runDoctor({ ...d, now: (d.now ?? 0) + RUNTIME_PROBE_CACHE_MS + 1 });
    expect(await keys()).toEqual(["claude-code"]);
  });

  it("keeps the check's result when the cache folder cannot be written", async () => {
    const d = await deps();
    await mkdir(dirname(d.paths.cacheDir), { recursive: true });
    await writeFile(d.paths.cacheDir, "a file, not a folder");
    const { result } = await check(d);
    expect(result).toMatchObject({ status: "ok", detail: "Claude Code 2.1.336, signed in" });
  });

  it("probes again for a changed command", async () => {
    const { run, calls } = fakeRunner(allToolsWork);
    const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
    await runDoctor(d);
    await withConfig(d, { runtimes: { "claude-code": { kind: "claude-code", command: "/opt/cc/claude" } } });
    await runDoctor(d);
    expect(calls.filter((c) => c.program === "/opt/cc/claude" && c.args[0] === "auth")).toHaveLength(1);
  });

  it("ignores a cache file that does not parse or has the wrong shape", async () => {
    for (const text of ["not json", '{"claude-code":{"installed":"yes"}}', '{"claude-code":{"at":0,"command":"claude","probe":{"installed":"yes"}}}', "[]"]) {
      const { run, calls } = runtimeRun({ stdout: "2.1.350" }, { stdout: '{"loggedIn":true}' });
      const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
      await mkdir(d.paths.cacheDir, { recursive: true });
      await writeFile(join(d.paths.cacheDir, "runtime-probe.json"), text);
      const { result, all } = await check(d);
      expect(result, text).toMatchObject({ status: "ok" });
      expect(calls.some((c) => c.program === "claude" && c.args[0] === "auth")).toBe(true);
      expect(all).not.toContain("not json");
    }
  });
});

describe("resolveToken", () => {
  it("prefers GITHUB_TOKEN, then GH_TOKEN, then gh auth token", async () => {
    const gh = fakeRunner(() => ({ code: 0, stdout: "from-gh\n" }));
    expect(await resolveToken({ GITHUB_TOKEN: "a", GH_TOKEN: "b" }, gh.run)).toEqual({ token: "a", source: "GITHUB_TOKEN" });
    expect(await resolveToken({ GH_TOKEN: " b " }, gh.run)).toEqual({ token: "b", source: "GH_TOKEN" });
    expect(await resolveToken({}, gh.run)).toEqual({ token: "from-gh", source: "gh auth token" });
    expect(gh.calls).toEqual([{ program: "gh", args: ["auth", "token"] }]);
  });
});

describe("GitHub client", () => {
  it("sends the token and reads the viewer", async () => {
    const fake = fakeGraphQlFetch({ body: viewerBody });
    const client = createGitHubClient({ outgoing: undefined, token: "secret", fetch: fake.fetch, onWarn: () => {}, throttle: false });
    expect((await fetchViewer(client)).login).toBe("octo");
    expect(fake.requests[0]).toEqual({ url: "https://api.github.com/graphql", authorization: "token secret" });
  });
});

describe("formatReport", () => {
  it("aligns names and marks failures", () => {
    expect(
      formatReport([
        { name: "node", status: "ok", detail: "v22" },
        { name: "github", status: "fail", detail: "no token" },
      ]),
    ).toBe("ok    node    v22\nFAIL  github  no token");
  });
});

describe("doctor's klyro check", () => {
  const HEAD = "a".repeat(40);
  const OLD = "b".repeat(40);
  const TARGET = "c".repeat(40);

  async function freshness(answers: { behind?: string; target?: boolean; upstream?: boolean; fetch?: boolean; git?: boolean; stamp?: object | undefined }) {
    const root = dirname((await tempPaths()).configDir);
    if (answers.stamp !== undefined) {
      await mkdir(join(root, "dist"), { recursive: true });
      await writeFile(join(root, "dist", "build.json"), JSON.stringify(answers.stamp));
    }
    const run = fakeRunner((program, args) => {
      if (program !== "git") return allToolsWork(program, args);
      if (answers.git === false) return { code: 128, stderr: "fatal: not a git repository" };
      const command = args.slice(2).join(" ");
      if (command === "rev-parse --show-toplevel") return { code: 0, stdout: `${root}\n` };
      if (command === "rev-parse HEAD") return { code: 0, stdout: `${HEAD}\n` };
      if (command.startsWith("rev-parse --abbrev-ref")) return answers.upstream === false ? { code: 128, stderr: "no upstream" } : { code: 0, stdout: "origin/main\n" };
      if (command === "fetch --quiet") return answers.fetch === false ? { code: 128, stderr: "offline" } : { code: 0 };
      if (command.endsWith("rev-parse --verify @{u}^{commit}")) return answers.target === false ? { code: 128, stderr: "fatal: bad object" } : { code: 0, stdout: `${TARGET}\n` };
      if (command === `rev-list --count HEAD..${TARGET}`) return { code: 0, stdout: `${answers.behind ?? "0"}\n` };
      return allToolsWork(program, args);
    }).run;
    const d = await deps({ run, root });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ updates: { channel: "branch" } }));
    const results = await runDoctor(d);
    return { root, check: results.find((r) => r.name === "klyro") };
  }

  it("is ok on a current clone and build", async () => {
    const { root, check } = await freshness({ stamp: { commit: HEAD, dirty: false } });
    expect(check).toEqual({ name: "klyro", status: "ok", detail: `aaaaaaa in ${root}, tracking origin/main` });
  });

  it("warns when the clone is behind or dist/ is from another commit", async () => {
    const { check } = await freshness({ behind: "3", stamp: { commit: OLD, dirty: false } });
    expect(check?.status).toBe("warn");
    expect(check?.detail).toBe("3 commits behind origin/main; dist/ was built from bbbbbbb but the checkout is at aaaaaaa");
    expect(check?.fixes).toEqual([{ kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" }]);
  });

  it("warns on a build with no stamp, and says when the remote could not be fetched", async () => {
    expect((await freshness({ fetch: false })).check?.detail).toBe("dist/ has no build stamp");
    const offline = await freshness({ fetch: false, stamp: { commit: HEAD, dirty: true } });
    expect(offline.check?.detail).toBe(`aaaaaaa in ${offline.root}, tracking origin/main (could not fetch it), built with local changes`);
  });

  it("says a behind count may be stale when the fetch failed", async () => {
    const { check } = await freshness({ behind: "1", fetch: false, stamp: { commit: HEAD, dirty: false } });
    expect(check?.detail).toBe("1 commit behind origin/main as last fetched (could not fetch it now)");
  });

  it("gives no count when the target cannot be read, and is otherwise the same", async () => {
    const { root, check } = await freshness({ behind: "3", target: false, stamp: { commit: HEAD, dirty: false } });
    expect(check).toEqual({ name: "klyro", status: "ok", detail: `aaaaaaa in ${root}, tracking origin/main` });
  });

  it("skips a folder that is not a git checkout and a branch with no upstream", async () => {
    const plain = await freshness({ git: false });
    expect(plain.check).toEqual({ name: "klyro", status: "ok", detail: `${plain.root} is not a git checkout; not checked` });
    const local = await freshness({ upstream: false, stamp: { commit: HEAD, dirty: false } });
    expect(local.check?.detail).toBe(`aaaaaaa in ${local.root}`);
  });
});

describe("doctor's klyro command check", () => {
  /** Runs doctor on a clone at `root` whose dist/bin.js has `mode`, or none. */
  async function entryCheck(root: string, mode: number | undefined) {
    if (mode !== undefined) {
      await mkdir(join(root, "dist"), { recursive: true });
      await writeFile(join(root, "dist", "bin.js"), "");
      await chmod(join(root, "dist", "bin.js"), mode);
    }
    const results = await runDoctor(await deps({ root }));
    return { results, check: results.find((r) => r.name === "klyro command") };
  }

  it("warns when dist/bin.js is not executable, with a chmod fix", async () => {
    const root = dirname((await tempPaths()).configDir);
    const entry = join(root, "dist", "bin.js");
    const { results, check } = await entryCheck(root, 0o644);
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("is not executable");
    expect(check?.detail).toBe(`${entry} is not executable, so the linked \`klyro\` command fails with "permission denied"`);
    expect(check?.fixes).toEqual([
      {
        kind: "command",
        command: `chmod +x '${entry}'`,
        why: "makes the linked klyro command run again; builds and updates set it themselves from now on",
      },
    ]);
    expect(formatReport(results)).toContain(`chmod +x '${entry}'`);
  });

  it("keeps a root with a quote inside the fix's single quotes", async () => {
    const root = await mkdtemp(join(tmpdir(), "klyro-it's-"));
    try {
      const { check } = await entryCheck(root, 0o644);
      expect(check?.fixes).toEqual([expect.objectContaining({ kind: "command", command: `chmod +x '${root.replaceAll("'", "'\\''")}/dist/bin.js'` })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is ok when dist/bin.js is executable or missing", async () => {
    const root = dirname((await tempPaths()).configDir);
    const entry = join(root, "dist", "bin.js");
    expect((await entryCheck(root, undefined)).check).toEqual({ name: "klyro command", status: "ok", detail: `no ${entry}; not checked` });
    expect((await entryCheck(root, 0o755)).check).toEqual({ name: "klyro command", status: "ok", detail: `${entry} is executable` });
  });

  it("is not run without a root", async () => {
    expect((await runDoctor(await deps())).map((r) => r.name)).not.toContain("klyro command");
  });

  it("comes right after the klyro check", async () => {
    const root = dirname((await tempPaths()).configDir);
    const names = (await entryCheck(root, 0o755)).results.map((r) => r.name);
    expect(names.indexOf("klyro command")).toBe(names.indexOf("klyro") + 1);
  });
});

describe("doctor's verify check", () => {
  const AT = "2026-12-26T09:30:00.000Z";
  const LOCK = '{"lockfileVersion":3}\n';
  const HASH = createHash("sha512").update(LOCK).digest("hex");
  const FIX: NonNullable<CheckResult["fixes"]>[number] = { kind: "command", command: "klyro verify", why: "checks again and shows what is wrong; it can take a while and uses the network" };
  const BUILD = { commit: "a".repeat(40), dirty: false };
  const checksOf = (dependencies: string, signatures: string, release: string = "pass", reason?: string) => [
    { name: "dependencies", status: dependencies, detail: "" },
    { name: "signatures", status: signatures, detail: "" },
    { name: "release", status: release, detail: "", ...(reason !== undefined ? { reason } : {}) },
  ];
  const PASSED = checksOf("pass", "pass");
  const AFTER = checksOf("pass", "pass", "fail", "not-at-release");
  const FAILED = checksOf("fail", "pass");
  const withBuild = (status: string, checks = PASSED) => [...checks, { name: "build", status, detail: "" }];
  const DIFFERS = withBuild("warn");

  interface Case {
    /** Fields of verify.json that differ from a passed run about this clone; undefined leaves one out. */
    readonly fields?: Record<string, unknown>;
    /** What is in the place of verify.json instead. */
    readonly file?: "none" | "folder" | "not JSON";
    /** The clone has no package-lock.json. */
    readonly noLock?: boolean;
    /** The clone has no dist/build.json. */
    readonly noBuild?: boolean;
  }
  type Expected = Omit<CheckResult, "name">;

  /** A clone and a state folder set up for one case, with a runner that records its calls. */
  async function setUp({ fields = {}, file, noLock = false, noBuild = false }: Case) {
    const root = await tempDir();
    if (!noLock) await writeFile(join(root, "package-lock.json"), LOCK);
    await mkdir(join(root, "dist"));
    if (!noBuild) await writeFile(join(root, "dist", "build.json"), JSON.stringify(BUILD));
    const { run, calls } = fakeRunner(allToolsWork);
    const d = await deps({ run, root });
    const kept = join(d.paths.stateDir, "verify.json");
    await mkdir(d.paths.stateDir, { recursive: true });
    if (file === "folder") await mkdir(kept);
    else if (file === "not JSON") await writeFile(kept, "{");
    else if (file === undefined) await writeFile(kept, JSON.stringify({ at: AT, root, lock: HASH, build: BUILD, checks: PASSED, ...fields }));
    return { d, calls, root };
  }

  const UNREADABLE: Expected = { status: "warn", detail: "the last result cannot be read", fixes: [FIX] };
  const CHANGED = "but the dependencies changed since; `klyro verify` checks again";
  const REBUILT = "but Klyro's build changed since; `klyro verify` checks again";
  const UNKNOWN = "but it is not known whether that still fits what is installed; `klyro verify` checks again";
  const CASES: ReadonlyArray<readonly [string, Case, Expected]> = [
    ["no file", { file: "none" }, { status: "ok", detail: "never run; `klyro verify` checks this install" }],
    ["a folder in its place", { file: "folder" }, UNREADABLE],
    ["no JSON", { file: "not JSON" }, UNREADABLE],
    ["no root", { fields: { root: undefined } }, UNREADABLE],
    ["a lock that is a number", { fields: { lock: 1 } }, UNREADABLE],
    ["an unknown status", { fields: { checks: checksOf("pass", "skipped") } }, UNREADABLE],
    ["an at that is no date", { fields: { at: "yesterday" } }, UNREADABLE],
    ["no checks", { fields: { checks: [] } }, UNREADABLE],
    ["checks without signatures", { fields: { checks: PASSED.slice(0, 1) } }, UNREADABLE],
    ["dependencies twice", { fields: { checks: [PASSED[0], PASSED[0]] } }, UNREADABLE],
    ["an unknown check", { fields: { checks: [...PASSED, { name: "other", status: "pass", detail: "" }] } }, UNREADABLE],
    ["another clone", { fields: { root: "/klyro-test/other", checks: FAILED } }, { status: "ok", detail: "the last run checked another clone; `klyro verify` checks this one" }],
    ["no lock after a pass", { fields: { lock: undefined } }, { status: "ok", detail: `the run at ${AT} passed, ${UNKNOWN}` }],
    ["no lock after a failure", { fields: { lock: undefined, checks: FAILED } }, { status: "warn", detail: `the run at ${AT} failed: dependencies, ${UNKNOWN}`, fixes: [FIX] }],
    ["another lock after a pass", { fields: { lock: "0" } }, { status: "ok", detail: `the run at ${AT} passed, ${CHANGED}` }],
    ["another lock after a failure", { fields: { lock: "0", checks: FAILED } }, { status: "warn", detail: `the run at ${AT} failed: dependencies, ${CHANGED}`, fixes: [FIX] }],
    ["a clone without package-lock.json", { noLock: true }, { status: "ok", detail: `the run at ${AT} passed, ${UNKNOWN}` }],
    ["one failed check", { fields: { checks: checksOf("pass", "fail") } }, { status: "fail", detail: `the run at ${AT} failed: signatures`, fixes: [FIX] }],
    ["two failed checks", { fields: { checks: checksOf("fail", "fail") } }, { status: "fail", detail: `the run at ${AT} failed: dependencies, signatures`, fixes: [FIX] }],
    ["a file with two checks and no build", { fields: { build: undefined, checks: PASSED.slice(0, 2) } }, { status: "ok", detail: `the run at ${AT} passed, ${UNKNOWN}` }],
    ["release twice", { fields: { checks: [...PASSED, PASSED[2]] } }, UNREADABLE],
    ["a skip of dependencies", { fields: { checks: checksOf("skip", "pass") } }, UNREADABLE],
    ["a skip of signatures", { fields: { checks: checksOf("pass", "skip") } }, UNREADABLE],
    ["an unknown reason", { fields: { checks: checksOf("pass", "pass", "fail", "other") } }, UNREADABLE],
    ["a build that is no stamp", { fields: { build: { commit: BUILD.commit } } }, UNREADABLE],
    ["only release failed, past the release", { fields: { checks: AFTER } }, { status: "warn", detail: `the run at ${AT} failed: release; the checkout is not at a release, and the next signed one brings it back`, fixes: [FIX] }],
    ["only release failed, for another reason", { fields: { checks: checksOf("pass", "pass", "fail") } }, { status: "fail", detail: `the run at ${AT} failed: release`, fixes: [FIX] }],
    ["past the release, with another failure", { fields: { checks: checksOf("pass", "fail", "fail", "not-at-release") } }, { status: "fail", detail: `the run at ${AT} failed: signatures, release`, fixes: [FIX] }],
    ["another build after a pass", { fields: { build: { ...BUILD, commit: "b" } } }, { status: "ok", detail: `the run at ${AT} passed, ${REBUILT}` }],
    ["another build after a failure", { fields: { build: { ...BUILD, commit: "b" }, checks: FAILED } }, { status: "warn", detail: `the run at ${AT} failed: dependencies, ${REBUILT}`, fixes: [FIX] }],
    ["another build past the release", { fields: { build: { ...BUILD, commit: "b" }, checks: AFTER } }, { status: "warn", detail: `the run at ${AT} failed: release, ${REBUILT}`, fixes: [FIX] }],
    ["the same commit, now without local changes", { fields: { build: { ...BUILD, dirty: true } } }, { status: "ok", detail: `the run at ${AT} passed, ${REBUILT}` }],
    ["another lock and no stored build", { fields: { lock: "0", build: undefined } }, { status: "ok", detail: `the run at ${AT} passed, ${CHANGED}` }],
    ["another build and no stored lock", { fields: { lock: undefined, build: { ...BUILD, commit: "b" } } }, { status: "ok", detail: `the run at ${AT} passed, ${REBUILT}` }],
    ["another lock and another build", { fields: { lock: "0", build: { ...BUILD, commit: "b" } } }, { status: "ok", detail: `the run at ${AT} passed, ${CHANGED}` }],
    ["a clone without dist/build.json", { noBuild: true }, { status: "ok", detail: `the run at ${AT} passed, ${UNKNOWN}` }],
    ["a skipped release after a pass", { fields: { checks: checksOf("pass", "pass", "skip") } }, { status: "ok", detail: `the run at ${AT} passed, without checking the release` }],
    ["a passed build", { fields: { checks: withBuild("pass") } }, { status: "ok", detail: `the run at ${AT} passed` }],
    ["a failed build", { fields: { checks: withBuild("fail") } }, { status: "fail", detail: `the run at ${AT} failed: build`, fixes: [FIX] }],
    ["a build that differs", { fields: { checks: DIFFERS } }, { status: "ok", detail: `the run at ${AT} passed, but the build differs from the published one` }],
    ["a build that differs, with a failed check", { fields: { checks: withBuild("warn", FAILED) } }, { status: "fail", detail: `the run at ${AT} failed: dependencies`, fixes: [FIX] }],
    ["a build that differs, and another lock", { fields: { lock: "0", checks: DIFFERS } }, { status: "ok", detail: `the run at ${AT} passed, ${CHANGED}` }],
    ["a skipped release and build", { fields: { checks: withBuild("skip", checksOf("pass", "pass", "skip")) } }, { status: "ok", detail: `the run at ${AT} passed, without checking the release` }],
    ["a skipped build past the release", { fields: { checks: withBuild("skip", AFTER) } }, { status: "warn", detail: `the run at ${AT} failed: release; the checkout is not at a release, and the next signed one brings it back`, fixes: [FIX] }],
    ["build twice", { fields: { checks: [...DIFFERS, DIFFERS[3]] } }, UNREADABLE],
    ["a warn of dependencies", { fields: { checks: checksOf("warn", "pass") } }, UNREADABLE],
    ["a warn of release", { fields: { checks: checksOf("pass", "pass", "warn") } }, UNREADABLE],
    ["a pass, with a key it does not know", { fields: { extra: 1 } }, { status: "ok", detail: `the run at ${AT} passed` }],
  ];

  it.each(CASES)("reads %s, starting neither npm nor tar", async (_what, given, expected) => {
    const { d, calls } = await setUp(given);
    expect((await runDoctor(d)).find((r) => r.name === "verify")).toEqual({ name: "verify", ...expected });
    expect(calls.map((call) => call.program).filter((program) => program === "npm" || program === "tar")).toEqual([]);
  });

  it("reads the result for root, and runs no git, with checkFreshness off", async () => {
    const { d, calls } = await setUp({});
    const results = await runDoctor({ ...d, checkFreshness: false });
    expect(results.find((r) => r.name === "verify")?.detail).toBe(`the run at ${AT} passed`);
    expect(results.map((r) => r.name).filter((name) => name.startsWith("klyro"))).toEqual([]);
    expect(calls.filter((call) => call.program === "git").map((call) => call.args)).toEqual([["--version"]]);
  });

  /** `klyro doctor --json`. gh does not answer, which only warns, so no other check fails and nothing asks GitHub. */
  async function command({ d, root }: Awaited<ReturnType<typeof setUp>>) {
    let out = "";
    const fail = vi.fn();
    const home = dirname(d.paths.configDir);
    const run: DoctorDeps["run"] = async (program, args, options) => (program === "gh" && args[0] === "auth" ? { code: 124, stdout: "", stderr: "" } : d.run(program, args, options));
    const program = buildProgram({ env: { HOME: home }, paths: d.paths, run, root, out: (text) => (out += text), fail, stdin: async () => "", interactive: async () => 0 });
    await program.parseAsync(["node", "klyro", "doctor", "--json"]);
    return { out, results: JSON.parse(out) as CheckResult[], failed: fail.mock.calls.length > 0 };
  }

  it("shows neither a stored detail nor a path", async () => {
    const secret = "/Users/fake-owner/clone\u001b[31m";
    const checks = [{ name: "dependencies", status: "fail", detail: `error: ${secret}` }, PASSED[1], { ...AFTER[2], detail: secret }];
    const build = { commit: secret, dirty: false };
    for (const fields of [{ checks }, { checks, build }, { checks, root: "/Users/fake-owner/other" }]) {
      const { out, results } = await command(await setUp({ fields }));
      expect(results.map((r) => r.name)).toContain("verify");
      expect(out).not.toContain("fake-owner");
      expect(out).not.toMatch(/\u001b|\\u001b/);
    }
    const folder = await setUp({ file: "folder" });
    const { results } = await command(folder);
    expect(results.find((r) => r.name === "verify")?.detail).not.toContain(folder.d.paths.stateDir);
  });

  it("makes klyro doctor exit with 1 only for a failure that still fits", async () => {
    for (const [what, given, expected] of CASES) {
      const { results, failed } = await command(await setUp(given));
      const failing = results.filter((r) => r.status === "fail").map((r) => r.name);
      expect(failing, what).toEqual(expected.status === "fail" ? ["verify"] : []);
      expect(failed, what).toBe(expected.status === "fail");
    }
  });
});

describe("ruleGaps and bypassGaps", () => {
  it("names who can bypass the rules apart from the rules that are missing", () => {
    const base = { repo: "o/r", branch: "main", requiresPullRequest: true, approvals: 1, statusChecks: 1, signatures: "not-required" as const };
    const bypassed = { ...base, bypass: ['OrganizationAdmin (ruleset "main")'] };
    expect([ruleGaps(base), bypassGaps(base)]).toEqual([[], []]);
    expect([ruleGaps(bypassed), bypassGaps(bypassed)]).toEqual([[], ['OrganizationAdmin (ruleset "main") can bypass it']]);
  });
});

describe("doctor: sessions (restore.json)", () => {
  async function sessionsCheck(file?: unknown) {
    const d = await deps();
    if (file !== undefined) {
      await mkdir(d.paths.stateDir, { recursive: true });
      await writeFile(join(d.paths.stateDir, "restore.json"), typeof file === "string" ? file : JSON.stringify(file));
    }
    return (await runDoctor(d)).find((r) => r.name === "sessions");
  }
  const at = "2026-12-14T08:00:00.000Z";
  const run = (failed: unknown[]) => ({ version: 1, at, restored: [], failed });

  it("is ok before any restore run and when the last left no failure", async () => {
    expect(await sessionsCheck()).toEqual({ name: "sessions", status: "ok", detail: "no restore run yet" });
    expect(await sessionsCheck(run([]))).toEqual({ name: "sessions", status: "ok", detail: `nothing waits to be restored (last run ${at})` });
  });

  it("warns with each failure the last run left, with no fixes", async () => {
    const result = await sessionsCheck(
      run([
        { session: "w-a", ref: "o/r#1", reason: "its worktree is gone" },
        { session: "m-b", ref: "o/r#100", reason: "no conversation to resume" },
      ]),
    );
    expect(result).toEqual({
      name: "sessions",
      status: "warn",
      detail: `the last restore (${at}) left 2 failures: w-a (o/r#1): its worktree is gone; m-b (o/r#100): no conversation to resume`,
    });
    expect(result?.fixes).toBeUndefined();
  });

  it("lists a failure without a session by its reason alone", async () => {
    const result = await sessionsCheck(run([{ reason: "tmux could not be read: boom" }]));
    expect(result?.detail).toBe(`the last restore (${at}) left 1 failure: tmux could not be read: boom`);
  });

  it("escapes control characters and cuts a long reason", async () => {
    const escaped = await sessionsCheck(run([{ session: "w-a", ref: "o/r#1", reason: "\u001b[31mred" }]));
    expect(escaped?.detail).toContain("\\u001b[31mred");
    expect(escaped?.detail).not.toContain("\u001b");
    const long = "x".repeat(5000);
    const cut = await sessionsCheck(run([{ session: "w-a", ref: "o/r#1", reason: long }]));
    expect(cut?.detail).toBe(`the last restore (${at}) left 1 failure: w-a (o/r#1): ${"x".repeat(200)}…`);
  });

  it("shows at most 5 failures and counts the rest", async () => {
    const failed = Array.from({ length: 7 }, (_, i) => ({ session: `w-${i}`, ref: `o/r#${i}`, reason: "its worktree is gone" }));
    const detail = (await sessionsCheck(run(failed)))?.detail ?? "";
    expect(detail.match(/its worktree is gone/g)).toHaveLength(5);
    expect(detail.endsWith("; and 2 more (klyro session restore --dry-run lists them)")).toBe(true);
  });

  it("warns without showing the content of a file it cannot read", async () => {
    for (const file of ["SECRET-MARKER", { version: 1, at, failed: "SECRET-MARKER" }]) {
      const result = await sessionsCheck(file);
      expect(result).toEqual({ name: "sessions", status: "warn", detail: "restore.json cannot be read; the next restore run writes it again" });
    }
  });
});

describe("doctor: disk and workers waiting to be restored", () => {
  async function diskCheck(state: Record<string, unknown>) {
    const d = await deps();
    await mkdir(d.paths.stateDir, { recursive: true });
    await writeFile(join(d.paths.stateDir, "janitor.json"), JSON.stringify({ version: 1, lastRun: Date.UTC(2026, 11, 14), ...state }));
    return (await runDoctor(d)).find((r) => r.name === "disk");
  }

  it("counts a waiting worker's kept worktree apart from work not on GitHub, and never warns for it alone", async () => {
    const result = await diskCheck({ kept: [{ path: "/w/1", ticket: "o/r#1", reason: "reworded reason", untouchedSince: 0, waiting: true }] });
    expect(result?.status).toBe("ok");
    expect(result?.detail).toContain("; 1 waiting to be restored");
    expect(result?.detail).not.toContain("with work not on GitHub");
  });

  it("reads a janitor.json written before the waiting field, and counts its kept worktrees as work not on GitHub", async () => {
    // The field decides, not the text: an entry with the waiting reason but no field counts as work.
    const result = await diskCheck({ kept: [{ path: "/w/2", ticket: "o/r#2", reason: WAITING_REASON, bytes: 1000, untouchedSince: 0 }] });
    expect(result?.status).toBe("ok");
    expect(result?.detail).toContain("; kept 1 with work not on GitHub (1.0 KB)");
    expect(result?.detail).not.toContain("waiting to be restored");
  });

  it("counts worktrees kept for ignored files apart from work not on GitHub, naming the folders", async () => {
    const entry = (n: number, ignored?: string[]) => ({ path: `/w/${n}`, ticket: `o/r#${n}`, reason: "r", bytes: 6e9, untouchedSince: 0, ...(ignored ? { ignored } : {}) });
    const result = await diskCheck({
      kept: [entry(1, ["observability/"]), entry(2, ["observability/", ".impeccable/"]), entry(3, ["observability/", ".impeccable/"]), entry(4)],
    });
    expect(result?.status).toBe("warn");
    expect(result?.detail).toMatch(
      /^4 kept worktrees hold 24 GB \(over janitor\.warnGb\): 1 with work not on GitHub \(6\.0 GB\), 3 for ignored files outside janitor\.disposableIgnored, commits not checked \(18 GB; observability\/ in 3, \.impeccable\/ in 2\)\. /,
    );
  });

  it("names at most three ignored folders and counts the rest", async () => {
    const result = await diskCheck({ kept: [{ path: "/w/1", ticket: "o/r#1", reason: "r", bytes: 1, untouchedSince: 0, ignored: ["a/", "b/", "c/", "d/", "e"], ignoredMore: 4 }] });
    expect(result?.status).toBe("ok");
    expect(result?.detail).toContain("; kept 1 for ignored files outside janitor.disposableIgnored, commits not checked (1 B; a/ in 1, b/ in 1, c/ in 1 and 6 more)");
  });

  it("warns while the last sweep skipped worktrees and Docker, and is ok once a sweep reads the tracks", async () => {
    expect(await diskCheck({ tracks: "tracks could not be read" })).toMatchObject({
      status: "warn",
      detail: "the last sweep skipped worktrees and Docker: tracks could not be read",
    });
    expect((await diskCheck({}))?.status).toBe("ok");
  });
});

describe("doctor: checks app", () => {
  const APP_ID = 31337;
  const RSA_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const EC_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const NOW = Date.UTC(2026, 11, 10, 12);
  const appCalls = (gh: FakeGitHub) => gh.requests.filter((r) => r.path === "/app" || r.path.endsWith("/installation"));

  /** A doctor on a fake GitHub with one track in o/r, the App id set unless `id` is null, and the key as `key` says. */
  async function setup(options: { id?: number | null; key?: "rsa" | "ec" | "open" | "missing"; config?: Record<string, unknown> } = {}) {
    const gh = new FakeGitHub();
    const d = await deps({ github: { fetch: gh.fetch, throttle: false }, now: NOW });
    await mkdir(d.paths.configDir, { recursive: true });
    const id = options.id === undefined ? APP_ID : options.id;
    await writeFile(d.paths.configFile, JSON.stringify({ version: 1, github: { checksApp: { id } }, ...options.config }));
    await writeFile(join(d.paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} }] }));
    const keyPath = join(d.paths.configDir, "github-app.pem");
    const pem = options.key === "ec" ? EC_PEM : RSA_PEM;
    if (options.key !== "missing") {
      const mode = options.key === "open" ? 0o644 : 0o600;
      await writeFile(keyPath, pem, { mode });
      await chmod(keyPath, mode);
    }
    const cacheFile = join(d.paths.cacheDir, "checks-app.json");
    const results: CheckResult[][] = [];
    const run = async (at = NOW) => {
      const all = await runDoctor({ ...d, now: at });
      results.push(all);
      return all.find((r) => r.name === "checks app");
    };
    /** No JWT, token or key line in any detail, in the report or in the cache file. */
    const noLeak = async () => {
      const secrets = [
        ...gh.requests.flatMap((r) => (r.authorization !== undefined ? [r.authorization.replace(/^(bearer|token) /i, "")] : [])),
        ...pem.split("\n").filter((line) => line.length > 0 && !line.startsWith("-----")),
      ];
      const cache = await readFile(cacheFile, "utf8").catch(() => "");
      const texts = [...results.flatMap((all) => [formatReport(all), all.find((r) => r.name === "checks app")?.detail ?? ""]), cache];
      for (const text of texts) for (const secret of secrets) expect(text).not.toContain(secret);
      expect(cache).not.toContain("eyJ");
    };
    return { gh, d, keyPath, cacheFile, run, noLeak };
  }

  it("is ok and listed last when nothing is set up, and calls no App route", async () => {
    const s = await setup({ id: null, key: "missing" });
    await writeFile(s.d.paths.configFile, "{}");
    const all = await runDoctor(s.d);
    expect(all.map((r) => r.name).slice(-2)).toEqual(["branch protection", "checks app"]);
    expect(all.at(-1)).toEqual({ name: "checks app", status: "ok", detail: "not set up: no github.checksApp.id and no key; only your own statuses count" });
    expect(s.gh.requests.filter((r) => r.path === "/app")).toEqual([]);
  });

  it("warns on a key with no id", async () => {
    const s = await setup({ id: null });
    expect(await s.run()).toMatchObject({
      status: "warn",
      detail: `${s.keyPath} is there but github.checksApp.id is not set; set it to your App's id with klyro config set github.checksApp.id <id> or on the Settings page, or move the key out of the config folder`,
      fixes: [{ kind: "page", page: "/settings", setting: "github.checksApp.id", label: expect.stringContaining(" in Settings"), command: "klyro config explain github.checksApp.id" }],
    });
    expect(appCalls(s.gh)).toEqual([]);
  });

  it("fails a missing key, a loose one and an EC key, as readAppKey words them", async () => {
    const missing = await setup({ key: "missing" });
    expect(await missing.run()).toMatchObject({ status: "fail", detail: `the GitHub App key ${missing.keyPath} is missing or changed while it was read` });
    const open = await setup({ key: "open" });
    const loose = await open.run();
    expect(loose?.status).toBe("fail");
    expect(loose?.detail).toContain(`(mode 0644); run chmod 600 ${open.keyPath}`);
    const ec = await setup({ key: "ec" });
    expect(await ec.run()).toMatchObject({ status: "fail", detail: `the GitHub App key ${ec.keyPath} is not an RSA private key` });
    for (const s of [missing, open, ec]) {
      expect(appCalls(s.gh)).toEqual([]);
      await s.noLeak();
    }
  });

  it("fails while the sandbox setting leaves sessions able to read the key, and calls nothing", async () => {
    const off = await setup({ config: { sessions: { sandbox: { enabled: false } } } });
    expect(await off.run()).toMatchObject({
      status: "fail",
      detail: "sessions.sandbox.enabled is off, so sessions are not denied the App key; turn it on or set github.checksApp.id to null",
    });
    const guardOnly = await setup({ config: { sessions: { sandbox: { whenUnavailable: "guard-only" } } } });
    expect(await guardOnly.run()).toMatchObject({
      status: "fail",
      detail: 'sessions.sandbox.whenUnavailable is "guard-only", so workers may run without the Bash sandbox; set it to "refuse" or set github.checksApp.id to null',
    });
    for (const s of [off, guardOnly]) expect(appCalls(s.gh)).toEqual([]);
  });

  it("is ok when the App signs in and is installed with checks write on every track repo", async () => {
    const s = await setup();
    expect(await s.run()).toEqual({ name: "checks app", status: "ok", detail: `App klyro-checks (id ${APP_ID}) signs in, installed with checks: write on o/r` });
    expect(appCalls(s.gh).map((r) => r.path)).toEqual(["/app", "/repos/o/r/installation"]);
    expect(appCalls(s.gh).every((r) => /^bearer eyJ/i.test(r.authorization ?? ""))).toBe(true);
    // It takes no installation token.
    expect(s.gh.requests.filter((r) => r.path.includes("access_tokens"))).toEqual([]);
    await s.noLeak();
  });

  it("fails a refused key without reading an installation, and warns on another refusal", async () => {
    const refused = await setup();
    refused.gh.failApp = 401;
    const result = await refused.run();
    expect(result?.status).toBe("fail");
    expect(result?.detail.startsWith("GitHub refused the App key (401): ")).toBe(true);
    expect(result?.detail).toContain("the App key was refused");
    expect(result?.fixes).toEqual([{ kind: "page", page: "/settings", setting: "github.checksApp.id", label: expect.stringContaining(" in Settings"), command: "klyro config explain github.checksApp.id" }]);
    expect(refused.gh.requests.filter((r) => r.path.endsWith("/installation"))).toEqual([]);
    await refused.noLeak();

    const forbidden = await setup();
    forbidden.gh.failApp = 403;
    const warned = await forbidden.run();
    expect(warned?.status).toBe("warn");
    expect(warned?.detail.startsWith("not checked: GitHub refused the App key (403)")).toBe(true);
    await forbidden.noLeak();
  });

  it("is ok on a repo without the App: that repo keeps the owner's statuses", async () => {
    const s = await setup();
    s.gh.failInstallation = 404;
    expect(await s.run()).toEqual({
      name: "checks app",
      status: "ok",
      detail: `App klyro-checks (id ${APP_ID}) signs in, installed on no track repo; not installed on o/r, which keep your own statuses`,
    });
    await s.noLeak();
  });

  it("names the repos it is installed on and the ones that keep statuses, when tracks mix them", async () => {
    const s = await setup();
    await writeFile(
      join(s.d.paths.configDir, "tracks.json"),
      JSON.stringify({
        version: 1,
        tracks: [
          { ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} },
          { ref: "o/other#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} },
        ],
      }),
    );
    s.gh.notInstalledOn.add("o/other");
    expect(await s.run()).toMatchObject({
      status: "ok",
      detail: `App klyro-checks (id ${APP_ID}) signs in, installed with checks: write on o/r; not installed on o/other, which keep your own statuses`,
    });
    await s.noLeak();
  });

  it("fails an App without checks write, and each installation problem", async () => {
    const noChecks = await setup();
    noChecks.gh.appPermissions = { metadata: "read" };
    expect(await noChecks.run()).toMatchObject({
      status: "fail",
      detail: "App klyro-checks does not have Checks: Read and write; give it that permission on GitHub, then accept it on each installation",
    });
    const lacking = await setup();
    lacking.gh.installationPermissions = { metadata: "read" };
    expect(await lacking.run()).toMatchObject({ status: "fail", detail: "o/r: its installation lacks Checks: Read and write" });
    const suspended = await setup();
    suspended.gh.installationSuspendedAt = "2026-12-01T00:00:00Z";
    expect(await suspended.run()).toMatchObject({ status: "fail", detail: "o/r: the App's installation is suspended" });
    for (const s of [noChecks, lacking, suspended]) await s.noLeak();
  });

  it("keeps its answers for hours, retries a refusal sooner, and reads again when the id or the key changes", async () => {
    const s = await setup();
    await s.run();
    expect(appCalls(s.gh)).toHaveLength(2);
    await s.run(NOW + PROTECTION_CACHE_MS);
    expect(appCalls(s.gh)).toHaveLength(2);
    await s.run(NOW + PROTECTION_CACHE_MS + 1);
    expect(appCalls(s.gh)).toHaveLength(4);
    await s.noLeak();

    const refused = await setup();
    refused.gh.failApp = 401;
    await refused.run();
    await refused.run(NOW + PROTECTION_RETRY_MS);
    expect(appCalls(refused.gh)).toHaveLength(1);
    await refused.run(NOW + PROTECTION_RETRY_MS + 1);
    expect(appCalls(refused.gh)).toHaveLength(2);
    await refused.noLeak();

    const replaced = await setup();
    await replaced.run();
    const appReads = () => replaced.gh.requests.filter((r) => r.path === "/app").length;
    expect(appReads()).toBe(1);
    await rm(replaced.keyPath);
    await writeFile(replaced.keyPath, `${RSA_PEM}\n`, { mode: 0o600 });
    await replaced.run();
    expect(appReads()).toBe(2);
    await writeFile(replaced.d.paths.configFile, JSON.stringify({ version: 1, github: { checksApp: { id: APP_ID + 1 } } }));
    expect((await replaced.run())?.detail).toContain(`(id ${APP_ID + 1})`);
    expect(appReads()).toBe(3);
    await replaced.noLeak();
  });

  it("counts a cache file of the wrong shape as empty, and drops repos no track works in", async () => {
    const s = await setup();
    await mkdir(s.d.paths.cacheDir, { recursive: true });
    await writeFile(s.cacheFile, '{"appId":"x"}');
    await s.run();
    expect(s.gh.requests.filter((r) => r.path === "/app")).toHaveLength(1);
    const cache = JSON.parse(await readFile(s.cacheFile, "utf8")) as { repos: Record<string, unknown> };
    cache.repos["gone/repo"] = { at: NOW, state: "not-installed" };
    await writeFile(s.cacheFile, JSON.stringify(cache));
    const result = await s.run();
    expect(result).toMatchObject({ status: "ok" });
    expect(result?.detail).not.toContain("gone/repo");
    expect(Object.keys((JSON.parse(await readFile(s.cacheFile, "utf8")) as { repos: object }).repos)).toEqual(["o/r"]);
    await s.noLeak();
  });

  it("counts a cache file with an unknown installation state as empty, and reads again", async () => {
    const s = await setup();
    await s.run();
    const cache = JSON.parse(await readFile(s.cacheFile, "utf8")) as { repos: Record<string, { at: number; state?: string }> };
    cache.repos["o/r"] = { at: NOW, state: "foo" };
    await writeFile(s.cacheFile, JSON.stringify(cache));
    const result = await s.run();
    expect(result).toMatchObject({ status: "ok", detail: `App klyro-checks (id ${APP_ID}) signs in, installed with checks: write on o/r` });
    expect(s.gh.requests.filter((r) => r.path === "/app")).toHaveLength(2);
    await s.noLeak();
  });

  it("is described in SPEC.md with the App's six setup steps and its cache", async () => {
    const spec = unwrap(await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8"));
    const gate = spec.slice(spec.indexOf("### Quality gate"));
    const setup = gate.slice(gate.indexOf("- **Checks App setup.**"), gate.indexOf("- **`checks app` check.**"));
    expect(setup.match(/^ {2}\d\. /gm)).toEqual(["  1. ", "  2. ", "  3. ", "  4. ", "  5. ", "  6. "]);
    expect(setup).toContain("Run `install -m 600 <downloaded>.pem <config>/github-app.pem`, then delete the download.");
    expect(setup).toContain("Run `klyro doctor`: `checks app` shows ok.");
    expect(gate).toContain("`<cache>/checks-app.json` for 6 hours, and 30 minutes after a failed read");
    expect(gate).toContain("the check never stores or prints the key, the JWT or a token");
    expect(gate).not.toContain("Klyro reads it only as the report signs in");
  });
});

describe("the github budget check", () => {
  const NOW = Date.UTC(2026, 11, 16, 10, 30, 0);
  const future = Math.floor(NOW / 1000) + 1800;
  const budget = async (d: DoctorDeps) => (await runDoctor({ ...d, now: NOW })).find((r) => r.name === "github budget");
  const client = (remaining: number, reset: number, cmd = "clerk") =>
    ({ src: "client", cmd, resource: "graphql", used: 5000 - remaining, remaining, limit: 5000, reset }) as const;

  it("is ok with no record", async () => {
    expect(await budget(await deps())).toEqual({ name: "github budget", status: "ok", detail: "no GitHub calls recorded in the last hour" });
  });

  it("warns below 20% of the limit with a future reset, and names the top callers", async () => {
    const d = await deps();
    appendBudget(d.paths.stateDir, client(1200, future, "runner"), NOW - 120_000);
    appendBudget(d.paths.stateDir, client(999, future), NOW - 60_000);
    appendBudget(d.paths.stateDir, { src: "hook", cmd: "gh pr", calls: 3, session: "klyro-worker-o-r-7" }, NOW - 30_000);
    const result = await budget(d);
    expect(result?.status).toBe("warn");
    expect(result?.detail).toContain("graphql 999/5000 left, resets 11:00 UTC");
    expect(result?.detail).toContain("last hour: 5 calls");
    expect(result?.detail).toContain("top: gh pr @ klyro-worker-o-r-7 3, clerk 1, runner 1");
  });

  it("is ok at 20% of the limit", async () => {
    const d = await deps();
    appendBudget(d.paths.stateDir, client(1000, future), NOW - 60_000);
    expect(await budget(d)).toMatchObject({ status: "ok", detail: "graphql 1000/5000 left, resets 11:00 UTC; last hour: 1 call; top: clerk 1" });
  });

  it("says a past reset is behind it, and is ok", async () => {
    const d = await deps();
    appendBudget(d.paths.stateDir, client(10, Math.floor(NOW / 1000) - 60), NOW - 60_000);
    expect(await budget(d)).toMatchObject({ status: "ok", detail: "graphql reset since its last call; last hour: 1 call; top: clerk 1" });
  });

  it("warns with the problem when the record cannot be read", async () => {
    const d = await deps();
    await mkdir(join(d.paths.stateDir, "github-budget"), { recursive: true });
    await writeFile(join(d.paths.stateDir, "elsewhere"), "");
    await symlink(join(d.paths.stateDir, "elsewhere"), join(d.paths.stateDir, "github-budget", `${new Date(NOW).toISOString().slice(0, 13)}.jsonl`));
    expect(await budget(d)).toMatchObject({ status: "warn", detail: expect.stringContaining("could not be read") });
  });

  it("records doctor's own GitHub calls at its fixed time", async () => {
    const headers = { "x-ratelimit-used": "1", "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(future), "x-ratelimit-resource": "graphql" };
    const d = await deps({ github: { fetch: fakeGraphQlFetch({ body: viewerBody, headers }).fetch, throttle: false } });
    await runDoctor({ ...d, now: NOW });
    const file = join(d.paths.stateDir, "github-budget", `${new Date(NOW).toISOString().slice(0, 13)}.jsonl`);
    const lines = (await readFile(file, "utf8")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { at: number });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.at).toBe(NOW);
  });

  it("sits right after the provider checks", async () => {
    const names = (await runDoctor({ ...(await deps()), now: NOW })).map((r) => r.name);
    expect(names.indexOf("github budget")).toBe(names.indexOf("github") + 1);
    expect(names.indexOf("github")).toBe(names.indexOf("providers") + 1);
  });
});

describe("the session sign-in check", () => {
  const VARIABLE = "fixture-from-variable";
  const PRINTED = "fixture-from-gh";
  const SAID = "fixture-in-stderr";
  const FOUR = ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"];
  const SIGNED_IN = { code: 0, stdout: `${PRINTED}\n`, stderr: SAID };
  type Answer = { code: number; stdout?: string; stderr?: string };

  /** The check's result and the `gh auth token` calls that came with an `env`, which only this check gives. */
  const check = async (env: Record<string, string>, answer: Answer = SIGNED_IN) => {
    const calls: Array<{ env: NodeJS.ProcessEnv | undefined; timeoutMs: number | undefined }> = [];
    const results = await runDoctor(
      await deps({
        env,
        run: async (program, args, options) => {
          if (program !== "gh" || args.join(" ") !== "auth token") return { stderr: "", ...allToolsWork(program, args) };
          calls.push({ env: options?.env, timeoutMs: options?.timeoutMs });
          return { stdout: "", stderr: "", ...answer };
        },
      }),
    );
    return { result: results.find((r) => r.name === "session sign-in"), calls };
  };
  const base = { PATH: "/bin", HOME: "/klyro-test/home", GH_HOST: "ghe.example" };
  const loginFix = { kind: "page", page: "/settings", setting: "providers.codeHost", label: "Sign in to GitHub in Settings", command: "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login" };

  it.each([
    ["none set", {}],
    ["both blank", { GITHUB_TOKEN: "", GH_TOKEN: "  " }],
  ])("is ok and asks gh nothing with %s", async (_name, env) => {
    const { result, calls } = await check({ ...base, ...env });
    expect(result).toEqual({ name: "session sign-in", status: "ok", detail: "no token variable is set here; the github check covers the sign-in of gh" });
    // The one call is the github check's own, with no `env`.
    expect(calls).toEqual([{ env: undefined, timeoutMs: 30_000 }]);
  });

  it.each([
    ["only GITHUB_TOKEN", { GITHUB_TOKEN: VARIABLE }, "GITHUB_TOKEN"],
    ["only GH_TOKEN", { GH_TOKEN: VARIABLE }, "GH_TOKEN"],
    ["a blank GITHUB_TOKEN and GH_TOKEN", { GITHUB_TOKEN: " ", GH_TOKEN: VARIABLE }, "GH_TOKEN"],
    ["both", { GITHUB_TOKEN: VARIABLE, GH_TOKEN: VARIABLE }, "GITHUB_TOKEN"],
  ])("names the variable in use with %s, and asks gh once without the four", async (_name, env, name) => {
    const { result, calls } = await check({ ...base, GITHUB_ENTERPRISE_TOKEN: VARIABLE, GH_ENTERPRISE_TOKEN: VARIABLE, ...env });
    expect(result).toEqual({ name: "session sign-in", status: "ok", detail: `sessions use the sign-in of gh; ${name} is for your own commands only` });
    expect(calls).toEqual([{ env: base, timeoutMs: 30_000 }]);
    for (const dropped of FOUR) expect(calls[0]?.env).not.toHaveProperty(dropped);
    expect((await check({ ...base, ...env }, { code: 1 })).result).toEqual({
      name: "session sign-in",
      status: "warn",
      detail: `${name} does not reach sessions, and gh has no sign-in of its own`,
      fixes: [loginFix],
    });
  });

  it("names the variable that resolveToken takes, for every mix of the four, set, blank or unset", async () => {
    const gh = fakeRunner(() => ({ code: 0, stdout: PRINTED }));
    const values = [undefined, "", "  ", VARIABLE];
    const mixes = FOUR.reduce<Array<Record<string, string | undefined>>>((envs, name) => envs.flatMap((env) => values.map((value) => ({ ...env, [name]: value }))), [{}]);
    expect(mixes).toHaveLength(256);
    for (const env of mixes) expect(tokenVariable(env) ?? "gh auth token", JSON.stringify(env)).toBe((await resolveToken(env, gh.run)).source);
  });

  it("warns with the sign-in command on an empty answer", async () => {
    const { result, calls } = await check({ ...base, GITHUB_TOKEN: VARIABLE }, { code: 0, stdout: "\n" });
    expect(result).toMatchObject({ status: "warn", detail: "GITHUB_TOKEN does not reach sessions, and gh has no sign-in of its own", fixes: [loginFix] });
    expect(formatReport([result as CheckResult])).toContain("; run `env -u GITHUB_TOKEN -u GH_TOKEN gh auth login`");
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["does not answer in time", 124, "not checked: gh did not answer within 30 seconds. The machine may be busy; run the checks again"],
    ["is not installed", 127, "not checked: gh is not installed"],
  ])("warns without a fix when gh %s", async (_name, code, detail) => {
    const { result, calls } = await check({ ...base, GITHUB_TOKEN: VARIABLE }, { code });
    expect(result).toEqual({ name: "session sign-in", status: "warn", detail });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["signed in", 0],
    ["signed out", 1],
    ["timed out", 124],
  ])("holds no token and no text of gh when %s", async (_name, code) => {
    const { result } = await check({ ...base, GITHUB_TOKEN: VARIABLE }, { ...SIGNED_IN, code });
    expect(result).toBeDefined();
    const text = JSON.stringify(result) + formatReport([result as CheckResult]);
    for (const secret of [VARIABLE, PRINTED, SAID]) expect(text).not.toContain(secret);
  });
});

describe("tokenGaps", () => {
  it("names a missing repo scope for a classic token, where public_repo covers only a public repo", () => {
    expect(tokenGaps({ scopes: ["read:org", "gist"], private: true, push: true })).toEqual(["token lacks the repo scope"]);
    expect(tokenGaps({ scopes: ["repo"], private: true, push: true })).toEqual([]);
    expect(tokenGaps({ scopes: ["public_repo"], private: false, push: true })).toEqual([]);
    expect(tokenGaps({ scopes: ["public_repo"], private: true, push: true })).toEqual(["token lacks the repo scope"]);
    expect(tokenGaps({ scopes: [], private: false, push: true })).toEqual(["token lacks the repo scope"]);
  });

  it("checks no scope without the header, and names missing push access after the scope", () => {
    expect(tokenGaps({ private: true, push: false })).toEqual(["no push access"]);
    expect(tokenGaps({ private: true, push: true })).toEqual([]);
    expect(tokenGaps({ scopes: ["gist"], private: true, push: false })).toEqual(["token lacks the repo scope", "no push access"]);
  });
});

describe("the github check's token reads of track repos", () => {
  const NOW = Date.UTC(2026, 11, 10, 12);
  const SIGNED_IN = "signed in as octo (token from GITHUB_TOKEN); 4900/5000 API points left";
  type Answer = { status: number; body: unknown; headers?: Record<string, string> } | "throw";

  /** A per-path fake GitHub that records each request's method and path. */
  function fakeFetch(answers: Record<string, Answer | Answer[]>, viewer: unknown = viewerBody) {
    const requests: Array<{ method: string; path: string }> = [];
    const served: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      requests.push({ method: init?.method ?? "GET", path });
      if (path === "/graphql") return new Response(JSON.stringify(viewer), { status: 200, headers: { "content-type": "application/json" } });
      const entry = answers[path];
      const n = served[path] ?? 0;
      served[path] = n + 1;
      const answer = Array.isArray(entry) ? (entry[n] ?? entry[entry.length - 1]) : entry;
      if (answer === "throw") throw new TypeError("fetch failed");
      const { status, body, headers } = answer ?? { status: 404, body: { message: "Not Found" } };
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    }) as typeof fetch;
    return { fetch: fetchImpl, requests };
  }

  /** Doctor deps with these tracks, each repo kept as unreadable for branch protection so that check sends nothing. */
  async function setup(fetchImpl: typeof fetch, tracks: string[], tickets: string[] = []) {
    const d = await deps({ env: { GITHUB_TOKEN: "fake-test-token" }, github: { fetch: fetchImpl, throttle: false }, now: NOW });
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(
      join(d.paths.configDir, "tracks.json"),
      JSON.stringify({ version: 1, tracks: tracks.map((ref) => ({ ref, addedAt: "2026-12-01T00:00:00.000Z", switches: {} })) }),
    );
    if (tickets.length > 0) {
      const cache = new SearchCache({ dir: join(d.paths.cacheDir, "graphql"), clock: new FakeClock(), spacingMs: 0 });
      await cache.search(trackKey(parseTicketRef(tracks[0] ?? "")), async () => ({ tickets: tickets.map((t) => ({ ref: parseGitHubRef(t) })) }));
    }
    const repos = [...tracks, ...tickets].map((ref) => ref.split("#")[0]?.toLowerCase() ?? "");
    await mkdir(d.paths.cacheDir, { recursive: true });
    await writeFile(join(d.paths.cacheDir, "branch-protection.json"), JSON.stringify({ repos: Object.fromEntries(repos.map((r) => [r, { at: NOW, error: "kept" }])) }));
    return d;
  }

  async function run(answers: Record<string, Answer | Answer[]>, tracks = ["o/r#1"], tickets: string[] = []) {
    const fake = fakeFetch(answers);
    const results = await runDoctor(await setup(fake.fetch, tracks, tickets));
    return { results, github: results.find((r) => r.name === "github"), requests: fake.requests };
  }

  const repo = (push: boolean, scopes?: string, isPrivate = true): Answer => ({
    status: 200,
    body: { private: isPrivate, permissions: { push } },
    ...(scopes !== undefined ? { headers: { "X-OAuth-Scopes": scopes } } : {}),
  });

  const leaks = (results: CheckResult[], text: string) => [formatReport(results), JSON.stringify(results)].some((out) => out.includes(text));

  it("warns, naming the repo, when a classic token lacks the repo scope, and sends only reads", async () => {
    const { github, requests } = await run({ "/repos/o/r": repo(true, "read:org, gist") });
    expect(github).toEqual({ name: "github", status: "warn", detail: `${SIGNED_IN}; o/r: token lacks the repo scope` });
    expect(requests.every((r) => (r.method === "POST" && r.path === "/graphql") || r.method === "GET")).toBe(true);
    expect(requests.filter((r) => r.path === "/repos/o/r").map((r) => r.method)).toEqual(["GET"]);
  });

  it("warns when the token cannot push, and never prints the token", async () => {
    const { results, github } = await run({ "/repos/o/r": repo(false) });
    expect(github).toMatchObject({ status: "warn", detail: `${SIGNED_IN}; o/r: no push access` });
    expect(leaks(results, "fake-test-token")).toBe(false);
  });

  it("keeps today's detail when the token has what Klyro needs, and never prints the token", async () => {
    const { results, github } = await run({ "/repos/o/r": repo(true, "repo, read:org") });
    expect(github).toMatchObject({ status: "ok", detail: SIGNED_IN });
    expect(leaks(results, "fake-test-token")).toBe(false);
  });

  it("never prints the scopes header", async () => {
    const { github } = await run({ "/repos/o/r": repo(true, "gist, zz-header-marker") });
    expect(github?.detail).not.toContain("zz-header-marker");
    expect(github?.detail).not.toContain("gist");
  });

  it("names a refused read by its status alone, never GitHub's text", async () => {
    const refused = (status: number): Answer => ({ status, body: { message: "zz-error-marker" } });
    const fake = fakeFetch({ "/repos/o/r": [refused(404), refused(403)] });
    const d = await setup(fake.fetch, ["o/r#1"]);
    for (const status of [404, 403]) {
      const results = await runDoctor(d);
      expect(results.find((r) => r.name === "github")).toMatchObject({ status: "warn", detail: `${SIGNED_IN}; o/r: not readable with this token (${status})` });
      expect(leaks(results, "zz-error-marker")).toBe(false);
    }
  });

  it("names another failed read by its status alone", async () => {
    const { results, github } = await run({ "/repos/o/r": { status: 422, body: { message: "zz-error-marker" } } });
    expect(github).toMatchObject({ status: "warn", detail: `${SIGNED_IN}; o/r: not checked (422)` });
    expect(leaks(results, "zz-error-marker")).toBe(false);
  });

  it("says a rate-limited read was not checked", async () => {
    const { github } = await run({ "/repos/o/r": { status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0" } } });
    expect(github).toMatchObject({ status: "warn", detail: `${SIGNED_IN}; o/r: not checked (rate limited)` });
  });

  it("says a read with no answer was not checked, without retrying or printing the error", async () => {
    const { results, github, requests } = await run({ "/repos/o/r": "throw" });
    expect(github).toMatchObject({ status: "warn", detail: `${SIGNED_IN}; o/r: not checked (no answer)` });
    expect(requests.filter((r) => r.path === "/repos/o/r")).toHaveLength(1);
    expect(leaks(results, "fetch failed")).toBe(false);
  });

  it("checks the tickets' repos from the last read too, in sorted order", async () => {
    const { github } = await run({ "/repos/o/lib": repo(false, undefined, false), "/repos/o/r": { status: 404, body: { message: "Not Found" } } }, ["o/r#1"], ["o/lib#5"]);
    expect(github?.detail).toBe(`${SIGNED_IN}; o/lib: no push access; o/r: not readable with this token (404)`);
  });

  it("reads at most 10 repos and counts the rest", async () => {
    const tracks = Array.from({ length: 12 }, (_, i) => `o/r${i}#1`);
    const answers = Object.fromEntries(tracks.map((t) => [`/repos/o/${t.slice(2, -2)}`, repo(true)]));
    const { github, requests } = await run(answers, tracks);
    expect(github).toMatchObject({ status: "ok", detail: `${SIGNED_IN}; 2 more repos not checked` });
    expect(requests.filter((r) => r.method === "GET" && /^\/repos\/o\/[^/]+$/.test(r.path))).toHaveLength(10);
  });

  it("reads no repo while the API points are low", async () => {
    const low = { data: { ...viewerBody.data, rateLimit: { remaining: 10, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };
    const fake = fakeFetch({ "/repos/o/r": repo(false) }, low);
    const results = await runDoctor(await setup(fake.fetch, ["o/r#1"]));
    expect(results.find((r) => r.name === "github")).toMatchObject({
      status: "warn",
      detail: "signed in as octo (token from GITHUB_TOKEN); 10/5000 API points left, resets 2026-12-10T13:00:00Z",
    });
    expect(fake.requests.filter((r) => r.path === "/repos/o/r")).toHaveLength(0);
  });

  it("checks a configured Linear repo before enrollment even if the track registry is unreadable", async () => {
    const fake = fakeFetch({ "/repos/o/r": repo(true) });
    const d = await setup(fake.fetch, []);
    await writeFile(join(d.paths.configDir, "tracks.json"), "{ nope");
    await writeFile(d.paths.configFile, JSON.stringify({ providers: {
      tracker: "linear", linear: { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" },
    } }));
    await runDoctor(d);
    expect(fake.requests.some(r => r.path === "/repos/o/r")).toBe(true);
  });

  describe("the linear check", () => {
    const linear = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" };
    const signedIn = { viewer: { organization: { urlKey: "example" } }, team: { id: linear.team, key: "APP" } };
    /** Every check with this key file and this answer of Linear's; `asked` counts the requests to it. */
    async function linearCheck(options: { key?: string; mode?: number; answer?: () => Response; providers?: unknown } = {}) {
      let asked = 0;
      const d = await setup(fakeFetch({ "/repos/o/r": repo(true) }).fetch, []);
      await writeFile(d.paths.configFile, JSON.stringify({ providers: options.providers ?? { tracker: "linear", linear } }));
      if (options.key !== undefined) await writeFile(join(d.paths.configDir, "linear.key"), options.key, { mode: options.mode ?? 0o600 });
      const linearFetch: typeof fetch = async () => {
        asked += 1;
        return (options.answer ?? (() => Response.json({ data: signedIn })))();
      };
      const results = await runDoctor({ ...d, linearFetch });
      return { results, check: results.find((r) => r.name === "linear"), asked };
    }

    it("passes when the key reaches the configured workspace and team", async () => {
      const { check, asked } = await linearCheck({ key: "fake\n" });
      expect(check).toMatchObject({ status: "ok" });
      expect(check?.fixes).toBeUndefined();
      expect(asked).toBe(1);
    });

    it("leaves a missing mapping to the config check, which names the fields", async () => {
      const { results, check } = await linearCheck({ providers: { tracker: "linear" } });
      expect(check).toBeUndefined();
      expect(results.find((r) => r.name === "config")).toMatchObject({ status: "fail", detail: expect.stringContaining("providers.linear with workspace, prefix, team") });
      expect(results.find((r) => r.name === "github")?.status).toBe("ok");
    });

    it.each([
      ["no key file", {}, "klyro linear key set"],
      ["an empty key", { key: "\n" }, "klyro linear key set"],
      ["a key others can read", { key: "fake", mode: 0o644 }, "only you can read. Set the key again with `klyro linear key set`"],
      ["a key of two lines", { key: "fake\nsecond" }, "on one line"],
    ])("fails on %s and asks Linear nothing", async (_, options, detail) => {
      const { check, asked } = await linearCheck(options);
      expect(check).toMatchObject({ status: "fail", detail: expect.stringContaining(detail) });
      expect(check?.fixes).toBeUndefined();
      expect(asked).toBe(0);
    });

    it.each([
      ["another workspace", () => Response.json({ data: { ...signedIn, viewer: { organization: { urlKey: "another" } } } }), "fail", "The key's workspace is another", true],
      ["another team", () => Response.json({ data: { ...signedIn, team: { id: linear.team, key: "ENG" } } }), "fail", "the team's prefix ENG", true],
      ["another team's id", () => Response.json({ data: { ...signedIn, team: { id: "22222222-2222-4222-8222-222222222222", key: "APP" } } }), "fail", "Check workspace, team and prefix in providers.linear", true],
      ["a used up rate limit", () => new Response("", { status: 429 }), "warn", "not checked: Linear's rate limit is used up", false],
      ["HTTP 401", () => new Response("", { status: 401 }), "fail", "or set another key with `klyro linear key set`", false],
      ["HTTP 403", () => new Response("", { status: 403 }), "fail", "or set another key with `klyro linear key set`", false],
      ["HTTP 500", () => new Response("", { status: 500 }), "fail", "Could not read the Linear team", false],
    ])("reports %s, with a link to the mapping only where Linear answers with another one", async (_, answer, status, detail, linked) => {
      const { check } = await linearCheck({ key: "fake", answer });
      expect(check).toMatchObject({ status, detail: expect.stringContaining(detail) });
      const link = { kind: "page", page: "/settings", setting: "providers.linear", label: 'Open "Linear team mapping" in Settings', command: "klyro config explain providers.linear" };
      expect(check?.fixes).toEqual(linked ? [link] : undefined);
    });
  });

  it("keeps today's detail when tracks.json cannot be read", async () => {
    const fake = fakeFetch({});
    const d = await deps({ env: { GITHUB_TOKEN: "fake-test-token" }, github: { fetch: fake.fetch, throttle: false }, now: NOW });
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(join(d.paths.configDir, "tracks.json"), "{ nope");
    expect((await runDoctor(d)).find((r) => r.name === "github")).toMatchObject({ status: "ok", detail: SIGNED_IN });
  });

  it("reads no repo without tracks", async () => {
    const fake = fakeGraphQlFetch({ body: viewerBody });
    await runDoctor(await deps({ github: { fetch: fake.fetch, throttle: false } }));
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.every((r) => r.url.endsWith("/graphql"))).toBe(true);
  });
});

describe("auto update's skips on the channel release", () => {
  const update = [{ kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" }];
  it.each([
    ["release", "refused", undefined],
    ["release", "unavailable", undefined],
    ["release", "rejected-tag", undefined],
    ["release", "local-changes", undefined],
    ["release", "local-commits", undefined],
    ["release", "no-upstream", undefined],
    ["release", "not-a-clone", undefined],
    ["release", "untrusted", [expect.objectContaining({ kind: "command", command: "klyro update" })]],
    ["release", "fetch-failed", update],
    ["release", undefined, update],
    ["branch", "local-changes", update],
    ["branch", "not-a-clone", update],
  ] as const)("offers after three skips what can help: on %s with %s", async (channel, skipCode, fixes) => {
    const paths = await channelPaths(channel);
    await mkdir(dirname(autoFile(paths.stateDir)), { recursive: true });
    await writeFile(autoFile(paths.stateDir), JSON.stringify({ skips: 3, skipReason: "why", ...(skipCode !== undefined ? { skipCode } : {}), last: { outcome: "skipped", message: "why" } }));
    const result = await checkAutoUpdate({ paths });
    expect(result).toMatchObject({ status: "warn", detail: expect.stringContaining("why") as string });
    expect(result.fixes).toEqual(fixes);
  });
});

describe("the klyro check on the channel release", () => {
  let w: ReleaseWorld;
  beforeAll(async () => {
    w = await releaseWorld();
  });
  afterAll(() => w.end());

  it("is ok with no config file on a clone past the newest release, and names the way back to the branch", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.1.0", w.commits.bare);
    const line = await doctorLine(root, await tempPaths());
    expect(line.status).toBe("ok");
    for (const part of ["follows signed releases", "no signed release newer than", "klyro config set updates.channel branch"]) expect(line.detail).toContain(part);
  });

  it("runs each command with doctor's env and time limit", async () => {
    const { remote, root } = await w.make();
    await w.sign(remote, "v0.2.0", w.commits.next);
    const calls: (RunOptions | undefined)[] = [];
    const line = await doctorLine(root, await channelPaths("release"), (program, args, options) => {
      if (program === "ssh-keygen" || args[1] === root) calls.push(options);
      return runProcess(program, args, options);
    });
    expect(line.detail).toContain("follows signed releases; the signed release v0.2.0");
    expect(calls.length).toBeGreaterThan(5);
    for (const options of calls) {
      expect(options?.timeoutMs).toBe(20_000);
      expect(options?.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    }
  });
});
