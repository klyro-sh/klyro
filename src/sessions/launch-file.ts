import { join } from "node:path";
import { z } from "zod";

/**
 * A session's launch record on disk, and the error a session command fails
 * with. A leaf file: src/sessions/service.ts and the files it uses both import
 * it, so it imports nothing of Klyro.
 */

export class SessionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionError";
  }
}

/** Where a session's launch record is written: beside its settings, removed when the session stops. */
export function launchRecordFile(stateDir: string, session: string): string {
  return join(stateDir, "sessions", session, "launch.json");
}

/**
 * How a session started, kept in `sessions/<session>/launch.json` so a later
 * restore can start it again the same way. Klyro writes it when the session
 * starts (`SessionService.launch`) and it goes with the session's folder when
 * the session stops. A restore never trusts it: `checkLaunchRecord` compares
 * every field with what Klyro derives from the ref and the current config.
 */
export const launchRecordSchema = z.strictObject({
  version: z.literal(1),
  /** The runtime id the session started on; absent means `claude-code`, and Klyro writes it only for another id. */
  runtime: z.string().min(1).optional(),
  /** The `claude` command as `launch` built it, without `--` and the first prompt, and before the keep-awake wrapper. */
  argv: z.array(z.string()).min(1),
  /** The variables passed to the tmux session. */
  env: z.record(z.string(), z.string()),
  cwd: z.string().min(1),
  /** Whether the settings file turns the Bash sandbox on. */
  sandbox: z.boolean(),
  /** The sha256 of the settings file's bytes as written, lowercase hex. */
  settingsSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type LaunchRecord = z.infer<typeof launchRecordSchema>;
