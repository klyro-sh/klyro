import { z } from "zod";
import type { DenyRule, SecurityPolicy } from "../types.js";

/**
 * Codex's rendering of Klyro's session security policy: the policy itself, as
 * one plain object in a fixed order. Codex has no single file that says all
 * of it. src/runtimes/codex/session-profile.ts makes the permission profile
 * from this object. The command rules and the commands that run outside the
 * sandbox are here by name; what holds them is the server
 * `klyro outside-commands` and the guard (src/runtimes/codex/session-hooks.ts).
 */

const rule = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["read", "edit"]), path: z.string() }),
  z.strictObject({ kind: z.literal("command"), pattern: z.string() }),
]);

/** What `renderCodexSessionSettings` gives. Strict, so a part of a policy that a reader does not know is never passed over. */
export const codexSessionSettingsSchema = z.strictObject({
  role: z.enum(["manager", "worker", "triage"]),
  autoCompactPercent: z.number().nullable(),
  remoteControl: z.string(),
  ownMcpAddresses: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("localhost"), port: z.number() }),
    z.strictObject({ kind: z.literal("domain"), domain: z.string(), path: z.string() }),
  ])),
  rules: z.array(rule).nullable(),
  sandbox: z.strictObject({
    writable: z.array(z.string()),
    allowedHosts: z.array(z.string()),
    outsideCommands: z.array(z.string()),
    failIfUnavailable: z.boolean(),
  }).nullable(),
});
export type CodexSessionSettings = z.infer<typeof codexSessionSettingsSchema>;

/** Why a session without a worker's sandbox does not start: Codex has no other way to hold the deny rules. */
export const NEEDS_SANDBOX = "A session on Codex needs `sessions.sandbox.enabled` and a worker's sandbox, so no manager or triage can run there";

function ruleOf(from: DenyRule): z.infer<typeof rule> {
  if (from.kind === "reach") throw new Error(`A session on Codex cannot be held to the reach rule for ${from.what}; Klyro built a policy for another runtime.`);
  return from.kind === "command" ? { kind: from.kind, pattern: from.pattern } : { kind: from.kind, path: from.path };
}

/**
 * The settings of one session. Key and list order are part of their hash in
 * the launch record. Throws on a policy with an OS sandbox and no deny rules,
 * which `buildSecurityPolicy` never builds, and on one that names an egress
 * proxy's port: left out, the session's network would pass the proxy by. Throws
 * for a track author and on a `reach` rule too: Klyro cannot hold either there.
 */
export function renderCodexSessionSettings({ role, autoCompactPercent, remoteControl, ownMcpAddresses, rules, sandbox }: SecurityPolicy): CodexSessionSettings {
  if (role === "track-author") throw new Error("A track-author session cannot run on Codex; Klyro built a policy for another runtime.");
  if (rules === null && sandbox !== null) throw new Error("A session security policy with an OS sandbox needs its deny rules; Klyro built an inconsistent policy.");
  if (sandbox?.egressPort !== undefined) throw new Error("A session on Codex cannot send its network to Klyro's egress proxy; Klyro built a policy for another runtime.");
  return {
    role,
    autoCompactPercent,
    remoteControl,
    ownMcpAddresses: ownMcpAddresses.map((address) =>
      address.kind === "localhost" ? { kind: address.kind, port: address.port } : { kind: address.kind, domain: address.domain, path: address.path }),
    rules: rules === null ? null : rules.map(ruleOf),
    sandbox: sandbox === null ? null : {
      writable: [...sandbox.writable],
      allowedHosts: [...sandbox.allowedHosts],
      outsideCommands: [...sandbox.outsideCommands],
      failIfUnavailable: sandbox.failIfUnavailable,
    },
  };
}
