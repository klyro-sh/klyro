import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { KlyroConfig } from "../config.js";
import { isNotFound } from "../fsutil.js";
import { parseRepoName } from "../github/refs.js";
import type { KlyroPaths } from "../paths.js";
import { LINEAR_PREFIX, UUID } from "../patterns.js";
import type { OutgoingCheck } from "../secret-store/outgoing.js";
import { WORKSPACE } from "./refs.js";

/** How the owner sets the API key, for messages: the command, and the page's row. */
export const HOW_TO_SET = "with `klyro linear key set` or under Settings > General > Providers";

/** What providers.linear holds, for messages. */
export const MAPPING_FIELDS = "providers.linear with workspace, prefix, team (its UUID) and repo (owner/repo)";

function isLowercaseRepo(value: string): boolean {
  try {
    return value === parseRepoName(value);
  } catch {
    return false;
  }
}

export const mappingSchema = z.strictObject({
  workspace: z.string().regex(WORKSPACE, "must be the workspace's URL name, in lowercase and not only digits"),
  prefix: z.string().regex(LINEAR_PREFIX),
  team: z.string().regex(UUID, "Invalid UUID"),
  repo: z.string().toLowerCase().refine(isLowercaseRepo, "Use a lowercase GitHub owner/repo"),
});

/** The Linear team, its workspace and the GitHub repo its tickets are worked on in. */
export type Mapping = z.infer<typeof mappingSchema>;

/** What the registries need for Linear tickets. `mapping` and `key` are asked for at the first Linear ticket, so a bad one stops no GitHub ticket. */
export interface LinearSetup {
  /** The mapping of config.json; throws what is wrong with the settings when there is none. */
  mapping(): Mapping;
  /** The API key; throws when there is no usable linear.key. */
  key(): string;
  readonly cacheDir: string;
  /** Looks for stored secrets in every operation that writes. Undefined only where none is sent. */
  readonly outgoing: OutgoingCheck | undefined;
}

const notSetUp = (): never => {
  throw new Error("This part of Klyro was started for GitHub tickets only. That is a fault in Klyro, not in your settings");
};
/** For a registry made without a LinearSetup: the first Linear ticket says so. */
export const NO_SETUP: LinearSetup = { mapping: notSetUp, key: notSetUp, cacheDir: "", outgoing: undefined };

/** The repo Linear tickets are worked on in, when Linear is the tracker. */
export function mappedRepo({ tracker, linear }: KlyroConfig["providers"]): string | undefined {
  return tracker === "linear" ? linear?.repo : undefined;
}

/** `providers` is what loadConfig read, or the error it gave. */
export function linearSetup(paths: Pick<KlyroPaths, "configDir" | "configFile" | "cacheDir">, providers: KlyroConfig["providers"] | Error, outgoing: OutgoingCheck | undefined): LinearSetup {
  return {
    mapping: () => {
      if (providers instanceof Error) throw providers;
      if (providers.tracker !== "linear" || providers.linear === null) {
        throw new Error(`${paths.configFile}: Linear tickets need providers.tracker "linear" and ${MAPPING_FIELDS}`);
      }
      return providers.linear;
    },
    key: () => {
      const key = linearKey(paths.configDir);
      if (!key) throw new Error(`No Linear API key in ${linearKeyFile(paths.configDir)}. Set it ${HOW_TO_SET}`);
      return key;
    },
    cacheDir: paths.cacheDir,
    outgoing,
  };
}

/** The settings a Linear tracker is made from, the key among them, as one string to compare. It stays in memory: never log or store it. */
export function linearSettings(configDir: string, providers: KlyroConfig["providers"] | Error): string {
  if (providers instanceof Error) return `error: ${providers.message}`;
  if (providers.tracker !== "linear") return "";
  let key: string | undefined;
  try {
    key = linearKey(configDir);
  } catch (error) {
    key = `error: ${(error as Error).message}`;
  }
  return JSON.stringify([providers.linear, key]);
}

/** Where the API key is: the one place that spells the file's name. */
export function linearKeyFile(configDir: string): string {
  return join(configDir, "linear.key");
}

/** The API key, or undefined without a key file. A bad character in it would make fetch quote the whole key in its error. */
export function linearKey(dir: string): string | undefined {
  const file = linearKeyFile(dir);
  const access = `${file} must be a regular file only you can read. Set the key again ${HOW_TO_SET}`;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error(access);
      const line = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
      if (!/^[\x20-\x7e]*$/.test(line)) {
        throw new Error(`${file} must hold only the Linear API key, on one line of plain characters. Set the key again ${HOW_TO_SET}`);
      }
      return line.trim();
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // A symlink, or a file of someone else's.
    if (["ELOOP", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new Error(access);
    if (!isNotFound(error)) throw error;
  }
  return undefined;
}
