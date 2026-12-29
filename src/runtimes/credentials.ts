import { CLAUDE_CODE_CREDENTIAL_PATHS, CLAUDE_CODE_ENV_CREDENTIALS } from "./claude-code/credentials.js";
import { CODEX_CREDENTIAL_PATHS, CODEX_ENV_CREDENTIALS } from "./codex/credentials.js";
import { LOCAL_PI_CREDENTIAL_PATHS } from "./local-pi/credentials.js";
import { OPENCODE_CREDENTIAL_PATHS } from "./opencode/credentials.js";
import type { RuntimeKind } from "./types.js";

/**
 * Each runtime kind's own credential files, keyed by kind so a new kind must
 * name its own. It imports only the kinds' leaf files, never the runtime
 * registry or the config: src/sessions/protected-paths.ts, which
 * `klyro check report` loads, appends the union to its credential list.
 */
const CREDENTIALS_BY_KIND: Readonly<Record<RuntimeKind, readonly string[]>> = {
  "claude-code": CLAUDE_CODE_CREDENTIAL_PATHS,
  codex: CODEX_CREDENTIAL_PATHS,
  "local-pi": LOCAL_PI_CREDENTIAL_PATHS,
};

/**
 * Every known runtime's credential files: every session denies them, whichever
 * runtime it runs on. OpenCode is not a runtime kind yet, but an owner may use
 * it already, so its paths follow the kinds' own; klyro-sh/klyro#982 moves
 * them into the record above.
 */
export const RUNTIME_CREDENTIAL_PATHS: readonly string[] = [...new Set([...Object.values(CREDENTIALS_BY_KIND).flat(), ...OPENCODE_CREDENTIAL_PATHS])];

/** A credential file in a folder that a variable names. */
export interface EnvCredential {
  readonly variable: string;
  /** The file, relative to that folder. */
  readonly file: string;
}

/** Each kind's credential files whose folder a variable names, which src/sessions/credential-files.ts turns into paths. */
const ENV_CREDENTIALS_BY_KIND: Readonly<Record<RuntimeKind, readonly EnvCredential[]>> = {
  "claude-code": CLAUDE_CODE_ENV_CREDENTIALS,
  codex: CODEX_ENV_CREDENTIALS,
  "local-pi": [],
};

/** The folder of Claude Code, the one runtime that keeps proxy tokens in files of its own: src/sessions/ takes it from here. */
export { CLAUDE_CODE_SESSION_ENV as SESSION_ENV_FOLDER, claudeCodeSessionEnv as sessionEnvBeside } from "./claude-code/credentials.js";

/** Every known runtime's `EnvCredential`s. */
export const RUNTIME_ENV_CREDENTIALS: readonly EnvCredential[] = Object.values(ENV_CREDENTIALS_BY_KIND).flat();
