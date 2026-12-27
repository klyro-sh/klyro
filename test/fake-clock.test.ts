import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LockTimeoutError, withLock } from "../src/lock.js";
import { FakeClock, tempDir } from "./helpers.js";

/** A limit that two sleeps use up on a clock that moves with each sleep. */
const LIMIT = { waitMs: 100, retryMs: 50 };
const SLEEPS = 10;

/** A lock one caller holds until `release`, on the clock both callers share. */
async function heldLock(clock: FakeClock) {
  const file = join(await tempDir(), "x.lock");
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let taken: () => void = () => {};
  const held = new Promise<void>((resolve) => (taken = resolve));
  const first = withLock(file, { clock, ...LIMIT }, async () => {
    taken();
    await released;
    return "first";
  });
  await held;
  return { file, first, release };
}

/** A clock that calls `onSleep` as the given sleep starts. */
class CountingClock extends FakeClock {
  constructor(private readonly at: number, private readonly onSleep: () => void) {
    super();
  }
  override async sleep(ms: number): Promise<void> {
    if (this.sleeps.length + 1 === this.at) this.onSleep();
    await super.sleep(ms);
  }
}

describe("FakeClock", () => {
  it("lets a caller wait for a lock past its limit once it stands still", async () => {
    let release: () => void = () => {};
    const clock = new CountingClock(SLEEPS, () => release());
    clock.standStill();
    const start = clock.now();
    const lock = await heldLock(clock);
    release = lock.release;
    expect(await withLock(lock.file, { clock, ...LIMIT }, async () => "second")).toBe("second");
    expect(await lock.first).toBe("first");
    expect(clock.now()).toBe(start);
    // The holder still has to remove the file after the last counted sleep, so there may be a few more.
    expect(clock.sleeps.length).toBeGreaterThanOrEqual(SLEEPS);
    expect(new Set(clock.sleeps)).toEqual(new Set([LIMIT.retryMs]));
  });

  it("ends that wait with LockTimeoutError while the lock is held, when it does not stand still", async () => {
    const clock = new FakeClock();
    const lock = await heldLock(clock);
    await expect(withLock(lock.file, { clock, ...LIMIT }, async () => "second")).rejects.toThrow(LockTimeoutError);
    expect(clock.sleeps).toEqual([50, 50]);
    lock.release();
    expect(await lock.first).toBe("first");
  });

  it("lets other work go on in a sleep and moves only with advance once it stands still", async () => {
    const clock = new FakeClock();
    const start = clock.now();
    clock.standStill();
    let ran = false;
    setImmediate(() => (ran = true));
    await clock.sleep(50);
    expect(ran).toBe(true);
    expect(clock.now()).toBe(start);
    expect(clock.sleeps).toEqual([50]);
    clock.advance(1_000);
    expect(clock.now()).toBe(start + 1_000);
  });

  it("moves with each sleep when it does not stand still", async () => {
    const clock = new FakeClock();
    const start = clock.now();
    await clock.sleep(50);
    expect(clock.now()).toBe(start + 50);
    expect(clock.sleeps).toEqual([50]);
  });
});
