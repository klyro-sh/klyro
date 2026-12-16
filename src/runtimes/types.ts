/**
 * The AI runtime seam (SPEC "AI runtime"): what runs every session, helper
 * agent and one-shot model call. Claude Code is the only kind; each later
 * piece of Claude Code coupling moves behind `AgentRuntime` one operation at
 * a time, so this file names only what every runtime is today.
 */

/** The runtime kinds Klyro has, as a `runtimes.<id>.kind` names them. */
export const RUNTIME_KINDS = ["claude-code"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** The id that always resolves, with or without a `runtimes` entry of its own, and the default runtime. */
export const DEFAULT_RUNTIME_ID = "claude-code";

/** What a runtime can do, as SPEC "AI runtime" lists it; a missing one changes what Klyro lets a role do on it. */
export const RUNTIME_CAPABILITIES = [
  "file-deny-rules",
  "pre-tool-hook",
  "os-sandbox",
  "resume",
  "transcripts-with-usage",
  "helper-agents",
  "auto-compact",
  "remote-control",
  "tool-limits",
] as const;
export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];

/** One configured runtime: a kind under an id, with its settings resolved. */
export interface AgentRuntime {
  /** The id config names it by, such as `claude-code`. */
  readonly id: string;
  readonly kind: RuntimeKind;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
  /** The CLI it runs: a name on PATH or an absolute path. */
  readonly command: string;
}
