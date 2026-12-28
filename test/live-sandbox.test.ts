import { describe, expect, it } from "vitest";
import { cut, liveChoice, refusalOf } from "./live-sandbox.js";

describe("the choice for the sandbox's live tests", () => {
  it.each([undefined, "", "1", "Required"])("skips with the reason where a sandbox is refused and the variable is %j", (setting) => {
    expect(liveChoice(setting, "bwrap: no")).toEqual({ do: "skip", reason: "bwrap: no" });
  });

  it("fails with the reason where a sandbox is refused and required", () => {
    expect(liveChoice("required", "bwrap: no")).toEqual({ do: "fail", reason: "bwrap: no" });
  });

  it.each([undefined, "required"])("runs where a sandbox starts and the variable is %j", (setting) => {
    expect(liveChoice(setting, undefined)).toEqual({ do: "run" });
  });
});

describe("the reason of a refusal", () => {
  it("is undefined when the program started", () => {
    expect(refusalOf("bwrap", { status: 0, stderr: "a warning" })).toBeUndefined();
  });

  it.each([
    ["the program's own error", { status: 1, stderr: "bwrap: setting up uid map: Permission denied\n" }, "bwrap: setting up uid map: Permission denied"],
    ["why it did not start", { status: null, stderr: null, error: new Error("spawnSync bwrap ENOENT") }, "spawnSync bwrap ENOENT"],
    ["its exit code when it said nothing", { status: 3, stderr: "" }, "exit code 3"],
  ])("holds %s", (_name, tried, said) => {
    expect(refusalOf("bwrap", tried)).toBe(`bwrap cannot start a sandbox here, also without Klyro: ${said}`);
  });

  it("is cut to a fixed length", () => {
    expect(cut("x".repeat(2_000))).toBe("x".repeat(2_000));
    expect(cut("x".repeat(2_001))).toBe(`${"x".repeat(2_000)}… (cut)`);
  });
});
