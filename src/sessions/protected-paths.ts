import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { codexHomeDir, remoteKeysFile } from "../paths.js";
import { Refusal } from "../refusal.js";
import { CLAUDE_CODE_SESSION_ENV, RUNTIME_CREDENTIAL_PATHS } from "../runtimes/credentials.js";
import { safeText } from "../text.js";
import { codeOf, nodeSafeFileSystem, readVerified, type SafeFileHandle, type SafeFileSystem } from "./safe-read.js";

/**
 * The one list of paths no session may read: the credentials under the home
 * folder, the files with the sessions' proxy tokens and Klyro's own secrets.
 * `buildSecurityPolicy` turns it into the sessions' read deny rules, and
 * `klyro check report`, which runs outside a worker's sandbox as the owner,
 * refuses a `--file` under it, so a worker cannot make Klyro read for it what
 * its own sandbox keeps from it. Edit-only protections (files a worker may read
 * but not change) are not in it.
 */

/**
 * Credential locations under the home directory, kept from every session's
 * file tools and from sandboxed commands. Each is `~/` and a path with no
 * `*` and no trailing `/`. Every known runtime's own credential files come
 * last (src/runtimes/credentials.ts).
 */
export const CREDENTIAL_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.azure",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.config/git/credentials",
  "~/.pypirc",
  "~/.vault-token",
  "~/.terraform.d/credentials.tfrc.json",
  "~/Library/Keychains",
  ...RUNTIME_CREDENTIAL_PATHS,
];

/** One of Klyro's read-protected secrets: an absolute path, and whether everything under it is protected too. */
export interface KlyroSecret {
  readonly path: string;
  readonly folder: boolean;
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/** An absolute path without a trailing slash; the root stays `/`. */
function trimEnd(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/**
 * Klyro's secrets in the state and config folders, each folder by the name it
 * was given and, behind a symlink, by its real one (`realPaths`): the sandbox
 * matches real paths. The order is the order of the deny rules.
 */
export function klyroSecretPaths(stateDir: string, configDir: string, realPaths?: Readonly<Record<string, string>>): KlyroSecret[] {
  const both = (dir: string) => unique([dir, realPaths?.[dir] ?? dir].map(trimEnd));
  const states = both(stateDir);
  const file = (path: string): KlyroSecret => ({ path, folder: false });
  const folder = (path: string): KlyroSecret => ({ path, folder: true });
  return [
    ...states.flatMap((d) => [
      folder(join(d, "decisions")),
      // Sign-in devices, sessions and codes: what the web app's sign-in will trust.
      folder(join(d, "identity")),
      // Tracks nobody approved yet: a session reaches a draft only through Klyro's commands.
      folder(join(d, "drafts")),
      file(join(d, "passkey.json")),
      file(remoteKeysFile(d)),
      file(join(d, "remote-enroll.json")),
      file(join(d, "remote-serve.json")),
      file(join(d, "clerk.json")),
      // Which session has which secrets, and a worker must not clear what it did.
      file(join(d, "misuse.json")),
      // Which ticket used which secret, and a worker must not clear its own uses.
      file(join(d, "secrets-audit.jsonl")),
      // The sign-in of Klyro's own Codex sessions. The rest of that folder stays readable: a session's commands need parts of it.
      file(join(codexHomeDir(d), "auth.json")),
    ]),
    // How each session started (launch.json), the registry and the restore list: a session that edits them could widen its next start.
    ...states.flatMap((d) => [folder(join(d, "sessions")), file(join(d, "sessions.json")), file(join(d, "restore.json"))]),
    ...both(configDir).map(folder),
  ];
}

export interface ProtectedPathsInput {
  readonly stateDir: string;
  readonly configDir: string;
  /** The home folder the deny rules' `~/` means. */
  readonly home: string;
  /** The credential files a variable named (src/sessions/credential-files.ts), each by its given and its real path. */
  readonly credentialFiles?: readonly string[];
  /** The folders with proxy tokens beside `~/.claude/session-env` (`sessionEnvFolders` there). */
  readonly sessionEnvFolders?: readonly string[];
  /** `stateDir` and `configDir` mapped to their real paths, where a symlink makes them differ. */
  readonly realPaths?: Readonly<Record<string, string>>;
  /** Resolves a path's symlinks; `node:fs/promises` by default. A path that does not resolve is left out. */
  readonly realpath?: (path: string) => Promise<string>;
}

/**
 * Every path the sessions' `Read(...)` deny rules protect, as absolute paths,
 * each a file or a folder: the credential paths under the given home and
 * under its real path, each credential path's own real path where it
 * resolves elsewhere (`~/.ssh` as a symlink into a dotfiles folder), the
 * folders with the sessions' proxy tokens in the same forms, and Klyro's
 * secrets in both forms.
 */
export async function protectedReadPaths(input: ProtectedPathsInput): Promise<string[]> {
  const resolveReal = input.realpath ?? ((path: string) => realpath(path));
  const real = async (path: string): Promise<string | undefined> => {
    try {
      return await resolveReal(path);
    } catch {
      return undefined;
    }
  };
  const home = trimEnd(input.home);
  const homes = unique([home, trimEnd((await real(home)) ?? home)]);
  const credentials: string[] = [];
  for (const h of homes) {
    for (const p of [...CREDENTIAL_PATHS, CLAUDE_CODE_SESSION_ENV]) {
      const path = join(h, p.slice(2));
      credentials.push(path);
      const resolved = await real(path);
      if (resolved !== undefined) credentials.push(trimEnd(resolved));
    }
  }
  return unique([...credentials, ...(input.credentialFiles ?? []), ...(input.sessionEnvFolders ?? []), ...klyroSecretPaths(input.stateDir, input.configDir, input.realPaths).map((s) => s.path)]);
}

/**
 * Whether a real path is one of `list` or inside one. Both sides are real
 * paths. On macOS the comparison ignores letter case, as the default APFS
 * volume does, and a `/System/Volumes/Data` prefix, the data volume's
 * firmlink to the same files.
 */
export function isProtectedPath(realPath: string, list: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  // The data volume's firmlink names the same files under /System/Volumes/Data, and realpath keeps that name.
  const fold = (path: string) => (platform === "darwin" ? path.toLowerCase().replace(/^\/system\/volumes\/data(?=\/)/, "") : path);
  const path = fold(trimEnd(realPath));
  return list.some((entry) => {
    const e = fold(trimEnd(entry));
    return path === e || path.startsWith(e === "/" ? "/" : `${e}/`);
  });
}

/** The most bytes `klyro check report` reads from a file. */
export const MAX_CHECK_FILE_BYTES = 1024 * 1024;

/** The file calls `readCheckFile` makes; the shared safe read's. */
export type CheckFileHandle = SafeFileHandle;
export type CheckFileSystem = SafeFileSystem;
export const nodeCheckFileSystem: CheckFileSystem = nodeSafeFileSystem;

/**
 * The read-protected list for a command that runs outside the sandbox:
 * Klyro's state and config folders by both names, the home folder the
 * deny rules' `~/` means (`os.homedir()` unless given), and the recorded
 * credential files with the `session-env` folders beside them, never one the
 * caller's environment names.
 */
export async function protectedReadPathsFor(input: { readonly stateDir: string; readonly configDir: string; readonly home?: string }): Promise<string[]> {
  // Loaded here, not above: the guard loads this file on every tool call.
  const { credentialFiles, sessionEnvFolders } = await import("./credential-files.js");
  const realOf = async (path: string) => realpath(path).catch(() => path);
  const { stateDir, configDir, home = homedir() } = input;
  return protectedReadPaths({
    stateDir,
    configDir,
    home,
    credentialFiles: credentialFiles(stateDir),
    sessionEnvFolders: sessionEnvFolders(stateDir, home),
    realPaths: { [stateDir]: await realOf(stateDir), [configDir]: await realOf(configDir) },
  });
}

/** How a command words and bounds its read of a file it was given (`readNamedFile`). */
export interface NamedFileRule {
  /** The command, as its refusals name it, such as `klyro check`. */
  readonly command: string;
  /** Whose files it reads, such as `the worker's own files`. */
  readonly owns: string;
  readonly maxBytes: number;
  /** `maxBytes` in words, such as `1 MiB`. */
  readonly limit: string;
  /** What it expects, such as `small result files`. */
  readonly expects: string;
  /** Refuses a real path, before any byte is read; none refuses only protected paths. */
  readonly refuse?: (real: string) => Refusal | undefined;
}

/**
 * Reads a file `klyro check report` was given (readNamedFile), at most
 * MAX_CHECK_FILE_BYTES.
 */
export async function readCheckFile(path: string, list: readonly string[], fs: CheckFileSystem = nodeCheckFileSystem, platform: NodeJS.Platform = process.platform): Promise<string> {
  return readNamedFile(path, list, { command: "klyro check", owns: "the worker's own files", maxBytes: MAX_CHECK_FILE_BYTES, limit: "1 MiB", expects: "small result files" }, fs, platform);
}

/**
 * Reads a file a command was given, from outside the worker's
 * sandbox, once. A path whose real path is protected is refused before any
 * byte is read, also when its real path cannot be resolved. The rest is the
 * shared safe read (safe-read.ts): a regular file before and after the open,
 * the same file that was checked, one link, at most `rule.maxBytes`, and
 * the same real path after the open. Every refusal quotes the path as given,
 * never the file's content.
 */
export async function readNamedFile(path: string, list: readonly string[], rule: NamedFileRule, fs: CheckFileSystem = nodeCheckFileSystem, platform: NodeJS.Platform = process.platform): Promise<string> {
  const named = safeText(path);
  const guarded = () => new Refusal(`${named} is a protected Klyro or credential path; ${rule.command} reads only ${rule.owns}`);
  let real: string;
  try {
    real = await fs.realpath(path);
  } catch (error) {
    if (isProtectedPath(resolve(path), list, platform)) throw guarded();
    const code = codeOf(error);
    if (code === "ENOENT") throw new Refusal(`${named} does not exist`);
    throw new Refusal(`${named} could not be opened (${code})`);
  }
  if (isProtectedPath(real, list, platform)) throw guarded();
  const refused = rule.refuse?.(real);
  if (refused !== undefined) throw refused;
  return readVerified(
    {
      path,
      real,
      maxBytes: rule.maxBytes,
      stillAllowed: (again) => again === real,
      refuse: {
        changed: () => new Refusal(`${named} changed while Klyro read it`),
        notRegular: () => new Refusal(`${named} is not a regular file`),
        hardLinks: () => new Refusal(`${named} has other hard links; ${rule.command} reads only a file with one name`),
        tooBig: () => new Refusal(`${named} is over ${rule.limit}; ${rule.command} reads only ${rule.expects}`),
        openFailed: (code) => new Refusal(`${named} could not be opened (${code})`),
      },
    },
    fs,
  );
}
