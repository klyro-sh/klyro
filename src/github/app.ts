import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import type { KlyroConfig } from "../config.js";
import { nodeSafeFileSystem, readVerified, type SafeFileSystem } from "../sessions/safe-read.js";
import { NotSentError, type OutgoingCheck } from "../secret-store/outgoing.js";
import { cut, safeText } from "../text.js";
import { createGitHubClient, type GitHubClient, type GitHubClientOptions } from "./client.js";

/**
 * The owner's own Klyro GitHub App (`github.checksApp.id`): its private key,
 * the JWT it signs in with, the one-repo installation token, and the check
 * runs `klyro check report` posts with it. The key, the JWT and the token stay
 * in this process's memory for one report: none is written, printed or put
 * in an error. `klyro doctor`'s `checks app` check also reads the key and
 * signs a JWT, for `GET /app` and each installation read. It takes no
 * installation token, and it writes, prints or puts in an error none of the
 * key, the JWT or a token.
 */

/** The key's one fixed home, inside the config folder every session is denied. */
export const APP_KEY_FILE = "github-app.pem";

/** A PEM RSA key of 4096 bits is about 3.3 KiB; anything far bigger is not a key. */
const MAX_KEY_BYTES = 16 * 1024;

/** A check run takes at most 50 annotations per request. */
export const ANNOTATIONS_PER_REQUEST = 50;

/**
 * Why the App key must not be read under this config, or undefined. The key
 * is kept from sessions by their sandbox and deny rules: without them it is not.
 */
export function appKeyProblem(config: KlyroConfig): string | undefined {
  if (!config.sessions.sandbox.enabled) {
    return "sessions.sandbox.enabled is off, so sessions are not denied the App key; turn it on or set github.checksApp.id to null";
  }
  if (config.sessions.sandbox.whenUnavailable === "guard-only") {
    return 'sessions.sandbox.whenUnavailable is "guard-only", so workers may run without the Bash sandbox; set it to "refuse" or set github.checksApp.id to null';
  }
  return undefined;
}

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

/** An App call GitHub refused, with its HTTP status when GitHub answered. */
export interface AppCallError extends Error {
  readonly status: number | undefined;
}

class AppCallRefusal extends Error implements AppCallError {
  constructor(
    message: string,
    readonly status: number | undefined,
  ) {
    super(message);
  }
}

/** True for an error `readApp` or `readInstallation` threw for an App call GitHub refused. */
export function isAppCallError(error: unknown): error is AppCallError {
  return error instanceof AppCallRefusal;
}

/** An App call GitHub refused, as one line with its status and GitHub's message, cleaned and cut. One Klyro did not send stays as it is. */
function refused(what: string, error: unknown): AppCallError | NotSentError {
  if (error instanceof NotSentError) return error;
  const raw = (error as { status?: unknown } | null)?.status;
  const status = typeof raw === "number" ? raw : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return new AppCallRefusal(`GitHub refused ${what} (${status ?? "no answer"}): ${cut(safeText(message), 300)}`, status);
}

export interface RepoName {
  readonly owner: string;
  readonly repo: string;
}

/**
 * The client options an App client takes, and no others: an App's
 * installation has its own rate limit, so its clients never write the
 * owner's GitHub budget record, even if a caller's options carry a `budget`.
 */
function appConnection(
  github: Pick<GitHubClientOptions, "fetch" | "throttle" | "maxRetryAfterSeconds" | "onWarn"> | undefined,
): Pick<GitHubClientOptions, "fetch" | "throttle" | "maxRetryAfterSeconds" | "onWarn"> {
  if (github === undefined) return {};
  const { fetch, throttle, maxRetryAfterSeconds, onWarn } = github;
  return {
    ...(fetch !== undefined ? { fetch } : {}),
    ...(throttle !== undefined ? { throttle } : {}),
    ...(maxRetryAfterSeconds !== undefined ? { maxRetryAfterSeconds } : {}),
    ...(onWarn !== undefined ? { onWarn } : {}),
  };
}

/**
 * Signs in as the App's installation on one repo, with a token that can only
 * write that repo's checks. The token lives in the returned client only.
 * Undefined when GitHub says the App is not installed on the repo (404): the
 * App is optional per repo, and such a repo keeps the owner's statuses. Any
 * other refusal throws.
 */
export async function installationClient(input: {
  readonly appId: number;
  readonly key: KeyObject;
  readonly repo: RepoName;
  /** Now, in seconds since the epoch. */
  readonly now: number;
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle"> | undefined;
  /** For the client this returns; the one that signs in sends no text. */
  readonly outgoing: OutgoingCheck | undefined;
}): Promise<GitHubClient | undefined> {
  const { owner, repo } = input.repo;
  const asApp = createGitHubClient({ token: appJwt(input.appId, input.key, input.now), ...appConnection(input.github), outgoing: undefined });
  let installation: { readonly data: { readonly id: number } };
  try {
    installation = await asApp.request("GET /repos/{owner}/{repo}/installation", { owner, repo });
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return undefined;
    throw refused("the App sign-in", error);
  }
  let token: string;
  try {
    const access = await asApp.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: installation.data.id,
      repositories: [repo],
      permissions: { checks: "write" },
    });
    token = access.data.token;
  } catch (error) {
    throw refused("the App sign-in", error);
  }
  return createGitHubClient({ token, ...appConnection(input.github), outgoing: input.outgoing });
}

/** What `readApp` and `readInstallation` take: the App's id, its key, now in seconds, and client options. */
export interface AppReadInput {
  readonly appId: number;
  readonly key: KeyObject;
  /** Now, in seconds since the epoch. */
  readonly now: number;
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle" | "maxRetryAfterSeconds" | "onWarn"> | undefined;
}

const appClient = (input: AppReadInput): GitHubClient =>
  createGitHubClient({ token: appJwt(input.appId, input.key, input.now), ...appConnection(input.github), outgoing: undefined });

/**
 * Reads the App itself (`GET /app`) as the App: its slug, cleaned and cut,
 * and whether it has Checks: Read and write. Takes no installation token.
 */
export async function readApp(input: AppReadInput): Promise<{ readonly slug: string; readonly checksWrite: boolean }> {
  try {
    const { data } = await appClient(input).request("GET /app");
    const app = (data ?? {}) as { slug?: unknown; permissions?: { checks?: unknown } | null };
    return { slug: cut(safeText(String(app.slug)), 100), checksWrite: app.permissions?.checks === "write" };
  } catch (error) {
    throw refused("the App key", error);
  }
}

/** Where the App stands on one repo, as `readInstallation` reads it. */
export type InstallationState = "installed" | "suspended" | "no-checks-write" | "not-installed";

/**
 * Reads the App's installation on one repo as the App, without taking a
 * token: not installed (404), suspended, installed without Checks: Read and
 * write, or installed with it.
 */
export async function readInstallation(input: AppReadInput & { readonly repo: RepoName }): Promise<InstallationState> {
  const { owner, repo } = input.repo;
  let data: { suspended_at?: unknown; permissions?: { checks?: unknown } | null };
  try {
    data = (await appClient(input).request("GET /repos/{owner}/{repo}/installation", { owner, repo })).data as typeof data;
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return "not-installed";
    throw refused("the installation read", error);
  }
  if (data.suspended_at !== null && data.suspended_at !== undefined) return "suspended";
  return data.permissions?.checks === "write" ? "installed" : "no-checks-write";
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
