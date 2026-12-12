import { describe, expect, it } from "vitest";
import type { Decision } from "../src/decisions/model.js";
import { clerkAfterMergeAnswer } from "../src/web/merge-answer.js";

const asked = (id: string, session: string, kind: string) => ({ posted: { id, session, kind } }) as unknown as Decision;
const merge = asked("merge-25-a-b", "clerk", "approval");
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("clerkAfterMergeAnswer", () => {
  it("runs the clerk for its own merge question only", async () => {
    let runs = 0;
    const answered = clerkAfterMergeAnswer(async () => void runs++, () => {});
    answered(asked("cache", "klyro-manager-o-r-1", "decision"));
    answered(asked("merge-25-a-b", "klyro-manager-o-r-1", "approval"));
    await settle();
    expect(runs).toBe(0);
    answered(merge);
    await settle();
    expect(runs).toBe(1);
  });

  it("logs what a run threw, also when it is no Error", async () => {
    const lines: string[] = [];
    clerkAfterMergeAnswer(() => Promise.reject("no token"), (line) => lines.push(line))(merge);
    await settle();
    expect(lines).toEqual(["The clerk run after a merge answer failed: no token"]);
  });

  it("runs once more for answers given during a run, and goes on after a failed one", async () => {
    const ends: Array<(error?: Error) => void> = [];
    const lines: string[] = [];
    const answered = clerkAfterMergeAnswer(
      () => new Promise<void>((resolve, reject) => ends.push((error) => (error === undefined ? resolve() : reject(error)))),
      (line) => lines.push(line),
    );
    answered(merge);
    answered(merge);
    answered(merge);
    expect(ends.length).toBe(1);
    ends[0]?.(new Error("GitHub is down"));
    await settle();
    expect(ends.length).toBe(2);
    expect(lines).toEqual(["The clerk run after a merge answer failed: GitHub is down"]);
    ends[1]?.();
    await settle();
    expect(ends.length).toBe(2);
    answered(merge);
    expect(ends.length).toBe(3);
    ends[2]?.();
  });
});
