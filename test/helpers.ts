import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { Clock } from "../src/clock.js";
import type { Runner, RunResult } from "../src/exec.js";
import { resolvePaths, type KlyroPaths } from "../src/paths.js";
import type { ClerkDeps } from "../src/pipeline/clerk.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "klyro-test-"));
  dirs.push(dir);
  return dir;
}

/** Fails when a state folder holds anything but an empty `run` for the owner alone, which `withRunFolder` leaves. */
export async function expectOnlyEmptyRun(stateDir: string): Promise<void> {
  const names = await readdir(stateDir);
  if (names.length === 0) return;
  expect(names, "the state folder afterwards").toEqual(["run"]);
  const run = join(stateDir, "run");
  expect(await readdir(run), "the run folder afterwards").toEqual([]);
  expect((await stat(run)).mode & 0o777).toBe(0o700);
}

export async function tempPaths(): Promise<KlyroPaths> {
  const root = await tempDir();
  return resolvePaths({ KLYRO_CONFIG_DIR: join(root, "config"), KLYRO_STATE_DIR: join(root, "state") }, root);
}

/**
 * Fails when `run` takes `limit` milliseconds or longer in each of three tries, and stops at the first one under it. One
 * slow moment of a busy machine so fails no test, while code that is slow every time still does. `what` names the input.
 */
export function expectFast(run: () => void, what?: string, limit = 1_000): void {
  let best = Number.POSITIVE_INFINITY;
  for (let tries = 0; tries < 3 && best >= limit; tries += 1) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  expect(best, what).toBeLessThan(limit);
}

const notInTests = () => Promise.reject(new Error("not in tests"));

/** The clerk's `tracks` with every call refused: spread it first, then add the ones a suite answers. */
export const offlineTracks: ClerkDeps["tracks"] = {
  read: notInTests,
  readTicket: notInTests,
  setStatus: notInTests,
  readBrief: notInTests,
  readResult: notInTests,
  readTrustedConversation: notInTests,
};

/**
 * A clock that only moves when the code under test sleeps or the test advances it. After `standStill()` only
 * `advance` moves the time.
 */
export class FakeClock implements Clock {
  readonly sleeps: number[] = [];
  private still = false;
  constructor(public time = Date.UTC(2026, 11, 10, 12, 0, 0)) {}
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    if (this.still) await new Promise<void>((resolve) => setImmediate(resolve));
    else this.time += ms;
  }
  /** From now on a sleep lets other work go on and moves no time, so a wait for a lock another caller holds never runs out. */
  standStill(): void {
    this.still = true;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

export interface FakeCall {
  readonly program: string;
  readonly args: readonly string[];
}

/** A Runner that records calls and answers from a handler. */
export function fakeRunner(handler: (program: string, args: readonly string[]) => Partial<RunResult> | undefined) {
  const calls: FakeCall[] = [];
  const run: Runner = async (program, args) => {
    calls.push({ program, args: [...args] });
    const result = handler(program, args) ?? { code: 127, stderr: `${program}: not found` };
    return { code: result.code ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { run, calls };
}

/** A fetch that answers GitHub GraphQL queries with `data`, or a given status. */
export function fakeGraphQlFetch(answer: { status?: number; body: unknown; headers?: Record<string, string> }) {
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), authorization: headers.get("authorization") });
    return new Response(JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: { "content-type": "application/json", ...answer.headers },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

/**
 * How `work` ends within `ms`: its rejection's message, "resolved", or
 * "timed out". It times only `work`, so a test's setup never counts.
 */
export async function rejectionWithin(work: Promise<unknown>, ms: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const watchdog = new Promise<string>((done) => {
    timer = setTimeout(() => done("timed out"), ms);
  });
  const ended = work.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  try {
    return await Promise.race([ended, watchdog]);
  } finally {
    clearTimeout(timer);
  }
}

/** The process number a program wrote into a file; throws while there is none. */
export function pidIn(file: string): number {
  const pid = Number(readFileSync(file, "utf8"));
  if (!Number.isInteger(pid) || pid < 1) throw new Error(`${file} holds no process number`);
  return pid;
}

/** Waits until no process has this number. One that was killed keeps it until the system has reaped it. */
export async function goneSoon(pid: number): Promise<void> {
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), { timeout: 10_000 });
}
