import { z } from "zod";
import type { LaunchInput, ParsedLaunch } from "../types.js";
import { PROFILE_NAME, profileName } from "./sandbox.js";
import { tomlString } from "./toml.js";

/**
 * The command lines of a session on Codex, written from Codex's source at tag
 * `rust-v0.180.0`. No session runs on Codex yet (klyro-sh/klyro#265), and
 * nothing has tried them with a real one.
 *
 * What holds the session is on the command line, not only in its settings file
 * (src/runtimes/codex/session-file.ts): a project's own Codex config outranks
 * that file, and a resumed session takes its approval policy and permission
 * profile from its saved state unless the command line gives them.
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

/** Where `fixedArgs` puts the profile's name. */
const ID_AT = fixedArgs("", "").indexOf("--profile") + 1;

/**
 * A session's command and options, without the prompt. `id` names its settings
 * file and its permission profile. `input.pluginDir` is always null here: the
 * runtime's delivery loads no plugin.
 */
export function codexLaunchArgs(command: string, input: LaunchInput, id: string = profileName()): string[] {
  return [
    ...fixedArgs(command, id),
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

/** The string `setting` wrote for `key`, or null. A wrong guess is harmless: the caller builds the command line again and compares. */
function stringSetting(args: readonly string[], key: string): string | null {
  const found = args.find((arg) => arg.startsWith(`${key}=`));
  const value = found === undefined ? undefined : parseJson(found.slice(key.length + 1));
  return typeof value === "string" ? value : null;
}

/** The launch and its profile's name, or undefined for an argv `codexLaunchArgs` would not build. */
function readLaunch(argv: readonly string[]): { readonly id: string; readonly launch: ParsedLaunch } | undefined {
  const [program] = argv;
  const id = argv[ID_AT];
  if (program === undefined || id === undefined || !PROFILE_NAME.test(id)) return undefined;
  const rest = argv.slice(fixedArgs(program, id).length);
  const marker = markerSchema.safeParse(parseJson(stringSetting(rest, MARKER) ?? ""));
  if (!marker.success) return undefined;
  const input: LaunchInput = {
    name: marker.data.session,
    model: rest[0] === MODEL ? (rest[1] ?? null) : null,
    effort: stringSetting(rest, EFFORT),
    settingsFile: marker.data.settings,
    pluginDir: null,
    appendSystemPrompt: stringSetting(rest, INSTRUCTIONS),
  };
  const built = codexLaunchArgs(program, input, id);
  if (built.length !== argv.length || built.some((arg, i) => arg !== argv[i])) return undefined;
  return { id, launch: { program, ...input, options: {} } };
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
