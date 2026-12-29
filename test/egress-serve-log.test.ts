import { describe, expect, it } from "vitest";
import { EgressLog } from "../src/egress/serve-log.js";
import type { SecretMisuse, SecretUse } from "../src/egress/tls-end.js";
import { FakeClock } from "./helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function setup() {
  const clock = new FakeClock();
  const lines: string[] = [];
  const log = new EgressLog(clock, (text) => lines.push(text));
  const refuse = (host: string, session = "a"): void => log.refusal(session, { host, port: 443, reason: "not-listed" });
  return { clock, lines, log, refuse };
}

describe("the log of klyro egress serve", () => {
  it("prints 20 refusals a minute, and the count of the rest once the minute is over", () => {
    const { clock, lines, log, refuse } = setup();
    for (let i = 0; i < 100; i++) refuse(`h${i}.test`);
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("a: refused h0.test:443: not-listed\n");
    clock.advance(MINUTE - 1);
    log.tick();
    expect(lines).toHaveLength(20);
    clock.advance(1);
    log.tick();
    log.tick();
    expect(lines.slice(20)).toEqual(["a: 80 more refusals and errors in a minute, not printed\n"]);
  });

  it("prints the count when the session's file goes, and when the process ends", () => {
    for (const end of [(log: EgressLog) => log.keepOnly(new Set(["b"])), (log: EgressLog) => log.forget("a"), (log: EgressLog) => log.end()]) {
      const { lines, log, refuse } = setup();
      for (let i = 0; i < 100; i++) refuse(`h${i}.test`);
      end(log);
      expect(lines.slice(20)).toEqual(["a: 80 more refusals and errors in a minute, not printed\n"]);
      expect(log.remembered("a")).toBe(0);
    }
  });

  it("counts error codes with the refusals, per session", () => {
    const { lines, log, refuse } = setup();
    for (let i = 0; i < 15; i++) log.error("a", "ECONNRESET");
    for (let i = 0; i < 15; i++) refuse(`h${i}.test`);
    refuse("h0.test", "b");
    log.end();
    expect(lines.filter((line) => line === "a: error ECONNRESET\n")).toHaveLength(15);
    expect(lines.filter((line) => line.startsWith("a: refused"))).toHaveLength(5);
    expect(lines).toContain("a: 10 more refusals and errors in a minute, not printed\n");
    expect(lines).toContain("b: refused h0.test:443: not-listed\n");
  });

  it("prints the same refusal once an hour, and does not count the others", () => {
    const { clock, lines, log, refuse } = setup();
    refuse("h.test");
    for (let i = 0; i < 50; i++) refuse("h.test");
    clock.advance(HOUR - 1);
    refuse("h.test");
    log.tick();
    expect(lines).toEqual(["a: refused h.test:443: not-listed\n"]);
    clock.advance(1);
    refuse("h.test");
    expect(lines).toEqual(["a: refused h.test:443: not-listed\n", "a: refused h.test:443: not-listed\n"]);
    // Another port or reason is another refusal.
    log.refusal("a", { host: "h.test", port: 80, reason: "not-listed" });
    log.refusal("a", { host: "h.test", port: 443, reason: "address" });
    expect(lines).toHaveLength(4);
  });

  it("does not remember a refusal it did not print", () => {
    const { clock, lines, log, refuse } = setup();
    for (let i = 0; i < 100_000; i++) refuse(`h${i}.test`);
    expect(log.remembered("a")).toBe(20);
    clock.advance(MINUTE);
    refuse("h99999.test");
    expect(lines.at(-1)).toBe("a: refused h99999.test:443: not-listed\n");
  });

  it("remembers at most 1,200 refusals of a session, and none once its file is gone", () => {
    const { clock, lines, log, refuse } = setup();
    let n = 0;
    const refuseNew = (count: number): void => {
      for (let i = 0; i < count; i++) refuse(`h${n++}.test`);
    };
    refuseNew(1);
    clock.advance(59_000);
    refuseNew(19);
    clock.advance(1_000);
    let most = 0;
    for (let minute = 1; minute < 180; minute++) {
      refuseNew(20);
      most = Math.max(most, log.remembered("a"));
      clock.advance(MINUTE);
    }
    expect(lines).toHaveLength(20 * 180);
    expect(most).toBe(1_200);
    log.keepOnly(new Set());
    expect(log.remembered("a")).toBe(0);
  });

  it("goes on when the clock is set back", () => {
    const { clock, lines, log, refuse } = setup();
    for (let i = 0; i < 21; i++) refuse(`h${i}.test`);
    clock.advance(-24 * HOUR);
    log.tick();
    refuse("new.test");
    expect(lines.slice(20)).toEqual(["a: 1 more refusals and errors in a minute, not printed\n", "a: refused new.test:443: not-listed\n"]);
  });

  it("prints a problem once, and again when it changed or came back", () => {
    const { lines, log } = setup();
    for (const text of ["x", "x", "y", "y"]) log.problem(text, "a");
    log.fine("a");
    log.problem("y", "a");
    for (const text of ["x", "x"]) log.problem(text);
    log.fine();
    log.problem("x");
    expect(lines).toEqual(["a: x\n", "a: y\n", "a: y\n", "x\n", "x\n"]);
  });

  it("escapes a host, and prints no code that is not one", () => {
    const { lines, log, refuse } = setup();
    refuse("evil\n\u001b[2Jb: port 1 opened");
    log.error("a", "Bearer MARKER\n");
    expect(lines).toEqual(["a: refused evil\\u000a\\u001b[2Jb: port 1 opened:443: not-listed\n", "a: error UNKNOWN\n"]);
  });

  it("drops a line that cannot be written", () => {
    const log = new EgressLog(new FakeClock(), () => {
      throw new Error("EPIPE");
    });
    log.event("x");
    log.refusal("a", { host: "h.test", port: 443, reason: "not-listed" });
    log.end();
  });

  describe("of a session's secrets", () => {
    const use = (more: Partial<SecretUse> = {}): SecretUse => ({ secret: "openai", host: "api.test", method: "POST", path: "/MARKER", status: 200, ...more });
    const misuse = (more: Partial<SecretMisuse> = {}): SecretMisuse => ({ secret: "openai", host: "api.test", place: "body", ...more });

    it("prints a use without its path, again only after an hour, and a misuse again after a minute", () => {
      const { clock, lines, log } = setup();
      const both = (): void => {
        log.use("a", use());
        log.misuse("a", misuse());
      };
      both();
      both();
      log.use("a", use({ path: "/other" }));
      const [used, misused] = ["a: used openai on api.test: POST 200\n", "a: misused openai on api.test: body\n"];
      expect(lines).toEqual([used, misused]);
      clock.advance(MINUTE - 1);
      both();
      expect(lines).toHaveLength(2);
      clock.advance(1);
      both();
      expect(lines.slice(2)).toEqual([misused]);
      clock.advance(HOUR - MINUTE - 1);
      log.use("a", use());
      expect(lines).toHaveLength(3);
      clock.advance(1);
      log.use("a", use());
      log.use("a", use({ status: "failed" }));
      expect(lines.slice(3)).toEqual([used, "a: used openai on api.test: POST failed\n"]);
    });

    it("limits each kind on its own, so that none hides another", () => {
      const { clock, lines, log, refuse } = setup();
      for (let i = 0; i < 21; i++) log.misuse("a", misuse({ host: `h${i}.test` }));
      expect(lines).toHaveLength(20);
      log.use("a", use());
      refuse("h.test");
      expect(lines.slice(20)).toEqual(["a: used openai on api.test: POST 200\n", "a: refused h.test:443: not-listed\n"]);
      for (let i = 0; i < 22; i++) log.use("a", use({ host: `h${i}.test` }));
      clock.advance(MINUTE);
      lines.length = 0;
      log.tick();
      expect(lines).toEqual(["a: 3 more uses in a minute, not printed\n", "a: 1 more misuses in a minute, not printed\n"]);
    });

    it("remembers at most 1,200 lines of each kind", () => {
      const { clock, log } = setup();
      for (let i = 0; i < 1_300; i++) {
        log.use("a", use({ host: `h${i}.test` }));
        log.misuse("a", misuse({ host: `h${i}.test` }));
        clock.advance(MINUTE / 20);
      }
      expect([log.remembered("a", "uses"), log.remembered("a", "misuses"), log.remembered("a")]).toEqual([1_200, 1_200, 0]);
    });
  });
});
