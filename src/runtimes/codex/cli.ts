import type { ProbeRun, RuntimeProbe } from "../types.js";
import { versionBelow } from "../verdict.js";

/**
 * The oldest Codex CLI whose source has every flag, config key, feature name
 * and variable `ask` and the isolation check rely on (docs/runtimes/codex.md
 * lists them). `view_image` came last: an older CLI cannot turn that tool off.
 */
export const MIN_CODEX_VERSION = "0.147.0";

/** The oldest Codex CLI for sessions: the release whose source Klyro's session files are written from. */
export const MIN_CODEX_SESSION_VERSION = "0.180.0";

/** Whether the CLI is installed, new enough and signed in. The CLI's own text, which may name the account, is never returned. */
export async function codexProbe(command: string, run: ProbeRun): Promise<RuntimeProbe> {
  const requirement = `${MIN_CODEX_VERSION} or newer`;
  const result = await run(command, ["--version"], { timeoutMs: 15_000 });
  if (result.code !== 0) return { installed: false, version: null, requirement, versionOk: null, signedIn: null };
  const [, release, suffix = ""] = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+)(-[0-9a-z.-]{1,40})?$/i.exec(result.stdout.trim()) ?? [];
  const login = await run(command, ["login", "status"], { timeoutMs: 15_000 });
  const message = (login.stdout + "\n" + login.stderr).trim();
  const signedIn = login.code === 0 && /^Logged in\b/i.test(message) ? true : /^Not logged in\b/i.test(message) ? false : null;
  if (release === undefined) return { installed: true, version: null, requirement, versionOk: null, signedIn };
  const version = release + suffix;
  return { installed: true, version, requirement, versionOk: !versionBelow(version, MIN_CODEX_VERSION), signedIn };
}
