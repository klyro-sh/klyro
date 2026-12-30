/**
 * Patterns the server and the Settings page both check, each defined once.
 * This file imports nothing, so the browser bundle can use it.
 */

/** A repository as owner/repo, as GitHub names allow. */
export const REPO_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/** Whether `text` names a repository as `owner/repo`, as GitHub names allow, with a repo part other than `.` and `..`. */
export function isRepoName(text: string): boolean {
  if (!REPO_NAME.test(text)) return false;
  const repo = text.slice(text.indexOf("/") + 1);
  return repo !== "." && repo !== "..";
}
/** A 24-hour time as HH:MM. */
export const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** A Linear team's prefix: the part of an issue's id before the dash. */
export const LINEAR_PREFIX = /^[A-Z][A-Z0-9]*$/;
/** A UUID of a known version and variant, or the empty or the full one, as zod's `z.uuid()` takes them. */
export const UUID = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12})$/;
/** A runtime id, as `runtimes` keys one. */
export const RUNTIME_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Names no part of a config key may be, since every object has them. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** The model an `openai-compatible` local server is asked for. */
export const LOCAL_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
/** The form of a local server's address; `isLocalAddress` also checks its port. */
const LOCAL_ADDRESS = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1$/;
/** Whether `text` is an OpenAI-compatible base URL on this machine's loopback, with its port and /v1. */
export function isLocalAddress(text: string): boolean {
  return LOCAL_ADDRESS.test(text) && URL.canParse(text);
}

/** The model an `opencode` runtime asks its provider for: `/` and `#` mean something in OpenCode's `--model`. */
export const PROVIDER_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A secret's name in the secret store, which becomes part of a placeholder. */
export const SECRET_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** A host a session may reach: an entry of `sessions.network.allow` and of an egress proxy's list, `*.` for subdomains and `:port` for one port. */
export const HOST_ENTRY = /^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/;

/** A full commit id, SHA-1 or SHA-256, in lower case. */
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
