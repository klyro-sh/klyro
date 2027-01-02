import { z } from "zod";
import { Refusal } from "../../refusal.js";
import type { LaunchInput, ParsedLaunch } from "../types.js";
import { LOCAL_MODEL_KEYS, LOCAL_MODEL_OFF_FEATURES, LOCAL_MODEL_SETTINGS, localModelSettings, type LocalModelSettings } from "./local-model.js";
import { PROFILE_NAME, profileName } from "./sandbox.js";
import { tomlString } from "./toml.js";

/**
 * The command lines of a session on Codex, written from Codex's source at tag
 * `rust-v0.180.0`. No real Codex has run them.
 *
 * What holds the session is on the command line, not only in its settings file
 * (src/runtimes/codex/session-file.ts): a project's own Codex config outranks
 * that file, and a resumed session takes its approval policy and permission
 * profile from its saved state unless the command line gives them.
 *
 * On a runtime with `localModel` the line also names the model server, which
 * decides where a worker's code goes. What an administrator set for Codex on
 * this machine outranks the line (`/etc/codex/managed_config.toml`, a device
 * profile, managed requirements), and Klyro does not see it.
 */

/** The features that give a session a tool, a memory or a plugin Klyro does not hold. */
const OFF_FEATURES = [
  "unified_exec_tty", "view_image", "image_generation", "apps", "plugins", "browser_use", "computer_use", "in_app_browser", "memories", "multi_agent_v2",
  "guardian_approval", "goals", "sleep_tool",
] as const;

const MODEL = "--model";
const EFFORT = "model_reasoning_effort";
const INSTRUCTIONS = "developer_instructions";
/** A free variable name, since Codex refuses a key it does not know. It is how `codexParseLaunchArgs` gets the name and the settings file back. */
const MARKER = "shell_environment_policy.set.KLYRO_LAUNCH";

const markerSchema = z.strictObject({ session: z.string(), settings: z.string() });

/** One `-c` value. Codex takes one it cannot parse as plain text, without an error, so a string always goes through `tomlString`. */
const setting = (key: string, value: string | boolean) => ["-c", `${key}=${typeof value === "string" ? tomlString(value) : String(value)}`];

/** The options every session gets, whatever it is started with. */
const fixedArgs = (command: string, id: string) => [
  command,
  "--no-daemon",
  "--no-alt-screen",
  "--ask-for-approval", "never",
  "--profile", id,
  ...setting("default_permissions", id),
  ...setting("features.network_proxy", true),
  ...setting("web_search", "disabled"),
  ...setting("agents.enabled", false),
  ...setting("approvals_reviewer", "user"),
  ...setting("check_for_update_on_startup", false),
  ...setting("allow_login_shell", false),
  ...OFF_FEATURES.flatMap((feature) => setting(`features.${feature}`, false)),
  ...setting("tools.experimental_request_user_input.enabled", false),
];

/**
 * What sends a session to a model server on this machine, right after
 * `fixedArgs`. With the `ephemeral` store Codex keeps a sign-in in memory only
 * and does not read the `auth.json` another runtime left in the shared home.
 */
const localModelArgs = (local: LocalModelSettings) => [
  MODEL, local.model,
  ...localModelSettings(local).flatMap((entry) => ["-c", entry]),
  ...LOCAL_MODEL_OFF_FEATURES.flatMap((feature) => setting(`features.${feature}`, false)),
  ...setting("cli_auth_credentials_store", "ephemeral"),
];

/** A runtime's `launchOptions()`: what its command line says of its local model, as text, and nothing without one. */
export const codexLaunchOptions = (local: LocalModelSettings | undefined): Readonly<Record<string, string>> =>
  local === undefined ? {} : { baseUrl: local.baseUrl, model: local.model, contextTokens: String(local.contextTokens) };

/** Where `fixedArgs` puts the profile's name. */
const ID_AT = fixedArgs("", "").indexOf("--profile") + 1;

/** What a command line has beside its input. `id` names the session's settings file and its permission profile, a new one when left out. */
interface LaunchExtras {
  readonly id?: string;
  readonly local?: LocalModelSettings | undefined;
}

/**
 * A session's command and options, without the prompt. `input.pluginDir` is always null here: the
 * runtime's delivery loads no plugin. With `local` the session runs that model,
 * and an input that names one throws. So does a confined one: Klyro cannot
 * hold a track author on Codex.
 */
export function codexLaunchArgs(command: string, input: LaunchInput, { id = profileName(), local }: LaunchExtras = {}): string[] {
  if (input.confined) throw new Error("A track-author session cannot run on Codex; Klyro built a command line for another runtime.");
  if (local !== undefined && input.model !== null) throw new Refusal(`This runtime runs only its configured model, ${local.model}. Clear the model set for the role, then start the session again`);
  return [
    ...fixedArgs(command, id),
    ...(local !== undefined ? localModelArgs(local) : []),
    ...(input.model !== null ? [MODEL, input.model] : []),
    ...(input.effort !== null ? setting(EFFORT, input.effort) : []),
    ...(input.appendSystemPrompt !== null ? setting(INSTRUCTIONS, input.appendSystemPrompt) : []),
    ...setting(MARKER, JSON.stringify({ session: input.name, settings: input.settingsFile })),
  ];
}

/** `--` ends the options, so a prompt that starts with `-` stays a prompt. */
export const codexPromptArgs = (prompt: string): string[] => ["--", prompt];

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The value of the first setting of `key`, or undefined. A wrong guess is harmless: the caller builds the command line again and compares. */
function settingValue(args: readonly string[], key: string): unknown {
  const found = args.find((arg) => arg.startsWith(`${key}=`));
  return found === undefined ? undefined : parseJson(found.slice(key.length + 1));
}

/** The string `setting` wrote for `key`, or null. */
function stringSetting(args: readonly string[], key: string): string | null {
  const value = settingValue(args, key);
  return typeof value === "string" ? value : null;
}

/** The local model of a line that names a model server, or undefined for a line that names none or one the config would not take. Built again without it, the latter does not match. */
const localModelOf = (args: readonly string[]): LocalModelSettings | undefined =>
  LOCAL_MODEL_SETTINGS.safeParse({
    baseUrl: settingValue(args, LOCAL_MODEL_KEYS.baseUrl),
    model: args[1],
    contextTokens: settingValue(args, LOCAL_MODEL_KEYS.contextTokens),
  }).data;

/** The launch and its profile's name, or undefined for an argv `codexLaunchArgs` would not build. */
function readLaunch(argv: readonly string[]): { readonly id: string; readonly launch: ParsedLaunch } | undefined {
  const [program] = argv;
  const id = argv[ID_AT];
  if (program === undefined || id === undefined || !PROFILE_NAME.test(id)) return undefined;
  const rest = argv.slice(fixedArgs(program, id).length);
  const marker = markerSchema.safeParse(parseJson(stringSetting(rest, MARKER) ?? ""));
  if (!marker.success) return undefined;
  const local = localModelOf(rest);
  const input: LaunchInput = {
    name: marker.data.session,
    model: local === undefined && rest[0] === MODEL ? (rest[1] ?? null) : null,
    effort: stringSetting(rest, EFFORT),
    settingsFile: marker.data.settings,
    pluginDir: null,
    appendSystemPrompt: stringSetting(rest, INSTRUCTIONS),
    confined: false,
  };
  const built = codexLaunchArgs(program, input, { id, local });
  if (built.length !== argv.length || built.some((arg, i) => arg !== argv[i])) return undefined;
  return { id, launch: { program, ...input, options: codexLaunchOptions(local) } };
}

/** The inverse of `codexLaunchArgs`: undefined for an argv it would not build, element by element. */
export const codexParseLaunchArgs = (argv: readonly string[]): ParsedLaunch | undefined => readLaunch(argv)?.launch;

/** The name of the settings file and permission profile a launch command line gives, or undefined for one Klyro would not build. */
export const launchProfileName = (argv: readonly string[]): string | undefined => readLaunch(argv)?.id;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A session's argv with its own conversation resumed, under the same switches. Throws rather than resume with others, or another conversation. */
export function codexResumeArgs(argv: readonly string[], conversationId: string): string[] {
  const [command, ...options] = argv;
  if (command === undefined || readLaunch(argv) === undefined) throw new Error("Klyro did not build this Codex command line, so it resumes no session with it");
  if (!UUID.test(conversationId)) throw new Error("the Codex conversation to resume has no valid id");
  return [command, "resume", ...options, conversationId];
}
