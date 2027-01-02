/**
 * Which top-level commands of the CLI a `track-author` session may run
 * (SPEC.md "The author role"). `AUTHOR_DENY` in src/sessions/sandbox.ts
 * refuses it every one of AUTHOR_REFUSED, and so do the CLI (src/cli.ts) and the
 * guard (src/plugin/hooks.ts). test/author-policy.test.ts fails until a new
 * command is in one of the two lists.
 */

/** What an author may run: `recall` reads the repo memory, and its recall count is a write the sandbox blocks. */
export const AUTHOR_COMMANDS: readonly string[] = ["recall"];

/**
 * Every other command, the hidden ones included. `friction` is one of them:
 * its text reaches the triage, which can open a public issue from it.
 */
export const AUTHOR_REFUSED: readonly string[] = [
  "doctor",
  "now",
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

/** Why an author's `klyro` command is refused, by the CLI and by the guard. */
export const AUTHOR_COMMAND_REASON =
  `A track author runs no Klyro command but ${AUTHOR_COMMANDS.map((name) => `\`klyro ${name}\``).join(", ")}. ` +
  "Starting, claiming, approving and publishing are the owner's or Klyro's. Tell the owner in this conversation what you need.";
