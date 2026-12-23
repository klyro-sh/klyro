import { CLAUDE_CODE_CREDENTIAL_PATHS } from "./claude-code/credentials.js";
import { LOCAL_PI_CREDENTIAL_PATHS } from "./local-pi/credentials.js";
import type { RuntimeKind } from "./types.js";

/**
 * Each runtime kind's own credential files, keyed by kind so a new kind must
 * name its own. It imports only the kinds' leaf files, never the runtime
 * registry or the config: src/sessions/protected-paths.ts, which
 * `klyro check report` loads, appends the union to its credential list.
 */
const CREDENTIALS_BY_KIND: Readonly<Record<RuntimeKind, readonly string[]>> = {
  "claude-code": CLAUDE_CODE_CREDENTIAL_PATHS,
  "local-pi": LOCAL_PI_CREDENTIAL_PATHS,
};

/** Every known runtime's credential files: every session denies them, whichever runtime it runs on. */
export const RUNTIME_CREDENTIAL_PATHS: readonly string[] = [...new Set(Object.values(CREDENTIALS_BY_KIND).flat())];
