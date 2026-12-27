import { expect, it } from "vitest";
import { waitForProxy } from "../src/egress/ready.js";
import { FakeClock } from "./helpers.js";

it("waits for the first true answer, a quarter of a second after each false one", async () => {
  const clock = new FakeClock(5_000);
  const asked: [port: number, at: number][] = [];
  const answers = async (port: number) => asked.push([port, clock.now() - 5_000]) === 3;
  expect(await waitForProxy({ port: 26_001, clock, answers })).toBe(true);
  expect(asked).toEqual([[26_001, 0], [26_001, 250], [26_001, 500]]);
});

it("gives up once 10 seconds are over, also when each try takes its whole second", async () => {
  for (const [tryMs, tries] of [[0, 40], [1_000, 8]] as const) {
    const clock = new FakeClock(0);
    let asked = 0;
    const answers = async () => {
      asked++;
      await clock.sleep(tryMs);
      return false;
    };
    expect(await waitForProxy({ port: 26_001, clock, answers })).toBe(false);
    expect(asked).toBe(tries);
    expect(clock.now()).toBe(10_000);
  }
});
