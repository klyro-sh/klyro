import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { systemClock } from "../src/clock.js";
import { egressCommandDeps, type EgressCommandDeps, registerEgressCommands } from "../src/commands/egress.js";
import { egressFile } from "../src/egress/session-file.js";
import { EGRESS_JOB, JOBS } from "../src/install.js";
import { EGRESS_KLYRO_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { UNRECORDED_COMMANDS } from "../src/terminal-activity.js";
import { content, FakePorts, noSources, put } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { fakeRunner, tempDir, tempPaths } from "./helpers.js";

const P = 26_001;
const running: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

/** Waits, without a real pause, until `done`. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await turn();
}

/** Runs `klyro egress serve` on fakes; its scans follow each other without a pause. */
function serve(stateDir: string, more: Partial<EgressCommandDeps> = {}) {
  const ports = new FakePorts();
  const lines: string[] = [];
  const codes: number[] = [];
  const limits: number[] = [];
  let signal = (): void => {};
  const output = Object.assign(new EventEmitter(), { write: (text: string) => lines.push(text) > 0 });
  const program = new Command().exitOverride();
  registerEgressCommands(program, {
    env: {},
    stateDir,
    clock: {
      now: () => systemClock.now(),
      sleep: () => turn(),
    },
    sources: noSources(),
    start: ports.start,
    // The limit of the closes is over at once.
    after: (ms, fn) => {
      limits.push(ms);
      const timer = setImmediate(fn);
      return () => clearImmediate(timer);
    },
    output: output as unknown as EgressCommandDeps["output"],
    onSignal: (handler) => (signal = handler),
    exit: (code) => codes.push(code),
    ...more,
  });
  const ended = program.parseAsync(["egress", "serve"], { from: "user" });
  const stop = async (): Promise<void> => {
    signal();
    await ended;
  };
  running.push(() => stop().catch(() => {}));
  return { ports, lines, codes, limits, ended, stop };
}

const lockOf = (stateDir: string): string => join(stateDir, "egress.lock");

describe("klyro egress serve", () => {
  it("opens and closes ports as files come and go, and on a signal closes all, removes its lock and exits 0", async () => {
    const stateDir = await tempDir();
    const { ports, lines, codes, stop } = serve(stateDir);
    await until(() => lines.length > 0);
    expect(lines).toEqual(["egress proxy started\n"]);
    expect((await readFile(lockOf(stateDir), "utf8")).trim()).toBe(String(process.pid));
    await put(stateDir, "a", content("a", P));
    await until(() => ports.open.has(P));
    await rm(egressFile(stateDir, "a"));
    await until(() => !ports.open.has(P));
    await put(stateDir, "b", content("b", P));
    await until(() => ports.open.has(P));
    expect(codes).toEqual([]);
    await stop();
    expect(ports.ports()).toEqual([]);
    expect(codes).toEqual([0]);
    expect(existsSync(lockOf(stateDir))).toBe(false);
  });

  it("ends when a close never settles, after one limit of 2 seconds", async () => {
    const stateDir = await tempDir();
    const { ports, codes, limits, stop } = serve(stateDir);
    ports.hanging.add(P);
    ports.hanging.add(P + 1);
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", content("b", P + 1));
    await until(() => ports.open.size === 2);
    await stop();
    expect(limits).toEqual([2_000]);
    expect(codes).toEqual([0]);
    expect(existsSync(lockOf(stateDir))).toBe(false);
  });

  it("does not wait for a scan whose closes never settle, and opens nothing more", async () => {
    const stateDir = await tempDir();
    const ends: (() => void)[] = [];
    for (const i of [0, 1, 2]) await put(stateDir, `s${i}`, content(`s${i}`, P + i));
    let changes: (() => Promise<unknown>) | undefined = async () => {
      for (const i of [0, 1, 2]) await rm(egressFile(stateDir, `s${i}`));
      await put(stateDir, "new", content("new", P + 9));
    };
    // The files change between two scans, and no limit ends by itself.
    const { ports, codes, stop } = serve(stateDir, {
      clock: {
        now: () => systemClock.now(),
        sleep: async () => {
          await changes?.();
          changes = undefined;
        },
      },
      after: (_ms, fn) => (ends.push(fn), () => {}),
    });
    for (const i of [0, 1, 2]) ports.hanging.add(P + i);
    await until(() => ends.length > 0);
    await stop();
    expect(codes).toEqual([0]);
    expect(existsSync(lockOf(stateDir))).toBe(false);
    for (const end of ends) end();
    for (let i = 0; i < 20; i++) await turn();
    expect(ports.started).toHaveLength(3);
    expect(ports.open.has(P + 9)).toBe(false);
  });

  it("runs once: a second one names the holder and starts nothing", async () => {
    const stateDir = await tempDir();
    const first = serve(stateDir);
    await until(() => first.lines.length > 0);
    const second = serve(stateDir);
    await expect(second.ended).rejects.toThrow(`pid ${process.pid}`);
    expect(second.lines).toEqual([]);
    expect(second.codes).toEqual([]);
    expect(existsSync(lockOf(stateDir))).toBe(true);
  });

  describe("with a lock that is left", () => {
    const left = async (stateDir: string, secondsAgo: number): Promise<void> => {
      await writeFile(lockOf(stateDir), "4242\n");
      const at = Date.now() / 1_000 - secondsAgo;
      await utimes(lockOf(stateDir), at, at);
    };

    it("starts when its process is gone", async () => {
      const stateDir = await tempDir();
      await left(stateDir, 10);
      const { lines } = serve(stateDir, { uptime: () => 1_000, isAlive: () => false });
      await until(() => lines.length > 0);
    });

    it("starts when it is from before the machine started, whoever has its pid now", async () => {
      const stateDir = await tempDir();
      await left(stateDir, 2_000);
      const { lines } = serve(stateDir, { uptime: () => 1_000, isAlive: () => true });
      await until(() => lines.length > 0);
    });

    it("does not start when it is newer and its process lives", async () => {
      const stateDir = await tempDir();
      await left(stateDir, 500);
      await expect(serve(stateDir, { uptime: () => 1_000, isAlive: () => true }).ended).rejects.toThrow("pid 4242");
    });
  });

  it.each(["throws", "emits an error"])("goes on when its output %s on every line", async (how) => {
    const stateDir = await tempDir();
    const emitter = new EventEmitter();
    const failed = new Error("EPIPE");
    const output = Object.assign(emitter, {
      write: () => {
        if (how === "throws") throw failed;
        // Unheard, this would throw out of the timer and end the process.
        setImmediate(() => emitter.emit("error", failed));
        return false;
      },
    });
    const { ports, codes, stop } = serve(stateDir, { output: output as unknown as EgressCommandDeps["output"] });
    await put(stateDir, "a", content("a", P));
    await until(() => ports.open.has(P));
    await rm(egressFile(stateDir, "a"));
    await until(() => !ports.open.has(P));
    await stop();
    expect(codes).toEqual([0]);
  });

  it("is refused in a session, before it takes the lock", async () => {
    for (const env of [{ KLYRO_SESSION: "s" }, { KLYRO_SESSION: "" }, { KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "worker" }]) {
      const stateDir = await tempDir();
      const { ended, lines, codes } = serve(stateDir, { env });
      await expect(ended).rejects.toThrow(EGRESS_KLYRO_ONLY);
      expect([...lines, ...codes]).toEqual([]);
      expect(existsSync(lockOf(stateDir))).toBe(false);
    }
  });

  it("is refused by the guard in every role", () => {
    for (const role of ["worker", "manager", "triage"]) {
      for (const command of [
        "klyro egress serve",
        "/usr/local/bin/klyro egress serve",
        "node dist/bin.js egress serve",
        "/x/dist/bin.js egress serve",
        "npx klyro egress serve",
        "env -u KLYRO_ROLE -u KLYRO_SESSION klyro egress serve",
        "env KLYRO_STATE_DIR=/tmp/x node dist/bin.js egress serve",
        "true; klyro egress serve",
      ]) {
        expect(guardBash(command, role), `${role}: ${command}`).toBe(EGRESS_KLYRO_ONLY);
      }
      expect(guardBash("klyro track list", role)).toBeUndefined();
    }
  });

  it("reads the owner's environments and the secret store of this Klyro", async () => {
    const paths = await tempPaths();
    const secretStore = new FakeSecretStore();
    const deps = egressCommandDeps({ env: {}, paths, run: fakeRunner(() => undefined).run, secretStore });
    const { sources } = deps;
    expect(deps.sources).toBe(sources);
    expect(sources.store).toBe(secretStore);
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.configDir, "environments.json"), JSON.stringify({ version: 1, environments: {}, tracks: { "acme/app#1": { environment: null } }, repos: {} }));
    expect(await sources.environments.forTicket(parseTicketRef("acme/app#1"), "acme/app")).toEqual({ kind: "none", binding: { kind: "track", target: "acme/app#1" } });
  });

  it("is a command that the help does not list, that leaves no line in the activity log, and that only the egress job runs", async () => {
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    const program = buildProgram({ env: { KLYRO_ROLE: "worker" }, paths, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    expect(program.commands.find((c) => c.name() === "egress")?.commands.map((c) => c.name())).toEqual(["serve"]);
    expect(program.helpInformation()).toContain("helper");
    expect(program.helpInformation()).not.toContain("egress");
    await expect(program.parseAsync(["egress", "serve"], { from: "user" })).rejects.toThrow(EGRESS_KLYRO_ONLY);
    expect(UNRECORDED_COMMANDS).toContain("egress serve");
    expect(JOBS.flatMap(({ args }) => args)).not.toContain("egress");
    expect(EGRESS_JOB.args).toEqual(["egress", "serve"]);
    expect(WORKER_DENY.filter((entry) => entry.includes("egress"))).toEqual([]);
  });
});
