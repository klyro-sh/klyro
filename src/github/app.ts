import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { nodeSafeFileSystem, readVerified, type SafeFileSystem } from "../sessions/safe-read.js";
import { cut, safeText } from "../text.js";
import { createGitHubClient, type GitHubClient, type GitHubClientOptions } from "./client.js";

/**
 * The owner's own Klyro GitHub App (`github.checksApp.id`): its private key,
 * the JWT it signs in with, the one-repo installation token, and the check
 * runs `klyro check report` posts with it. The key, the JWT and the token stay
 * in this process's memory for one report: none is written, printed or put
 * in an error.
 */

/** The key's one fixed home, inside the config folder every session is denied. */
export const APP_KEY_FILE = "github-app.pem";

/** A PEM RSA key of 4096 bits is about 3.3 KiB; anything far bigger is not a key. */
const MAX_KEY_BYTES = 16 * 1024;

/** A check run takes at most 50 annotations per request. */
export const ANNOTATIONS_PER_REQUEST = 50;

const keyError = (path: string, problem: string) => new Error(`the GitHub App key ${path} ${problem}`);

/**
 * Reads the App's private key from `<configDir>/github-app.pem` and parses
 * it. Refuses, with fixed text that names the path and never a line of the
 * file: a missing file or one swapped while it was read, a symlink, anything
 * but a regular file, a file another user owns, one others can read or write,
 * one with more than one hard link, one over 16 KiB, and anything but an RSA
 * private key.
 */
export async function readAppKey(configDir: string, fs: SafeFileSystem = nodeSafeFileSystem): Promise<KeyObject> {
  const path = join(configDir, APP_KEY_FILE);
  const missing = () => keyError(path, "is missing or changed while it was read");
  let real: string;
  try {
    // The folder resolved, never the file: a symlinked key must be seen as one.
    real = join(await fs.realpath(configDir), APP_KEY_FILE);
  } catch {
    throw missing();
  }
  const uid = process.getuid?.();
  const text = await readVerified(
    {
      path,
      real,
      maxBytes: MAX_KEY_BYTES,
      stillAllowed: (again) => again === real,
      checkOpened: (info) => {
        if (uid !== undefined && info.uid !== uid) return keyError(path, "is not owned by you");
        if ((info.mode & 0o077) !== 0) {
          const mode = (info.mode & 0o777).toString(8).padStart(4, "0");
          return keyError(path, `can be read or written by others (mode ${mode}); run chmod 600 ${path}`);
        }
        return undefined;
      },
      refuse: {
        changed: missing,
        symlink: () => keyError(path, "is a symlink"),
        notRegular: () => keyError(path, "is not a regular file"),
        hardLinks: () => keyError(path, "has more than one hard link"),
        tooBig: () => keyError(path, "is over 16 KiB"),
        openFailed: (code) => keyError(path, `could not be opened (${code})`),
      },
    },
    fs,
  );
  let key: KeyObject;
  try {
    key = createPrivateKey(text);
  } catch {
    // A parse error can quote the file: replaced by fixed text, never passed through.
    throw keyError(path, "is not an RSA private key");
  }
  if (key.asymmetricKeyType !== "rsa") throw keyError(path, "is not an RSA private key");
  return key;
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** The JWT an App signs in with: RS256, issued a minute back for clock drift, valid for ten minutes in all. */
export function appJwt(appId: number, key: KeyObject, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(key).toString("base64url")}`;
}

/** An App call GitHub refused, as one line with its status and GitHub's message, cleaned and cut. */
function refused(what: string, error: unknown): Error {
  const status = (error as { status?: unknown } | null)?.status;
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`GitHub refused ${what} (${typeof status === "number" ? status : "no answer"}): ${cut(safeText(message), 300)}`);
}

export interface RepoName {
  readonly owner: string;
  readonly repo: string;
}

/**
 * Signs in as the App's installation on one repo, with a token that can only
 * write that repo's checks. The token lives in the returned client only.
 */
export async function installationClient(input: {
  readonly appId: number;
  readonly key: KeyObject;
  readonly repo: RepoName;
  /** Now, in seconds since the epoch. */
  readonly now: number;
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle"> | undefined;
}): Promise<GitHubClient> {
  const { owner, repo } = input.repo;
  const asApp = createGitHubClient({ token: appJwt(input.appId, input.key, input.now), ...input.github });
  let token: string;
  try {
    const installation = await asApp.request("GET /repos/{owner}/{repo}/installation", { owner, repo });
    const access = await asApp.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: installation.data.id,
      repositories: [repo],
      permissions: { checks: "write" },
    });
    token = access.data.token;
  } catch (error) {
    throw refused("the App sign-in", error);
  }
  return createGitHubClient({ token, ...input.github });
}

/**
 * Revokes the installation token a report signed in with, once its run is
 * posted or refused, so it is dead before its hour is up. Best effort: the
 * report's result is already decided, and a token left alive is still limited
 * to one repo's checks.
 */
export async function revokeInstallationToken(client: GitHubClient): Promise<void> {
  await client.request("DELETE /installation/token").catch(() => undefined);
}

export interface CheckRunAnnotation {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: "failure" | "warning" | "notice";
  readonly title: string;
  readonly message: string;
}

export interface CheckRunOutput {
  readonly title: string;
  readonly summary: string;
  readonly annotations: readonly CheckRunAnnotation[];
}

export interface CheckRun {
  readonly name: string;
  readonly headSha: string;
  readonly conclusion: "success" | "failure";
  /** ISO 8601. */
  readonly completedAt: string;
  readonly detailsUrl: string;
  readonly output: CheckRunOutput;
}

/**
 * Posts one completed check run. With more than 50 annotations it is created
 * in progress with the first 50 and the rest follow in batches; only the last
 * batch completes it, so a failed batch leaves it in progress, never passed.
 * Every report makes a new run: the newest one with the name decides.
 */
export async function postCheckRun(client: GitHubClient, repo: RepoName, run: CheckRun): Promise<number> {
  const { title, summary, annotations } = run.output;
  const batches: CheckRunAnnotation[][] = [];
  for (let i = 0; i < annotations.length; i += ANNOTATIONS_PER_REQUEST) batches.push(annotations.slice(i, i + ANNOTATIONS_PER_REQUEST));
  const [first = [], ...rest] = batches;
  const done = { status: "completed" as const, conclusion: run.conclusion, completed_at: run.completedAt };
  try {
    const created = await client.request("POST /repos/{owner}/{repo}/check-runs", {
      ...repo,
      name: run.name,
      head_sha: run.headSha,
      details_url: run.detailsUrl,
      ...(rest.length === 0 ? done : { status: "in_progress" as const }),
      output: { title, summary, annotations: first },
    });
    const id = Number(created.data.id);
    for (const [i, batch] of rest.entries()) {
      await client.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
        ...repo,
        check_run_id: id,
        ...(i === rest.length - 1 ? done : {}),
        output: { title, summary, annotations: batch },
      });
    }
    return id;
  } catch (error) {
    throw refused("the check run", error);
  }
}
