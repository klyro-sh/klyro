import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isNotFound, PRIVATE_FILE_MODE, writeFileAtomic } from "../../fsutil.js";
import { codexHomeDir } from "../../paths.js";
import { Refusal } from "../../refusal.js";
import { realName } from "../../sessions/credential-files.js";
import { safeText } from "../../text.js";
import type { SessionPrepareInput } from "../types.js";
import { launchProfileName } from "./argv.js";
import { prepareCodexHome } from "./home.js";
import { LOCAL_MODEL_SESSION_ENV, type LocalModelSettings } from "./local-model.js";
import { CODEX_PROJECT_CONFIG } from "./project-config.js";
import { PROFILE_NAME } from "./sandbox.js";
import { sessionHooksText } from "./session-hooks.js";
import { type SessionPlace, sessionProfile } from "./session-profile.js";
import { codexSessionSettingsSchema, NEEDS_SANDBOX } from "./session-settings.js";
import { codexSessionSignIn } from "./session-sign-in.js";
import { tomlString } from "./toml.js";

/**
 * What a session on Codex reads at its start: its own settings file in the
 * sessions' Codex home, written from Codex's source at tag `rust-v0.180.0`.
 * No real Codex has read it. A session on a local model needs no sign-in, and
 * its command line, not this file, names the server; its commands still reach
 * no local port. But no session role may run on it yet.
 */

/** The variables a session needs. The state folder's real name, which is the same before and after a start makes anything in it. */
export const codexSessionEnv = (stateDir: string, local?: LocalModelSettings): Readonly<Record<string, string>> => ({
  CODEX_HOME: codexHomeDir(realName(stateDir)),
  ...(local !== undefined ? LOCAL_MODEL_SESSION_ENV : {}),
});

/** The runtime's `prepareSession`. Each refusal comes before the session's file is written. With `local` only the sign-in is not asked for. */
export async function prepareCodexSession(command: string, input: SessionPrepareInput, local?: LocalModelSettings): Promise<{ readonly warnings: readonly string[] }> {
  const settings = codexSessionSettingsSchema.safeParse(input.settings);
  if (!settings.success) throw new Refusal("The session's settings file is not one Klyro writes for Codex. Start the session again");
  if (input.role !== "worker" || settings.data.role !== "worker" || settings.data.sandbox === null) throw new Refusal(NEEDS_SANDBOX);
  const id = launchProfileName(input.argv);
  if (id === undefined) throw new Refusal("The session's command line is not one Klyro builds for Codex. Start the session again");
  const { path, node, bin } = input;
  if (!path) throw new Refusal("Klyro's own environment has no PATH, so a session on Codex would find no programs. Set PATH, then start the session again");
  if (!node || !bin) throw new Refusal("Klyro does not know its own Node or `dist/bin.js` here, so a session on Codex would run without its guard. Start the session with the `klyro` command");

  const place = await orCode("find the session's folders", () => sessionPlace(input));
  await refuseProjectConfig(place);
  const home = await orCode("prepare the home folder of its Codex sessions", () => prepareCodexHome(place.realStateDir));
  if (local === undefined) await requireSignIn(place.realStateDir, command);

  const profile = await orCode("write the session's Codex permission profile", async () => sessionProfile(settings.data, place, { name: id }));
  // `home` is below the state folder's real path, and Codex's trust in a hook names the file by it.
  const file = join(home, fileName(id));
  const text = `${sessionFileText(profile.text, path)}\n${sessionHooksText({ file, node, bin })}`;
  await orCode("write the session's Codex settings file", () => writeFileAtomic(file, text, PRIVATE_FILE_MODE));

  return {
    warnings: [
      ...profile.leftOut.map((folder) => `sessions.sandbox.writable: ${folder} is a link or below one, so a session on Codex cannot write there`),
      ...(await removeOldFiles(home, join(place.realStateDir, "sessions"), id)),
    ].map(safeText),
  };
}

const codeOf = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
};

/** Runs one step. An error of the file system becomes a text for the owner, with its code; another one has such a text already. */
async function orCode<T>(what: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const code = codeOf(error);
    throw code === undefined ? error : new Refusal(`Klyro could not ${what} (${code}), so it did not start the session`);
  }
}

/** Git writes one short line there. */
const MAX_GIT_FILE = 4096;

/** The one line of a file git writes, letter by letter; undefined when it is not such a file. Never follows a link. */
async function gitLine(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isNotFound(error) || codeOf(error) === "ELOOP") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_GIT_FILE) return undefined;
    return /^([^\n]+)\n?$/.exec(await handle.readFile("utf8"))?.[1];
  } finally {
    await handle.close();
  }
}

/**
 * The place `sessionProfile` needs. The clone comes from the worktree's own
 * path, so a `.git` file that names another clone, whose git folder the
 * profile would open, is refused. So is one that names another worktree's
 * folder: git's record there must point back at this worktree. The text never
 * repeats what the file holds.
 */
async function sessionPlace({ stateDir, cwd, home }: SessionPrepareInput): Promise<SessionPlace> {
  const [realStateDir, worktree, realHome] = await Promise.all([realpath(stateDir), realpath(cwd), realpath(home)]);
  const [owner = "", repo = ""] = relative(join(realStateDir, "worktrees"), worktree).split(sep);
  const clone = join(realStateDir, "repos", owner, repo);
  const file = join(worktree, ".git");
  const gitDir = /^gitdir: (.+)$/.exec((await gitLine(file)) ?? "")?.[1];
  const real = gitDir === undefined ? undefined : await realpath(gitDir).catch(() => undefined);
  const inClone = gitDir !== undefined && gitDir === real && dirname(gitDir) === join(clone, ".git", "worktrees");
  // Git writes the path it was given, which may be the one behind a link.
  const back = inClone ? await gitLine(join(gitDir, "gitdir")) : undefined;
  if (!inClone || (back !== file && back !== join(cwd, ".git"))) {
    throw new Refusal(`${safeText(file)} is not the file git makes for a worktree of Klyro's clone, so Klyro does not start Codex there. Look at what changed it before you start the session again`);
  }
  return { home: realHome, stateDir, realStateDir, worktree, clone, gitDir };
}

/** Refuses a repository with a Codex configuration of its own. Codex takes a worktree's hooks from the clone's checkout, so both are looked at. */
async function refuseProjectConfig({ worktree, clone }: SessionPlace): Promise<void> {
  const found: string[] = [];
  for (const path of [worktree, clone].flatMap((folder) => CODEX_PROJECT_CONFIG.map((name) => join(folder, name)))) {
    try {
      await lstat(path);
      found.push(path);
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw new Refusal(`Klyro could not tell whether ${safeText(path)} is there (${code ?? "error"}), and Codex would load it, so it did not start the session`);
    }
  }
  if (found.length === 0) return;
  throw new Refusal(`A repository with a Codex configuration of its own cannot run on Codex yet: Codex would merge it into Klyro's settings and run its hooks and servers outside the sandbox. Found: ${found.map(safeText).join(", ")}`);
}

/** The same check as `klyro doctor` makes, after `prepareCodexHome` made the folder. */
async function requireSignIn(stateDir: string, command: string): Promise<void> {
  const signIn = await codexSessionSignIn(command, stateDir);
  if (signIn.signedIn === null) throw new Refusal(`Klyro could not tell whether its Codex sessions are signed in (${signIn.code}), so it did not start the session`);
  if (!signIn.signedIn) throw new Refusal(`Klyro's Codex sessions are not signed in. Run \`${signIn.command}\`, then start the session again`);
}

/** The folder of the `klyro` command, shipped beside dist/. */
const SHIM_DIR = fileURLToPath(new URL("../../../plugin/bin", import.meta.url));

/** Keys at the root of the file. Dotted, since a key after a table's header belongs to that table. */
const ROOT_KEYS = `project_doc_fallback_filenames = ["CLAUDE.md"]
tui.resume_cwd = "current"
tui.notifications = false
tui.animations = false
tui.show_tooltips = false
tui.auto_recap = false
tui.recap_2026_seen = true
notice.hide_rate_limit_model_nudge = true
notice.hide_gov_cloud_guidance = true
`;

/** The file but for the hooks and the server. `profile` starts with a key at the root too, so it comes before every other table. */
const sessionFileText = (profile: string, path: string) => `${ROOT_KEYS}
${profile}
[shell_environment_policy]
inherit = "all"
ignore_default_excludes = false

[shell_environment_policy.set]
PATH = ${tomlString(`${SHIM_DIR}:${path}`)}
`;

const SUFFIX = ".config.toml";
/** What Codex reads with `--profile <id>`. */
const fileName = (id: string) => `${id}${SUFFIX}`;
/** The id of a file `fileName` named, or undefined for any other file. */
function idOf(file: string): string | undefined {
  const id = file.endsWith(SUFFIX) ? file.slice(0, -SUFFIX.length) : "";
  return PROFILE_NAME.test(id) ? id : undefined;
}

/** All this needs of a launch record. The rest may be another runtime's, or a later Klyro's. */
const launchedArgs = z.looseObject({ argv: z.array(z.string()) });

/** Every argument of every launch record, and the records that cannot be read. */
async function launched(sessions: string): Promise<{ readonly args: ReadonlySet<string>; readonly unread: readonly string[] }> {
  const args = new Set<string>();
  const unread: string[] = [];
  let names: string[] = [];
  try {
    names = await readdir(sessions);
  } catch (error) {
    if (!isNotFound(error)) unread.push(sessions);
  }
  for (const name of names) {
    const record = join(sessions, name, "launch.json");
    try {
      for (const arg of launchedArgs.parse(JSON.parse(await readFile(record, "utf8"))).argv) args.add(arg);
    } catch (error) {
      // A folder without a record, or a file beside the folders.
      if (!["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) unread.push(record);
    }
  }
  return { args, unread };
}

/**
 * Removes the settings files of sessions that are gone, and gives a warning
 * for what it could not do. A record that cannot be read may name any of them,
 * so then all stay. The sessions lock every start holds keeps another start's
 * file, which no record names yet, from being here.
 */
async function removeOldFiles(home: string, sessions: string, own: string): Promise<string[]> {
  const { args, unread } = await launched(sessions);
  if (unread.length > 0) return [`Klyro cannot read ${unread.join(", ")}, so it left the settings files of earlier Codex sessions in ${home}`];
  const warnings: string[] = [];
  let files: string[] = [];
  try {
    files = await readdir(home);
  } catch (error) {
    warnings.push(`Klyro could not look for the settings files of earlier Codex sessions in ${home} (${codeOf(error) ?? "error"})`);
  }
  for (const file of files) {
    const id = idOf(file);
    if (id === undefined || id === own || args.has(id)) continue;
    try {
      await rm(join(home, file), { force: true });
    } catch (error) {
      warnings.push(`Klyro could not remove ${join(home, file)}, the settings file of an earlier Codex session (${codeOf(error) ?? "error"})`);
    }
  }
  return warnings;
}
