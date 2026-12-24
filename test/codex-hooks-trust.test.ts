import { describe, expect, it } from "vitest";
import { type CommandHook, hookIdentity, trustedHash } from "../src/runtimes/codex/session-hooks.js";

/** The hash by which Codex trusts a hook (klyro-sh/klyro#639), from its source at tag rust-v0.180.0. A wrong one stops every session's start with a question. */

const klyro = (name: string, more: Partial<CommandHook> = {}): CommandHook => ({ command: `'/opt/node' '/opt/klyro/dist/bin.js' hook ${name} --runtime codex`, timeout: 30, ...more });

describe("the hash of a hook", () => {
  it("is the one in Codex's own test (codex-rs/core/tests/suite/hooks.rs)", () => {
    const hook = { command: "python3 -I -S ${PLUGIN_ROOT}/hooks/pre_tool_use_hook.py", timeout: 600 };
    expect(trustedHash(hookIdentity("pre_tool_use", hook, "^Bash$"))).toBe("sha256:c9ee1aca1b5d8c72b99df6571c87d61350b09f7f4594ae30e7250a2027e9d76b");
  });

  it.each([
    [
      "pre_tool_use", klyro("guard-tool", { onFailure: "block" }),
      `{"event_name":"pre_tool_use","hooks":[{"async":false,"command":"'/opt/node' '/opt/klyro/dist/bin.js' hook guard-tool --runtime codex","onFailure":"block","timeout":30,"type":"command"}]}`,
      "sha256:be862748c85256885c3cea668ea72d9893b23fec09e143a90710ae30b6cb5428",
    ],
    [
      "session_start", klyro("session-start", { onFailure: "block", additionalContextLimit: 0 }),
      `{"event_name":"session_start","hooks":[{"additionalContextLimit":0,"async":false,"command":"'/opt/node' '/opt/klyro/dist/bin.js' hook session-start --runtime codex","onFailure":"block","timeout":30,"type":"command"}]}`,
      "sha256:65c023b84c9ddb5346a1fb3a5d9129d81f0fd285ef129b44da64536837dc40b7",
    ],
  ] as const)("of Klyro's %s hook is made from Codex's text", (event, hook, text, hash) => {
    expect(hookIdentity(event, hook)).toBe(text);
    expect(trustedHash(text)).toBe(hash);
  });

  it("names a context limit first, and only one that is not Codex's default", () => {
    const text = (additionalContextLimit?: number) => hookIdentity("stop", klyro("stop", additionalContextLimit === undefined ? {} : { additionalContextLimit }));
    expect(text(0)).toContain('"hooks":[{"additionalContextLimit":0,"async":false,');
    expect(text(20_000)).toContain('"hooks":[{"additionalContextLimit":20000,"async":false,');
    expect(text()).not.toContain("additionalContextLimit");
    expect(text(2500)).toBe(text());
  });
});
