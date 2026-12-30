import { constants } from "node:fs";
import { appendFile, open, readFile } from "node:fs/promises";
import { bundleFile } from "../../egress/authority-files.js";
import { EGRESS_USER } from "../../egress/proxy.js";
import { type EgressFileSecrets, readEgressFile } from "../../egress/session-file.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import type { Env } from "../../paths.js";
import { singleQuoted } from "../../text.js";

/**
 * Shell lines every Bash command of a session runs first, after Claude Code
 * loaded the owner's shell snapshot.
 *
 * - No aliases: the snapshot carries the owner's own, so `ls` may be another
 *   program, and a short alias hides what a command does from the guard, which
 *   reads the command as written. zsh keeps its suffix aliases (`alias -s`)
 *   apart, so they go in a line of their own, which fails harmlessly in bash.
 * - stdin is /dev/null: a command in the background gets an open socket, so
 *   one that reads stdin (`eza` with no path, a bare `cat`) never ends, and
 *   the session waits for it without a sign. A pipe, a redirect or a heredoc
 *   in the command still gives that command its input.
 */
export const SHELL_PREAMBLE = "unalias -a 2>/dev/null || true\nunalias -as 2>/dev/null || true\nexec </dev/null\n";

/** The names a program may read the proxy's address from. */
const PROXY_VARIABLES = [
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "GRPC_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
  "DOCKER_HTTP_PROXY",
  "DOCKER_HTTPS_PROXY",
];

/**
 * The names a program may read the file of the authorities it trusts from.
 * Node adds that file to its own list, but reads none of the system's by
 * itself, and the variable may have named a company's authority, so it gets
 * the whole bundle like the others. No secret may have one of these names
 * (`src/environments/model.ts`): its placeholder would take the place of the path.
 */
export const CERTIFICATE_VARIABLES: readonly string[] = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "AWS_CA_BUNDLE",
  "CARGO_HTTP_CAINFO",
  "DENO_CERT",
];

/** The characters of `createEgressFile`'s tokens. None means anything to a shell or in a URL. */
const PLAIN_TOKEN = /^[A-Za-z0-9_-]+$/;

/** Commands that do nothing, around the lines below, so that a later version of Klyro finds them whatever is between. A comment would be a command in an interactive zsh. */
const EGRESS_BEGIN = ": klyro-egress-begin\n";
const EGRESS_END = ": klyro-egress-end\n";

/**
 * Shell lines that add the session's token to the proxy address Claude Code
 * gives a sandboxed command (settings.ts, `httpProxyPort`).
 *
 * - They change nothing outside the sandbox, where a `klyro` command must not
 *   send the owner's sign-in through a worker's proxy, or when the address is
 *   not `http://localhost:` and digits: Claude Code's own proxy has
 *   credentials in it.
 * - The port is the address's own, never the egress file's: on Linux it is
 *   that of the bridge inside the sandbox.
 * - git asks a credential helper before it sends a proxy's credentials,
 *   unless `GIT_HTTP_PROXY_AUTHMETHOD` names the method.
 * - With `bundle`, the path of the session's certificate file, its tools also
 *   trust the authority the proxy ends their TLS with.
 */
function egressLines(token: string, bundle: string | undefined): string {
  const [first, ...others] = PROXY_VARIABLES;
  const trust = bundle === undefined ? "" : `      export ${CERTIFICATE_VARIABLES.map((name) => `${name}=${singleQuoted(bundle)}`).join(" ")}\n`;
  return `${EGRESS_BEGIN}if [ "\${SANDBOX_RUNTIME-}" = 1 ]; then
  case "\${HTTP_PROXY-}" in
    http://localhost: | http://localhost:*[!0123456789]*) ;;
    http://localhost:*)
      export ${first}="http://${EGRESS_USER}:${token}@localhost:\${HTTP_PROXY#http://localhost:}"
      export ${others.map((name) => `${name}="$HTTP_PROXY"`).join(" ")}
      export CLOUDSDK_PROXY_USERNAME=${EGRESS_USER} CLOUDSDK_PROXY_PASSWORD=${token} GIT_HTTP_PROXY_AUTHMETHOD=basic
${trust}      ;;
  esac
fi
${EGRESS_END}`;
}

/** The certificate file for the tools of a session whose egress file names an environment. None when a line break in its path could end the lines early. */
function trustedBundle(stateDir: string, session: string, secrets: EgressFileSecrets | undefined): string | undefined {
  if (secrets === undefined) return undefined;
  const file = bundleFile(stateDir, session);
  return /[\r\n]/.test(file) ? undefined : file;
}

/** `text` without the lines of any token. Left in, an older token's lines would run first, and later ones would then find credentials in the address and change nothing. */
function withoutEgressLines(text: string): string {
  return text.replace(new RegExp(`^${EGRESS_BEGIN}[^]*?^${EGRESS_END}`, "gm"), "");
}

async function addPreamble(file: string): Promise<void> {
  const now = await readFile(file, "utf8").catch(() => "");
  if (now.includes(SHELL_PREAMBLE)) return;
  await appendFile(file, `${now === "" || now.endsWith("\n") ? "" : "\n"}${SHELL_PREAMBLE}`);
}

/**
 * Adds `lines`, in place of those of an earlier start, only to a regular file with one link
 * that belongs to the user, and only once nobody else can read it. Checks and
 * writes go through one handle, so the file cannot be swapped in between.
 */
async function addPrivately(file: string, lines: string): Promise<void> {
  const { O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  const handle = await open(file, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, PRIVATE_FILE_MODE);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) return;
    await handle.chmod(PRIVATE_FILE_MODE);
    const now = await handle.readFile("utf8");
    if (now.includes(lines)) return;
    const others = withoutEgressLines(now);
    if (others !== now) await handle.truncate(0);
    await handle.appendFile(`${others === now ? "" : others}${others === "" || others.endsWith("\n") ? "" : "\n"}${lines}`);
  } finally {
    await handle.close();
  }
}

/**
 * Adds SHELL_PREAMBLE to the file Claude Code gives a SessionStart hook in
 * `CLAUDE_ENV_FILE` and runs before each Bash command, and after it, for a
 * session with an egress file, the lines that add its token to the proxy's
 * address and, when the file names an environment, make its tools trust the
 * session's certificate authority (SPEC.md "The egress proxy"). Appends, since other hooks may write
 * there too, and each only once. Never fails: a session without them still
 * works, though without the token's lines its commands have no network.
 *
 * Claude Code 2.1.358 reads the file itself, outside the sandbox, and puts its
 * text into the command line of each Bash command.
 * https://code.claude.com/docs/en/hooks#persist-environment-variables
 */
export async function prepareShell(env: Env, stateDir: string): Promise<void> {
  const file = env.CLAUDE_ENV_FILE;
  if (file === undefined || file === "") return;
  try {
    await addPreamble(file);
  } catch {
    // The session then runs with the owner's aliases, as it would without Klyro.
  }
  try {
    const session = env.KLYRO_SESSION ?? "";
    const read = await readEgressFile(stateDir, session);
    if (read.kind === "ok" && PLAIN_TOKEN.test(read.token)) await addPrivately(file, egressLines(read.token, trustedBundle(stateDir, session, read.secrets)));
  } catch {
    // Dropped, since its text could name the file's content. The proxy then answers the session's commands with 407.
  }
}
