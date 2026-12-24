import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export interface KlyroPaths {
  /** Holds config.json. */
  readonly configDir: string;
  readonly configFile: string;
  /** Holds everything Klyro writes while it runs: caches, events, logs. */
  readonly stateDir: string;
  readonly logsDir: string;
  readonly cacheDir: string;
}

/**
 * Resolves Klyro's directories with the same XDG layout on macOS and Linux.
 *
 * Order for each directory: the KLYRO_* override, then the XDG variable, then
 * the XDG default under the home directory. The XDG spec says a relative
 * value must be ignored, so only absolute values count.
 */
export function resolvePaths(env: Env = process.env, home: string = homedir()): KlyroPaths {
  const configDir =
    absolute(env.KLYRO_CONFIG_DIR) ??
    joinIf(absolute(env.XDG_CONFIG_HOME), "klyro") ??
    join(home, ".config", "klyro");
  const stateDir =
    absolute(env.KLYRO_STATE_DIR) ??
    joinIf(absolute(env.XDG_STATE_HOME), "klyro") ??
    join(home, ".local", "state", "klyro");
  return {
    configDir,
    configFile: configFileIn(configDir),
    stateDir,
    logsDir: join(stateDir, "logs"),
    cacheDir: join(stateDir, "cache"),
  };
}

function absolute(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" && isAbsolute(value) ? value : undefined;
}

function joinIf(base: string | undefined, child: string): string | undefined {
  return base === undefined ? undefined : join(base, child);
}

/** The owner's local passkey record, `<state>/passkey.json`: the one place its path is spelt. */
export function passkeyFile(stateDir: string): string {
  return join(stateDir, "passkey.json");
}

/**
 * The public copy of the owner's passkey that repo memory checks owner rulings
 * against, `<state>/memory/owner-key.json`: the one place its path is spelt.
 */
export function ownerKeyFile(stateDir: string): string {
  return join(stateDir, "memory", "owner-key.json");
}

/** The two files below as the owner is told of them, from Klyro's state folder: no text sent to a phone holds a full path. */
export const REMOTE_KEYS_NAME = "remote-keys.json";
export const REMOTE_OWNER_KEYS_NAME = "memory/remote-owner-keys.json";

/** The passkeys of the owner's other devices, `<state>/remote-keys.json`. */
export function remoteKeysFile(stateDir: string): string {
  return join(stateDir, REMOTE_KEYS_NAME);
}

/**
 * The public copy of those passkeys that repo memory checks owner rulings
 * against, `<state>/memory/remote-owner-keys.json`.
 */
export function remoteOwnerKeysFile(stateDir: string): string {
  return join(stateDir, REMOTE_OWNER_KEYS_NAME);
}

/**
 * The home folder of Klyro's own Codex sessions, `<state>/codex-home`, with
 * their sign-in (src/runtimes/codex/home.ts): the one place its path is spelt.
 */
export function codexHomeDir(stateDir: string): string {
  return join(stateDir, "codex-home");
}

/** The config file in a config folder; the guard hook, which gets only the folder, finds it the same way. */
export function configFileIn(configDir: string): string {
  return join(configDir, "config.json");
}

/**
 * The runtimes' credential files whose folder a variable names, such as
 * `$CODEX_HOME/auth.json`. Sessions do not get these variables, and a command
 * a session runs could set them, so every check reads the paths from a file in
 * `<state>/sessions/`, which each session's deny rules cover. `klyro install`
 * and each session start add to it what their own environment names, and
 * nothing is taken off: an old folder may still hold a sign-in.
 */
export function credentialFilesFile(stateDir: string): string {
  return join(stateDir, "sessions", "credential-files.json");
}
