/**
 * Which top-level commands of the CLI a `track-author` session may run
 * (SPEC.md "The author role"). `AUTHOR_DENY` in src/sessions/sandbox.ts
 * refuses it every one of AUTHOR_REFUSED. test/author-policy.test.ts fails
 * until a new command is in one of the two lists.
 */

/** What an author may run: `recall` reads the repo memory, and its recall count is a write the sandbox blocks. */
export const AUTHOR_COMMANDS: readonly string[] = ["recall"];

/**
 * Every other command, the hidden ones included. `friction` is one of them:
 * its text reaches the triage, which can open a public issue from it.
 */
export const AUTHOR_REFUSED: readonly string[] = [
  "doctor",
  "config",
  "track",
  "ticket",
  "session",
  "worker",
  "change",
  "runner",
  "clerk",
  "events",
  "install",
  "uninstall",
  "janitor",
  "update",
  "brief",
  "hook",
  "away",
  "snapshot",
  "friction",
  "triage",
  "scorecard",
  "memory-digest",
  "stats",
  "daily",
  "finding",
  "remember",
  "forget",
  "overlaps",
  "remote",
  "identity",
  "mcp",
  "api",
  "prove",
  "check",
  "role",
  "runtime",
  "helper",
  "outside-commands",
  "egress",
  "local-ask",
  "linear",
  "push",
  "decision",
  "inbox",
  "passkey",
  "repo-trust",
  "secret",
  "draft",
  "env",
  "verify",
];
