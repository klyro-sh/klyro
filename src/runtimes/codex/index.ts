import { z } from "zod";
import type { Runner } from "../../exec.js";
import { type Env, type KlyroPaths, resolvePaths } from "../../paths.js";
import { RunFolderError, withRunFolder } from "../../run-folder.js";
import { unrecordedCredentialFiles } from "../../sessions/credential-files.js";
import type { SandboxSupport } from "../../sessions/os-sandbox.js";
import type { SessionRole } from "../choices.js";
import { exitError, startError } from "../ask-error.js";
import type { AgentRuntime, AskInput, AskIsolation, AskResult, AskSpend, HelperInput, RuntimeCapability } from "../types.js";
import { codexLaunchArgs, codexLaunchOptions, codexParseLaunchArgs, codexPromptArgs, codexResumeArgs } from "./argv.js";
import { codexProbe, MIN_CODEX_SESSION_VERSION } from "./cli.js";
import { CODEX_CREDENTIAL_PATHS, CODEX_ENV_CREDENTIALS } from "./credentials.js";
import { CODEX_HOOKS } from "./hooks.js";
import { LOCAL_MODEL_OFF_FEATURES, type LocalModelDeps, localModelProbe, localModelSettings, type LocalModelSettings, runOnLocalModel } from "./local-model.js";
import { TOOL_CHECK_TIMEOUT_MS, toolCallProblem } from "./local-tool-check.js";
import { NO_REAL_CODEX } from "./preview.js";
import { CODEX_RULES_APPENDIX } from "./rules.js";
import { CODEX_NAME, CODEX_SCREEN } from "./screen.js";
import { codexTranscripts } from "./transcripts.js";
import { askProfile, codexHomeProblem, helperProfile, helperProfileHolds, probeSandbox, profileArgs, readOnlyArgs, withoutCodexVariables } from "./sandbox.js";
import { codexSessionEnv, prepareCodexSession } from "./session-file.js";
import { closedFolders } from "./session-profile.js";
import { sessionSandboxReadiness } from "./session-readiness.js";
import { refuseOrNoteCodexOwnSignIn } from "./own-sign-in.js";
import { codexSessionSignIn, codexSessionSignInPlace } from "./session-sign-in.js";
import { renderCodexSessionSettings } from "./session-settings.js";
import { tomlString } from "./toml.js";
import { codexWeeklyUsage } from "./weekly-usage.js";

export { LOCAL_MODEL_SETTINGS } from "./local-model.js";

export const CODEX_CATALOG = { models: [], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh"] };
/**
 * What a read-only helper needs, the session files' reader, and the file rules and the OS sandbox, which a session's
 * permission profile holds (src/runtimes/codex/session-profile.ts) and `sandboxReadiness` tries
 * (src/runtimes/codex/session-readiness.ts). A launch passes that profile, and the session's settings file registers
 * Klyro's hooks (src/runtimes/codex/session-hooks.ts), which `pre-tool-hook` declares. All of it is written from Codex's
 * source at tag `rust-v0.180.0`, and no real Codex has run it, but for `sandboxReadiness`, which passed once (0.180.0,
 * one Mac). test/codex.test.ts fails when `pre-tool-hook` is declared here while a launch throws or passes no `--profile`.
 */
export const CODEX_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set(["pre-tool-hook", "file-deny-rules", "os-sandbox", "resume", "tool-limits", "helper-confinement", "transcripts-with-usage"]);

/** The session roles Klyro can hold on Codex: its rules there rest on a worker's sandbox, which a manager and the triage do not have. */
export const CODEX_SESSION_ROLES: readonly SessionRole[] = ["worker"];

export interface CodexRuntime extends AgentRuntime {
  readonly kind: "codex";
}

/** A `codex` runtime's settings, resolved from its config entry (src/config.ts `runtimeEntries`). */
export interface CodexSettings {
  readonly command: string;
  /** A model server on this machine that Codex sends its prompts to; without it, the owner's Codex provider. */
  readonly localModel?: LocalModelSettings;
}

/** Codex's CLI, found on PATH, for an entry that sets no command. */
export const CODEX_DEFAULT_COMMAND = "codex";

/** Variable-name prefixes a session must not inherit: Codex's own settings and session markers. */
export const CODEX_INHERITED_ENV_PREFIXES: readonly string[] = ["CODEX_"];

/** The state folder for the short-lived folders of asks, helper runs and the sandbox check, and the environment that check finds Codex in; this process's when left out. The rest is for a local model. */
export interface CodexDeps extends LocalModelDeps {
  readonly env?: Env;
}

/**
 * The `codex` runtime under `id`: a one-shot ask, a read-only helper run and
 * the probe. Its screen reader reads Codex's own screens, and its transcript
 * source Codex's own session files (klyro-sh/klyro#633). Its hook adapter
 * reads and answers the hook calls a session's settings file registers. It
 * renders the security policy, tries it with `codex sandbox`, and gives a
 * session its command line, its variable and its settings file. Of the session
 * roles only the worker may run on it (`CODEX_SESSION_ROLES`), as a preview
 * that no real Codex has run. With `localModel` it has no sign-in, answers asks
 * and runs helpers and workers on that server, and `sandboxReadiness` also
 * tries whether the model there calls Klyro's tool.
 */
export function codexRuntime(id: string, { command, localModel }: CodexSettings, { stateDir, env, clock, request }: CodexDeps = {}): CodexRuntime {
  const local = localModel === undefined ? undefined : { settings: localModel, deps: { clock, request, stateDir } };
  // Never the state folder the environment of an ask or a helper run names.
  const ownStateDir = () => stateDir ?? resolvePaths().stateDir;
  return {
    id,
    kind: "codex",
    displayName: CODEX_NAME,
    command,
    catalog: CODEX_CATALOG,
    capabilities: CODEX_CAPABILITIES,
    sessionRoles: CODEX_SESSION_ROLES,
    workerPreview: `${NO_REAL_CODEX} or Klyro's hooks`,
    ...(localModel === undefined ? signInMembers(command) : { runsLocalModel: { model: localModel.model, contextTokens: localModel.contextTokens } }),
    screen: CODEX_SCREEN,
    hooks: CODEX_HOOKS,
    // It loads no plugin: the session-start hook prints the rules, the appendix and the playbook (src/plugin/hooks.ts).
    delivery: { rulesAppendix: CODEX_RULES_APPENDIX, playbookInText: true, plan: async () => ({ pluginDir: null, generated: false }), prepare: async () => ({ pluginDir: null }) },
    launchArgs: (input) => codexLaunchArgs(command, input, { local: localModel }),
    launchOptions: () => codexLaunchOptions(localModel),
    promptArgs: codexPromptArgs,
    parseLaunchArgs: codexParseLaunchArgs,
    resumeArgs: codexResumeArgs,
    sessionEnv: (state) => codexSessionEnv(state, localModel),
    prepareSession: (input) => prepareCodexSession(command, input, localModel),
    transcripts: (env, home) => codexTranscripts(env, home),
    // Also with a local model: all Codex runtimes share one home folder, and a caller asks only the first of a kind.
    weeklyUsage: codexWeeklyUsage,
    security: {
      credentialPaths: CODEX_CREDENTIAL_PATHS,
      render: renderCodexSessionSettings,
      sandboxRequired: true,
      closedFolders,
      sandboxReadiness: async (platform, run) => {
        const support = await sessionSandboxReadiness(command, platform, run, { stateDir, path: env?.PATH, home: env?.HOME });
        return localModel === undefined || !support.ok ? support : withToolCheck(support, localModel, request);
      },
    },
    installHint: "Install Codex CLI from https://developers.openai.com/codex/cli/",
    signInArgs: localModel === undefined ? ["login"] : null,
    probe: (run) => (localModel === undefined ? codexProbe(command, run) : localModelProbe(command, localModel, run, request)),
    minSessionVersion: MIN_CODEX_SESSION_VERSION,
    askIsolation: (run, env, paths) => codexIsolation(command, run, env, paths),
    ask: (run, input) => codexAsk(command, run, input, ownStateDir(), local),
    helperIsolation: (run, env, paths) => codexHelperIsolation(command, run, env, paths, local !== undefined),
    runHelper: (run, input) => codexRunHelper(run, input, ownStateDir(), local),
  };
}

/** The answer of a sandbox check that passed, once the model on this machine was asked to call Klyro's tool. */
async function withToolCheck({ detail }: SandboxSupport, local: LocalModelSettings, request: typeof fetch = fetch): Promise<SandboxSupport> {
  const problem = await toolCallProblem(local, request, AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS));
  return problem === undefined ? { ok: true, detail: `${detail}. The model server called Klyro's tool` } : { ok: false, detail: problem, cause: "model-server" };
}

/** What only a runtime with a sign-in has. */
const signInMembers = (command: string): Pick<CodexRuntime, "sessionSignIn" | "sessionSignInPlace" | "refuseOrNoteOwnSignIn"> => ({
  sessionSignIn: (state) => codexSessionSignIn(command, state),
  sessionSignInPlace: codexSessionSignInPlace,
  refuseOrNoteOwnSignIn: refuseOrNoteCodexOwnSignIn,
});

/** The local model an ask or a helper run uses, with what the runtime's caller passed. */
interface LocalModel {
  readonly settings: LocalModelSettings;
  readonly deps: LocalModelDeps;
}

/** The isolation check, and whether Klyro's deny rules cover the sign-in file in the folder `CODEX_HOME` names. */
async function codexIsolation(command: string, run: Runner, env: Env, paths: KlyroPaths): Promise<AskIsolation> {
  const problem = codexHomeProblem(env);
  if (problem !== undefined) {
    return { status: "fail", detail: `${problem}, so Klyro cannot deny its sessions the Codex sign-in file there. Set it to a plain absolute path, or unset it, then run \`klyro install\`` };
  }
  const { ok, detail } = await probeSandbox(command, run, env, paths);
  if (!ok) return { status: "fail", detail };
  if (unrecordedCredentialFiles(paths.stateDir, env, CODEX_ENV_CREDENTIALS[0].variable).length === 0) return { status: "ok", detail };
  return { status: "warn", detail: `${detail}, but Klyro does not know the folder CODEX_HOME names yet. Run \`klyro install\` in this shell, so its jobs get the variable and its sessions are denied the Codex sign-in file there` };
}

const HELPER_CHECK_FAILED = "Codex's permission profile for helpers did not pass Klyro's isolation check. Update Codex CLI, or unbind the helper: clear its Codex model if it has one (klyro role set <name> model default), then set its sessions.agentRuntimes key to null";

/** The check every helper run makes first, for doctor. On a local model a helper has no sign-in, so nothing is said of one. */
async function codexHelperIsolation(command: string, run: Runner, env: Env, paths: KlyroPaths, onLocalModel: boolean): Promise<AskIsolation> {
  const kept = withoutCodexVariables(env);
  let holds: boolean;
  try {
    holds = await helperProfileHolds(command, run, helperProfile(kept, paths), { path: kept.PATH, stateDir: paths.stateDir });
  } catch {
    // The profile could not be built, so no helper would start either.
    holds = false;
  }
  if (!holds) return { status: "fail", detail: HELPER_CHECK_FAILED };
  const detail = "Codex's isolation for helpers verified";
  if (!env.CODEX_HOME || onLocalModel) return { status: "ok", detail };
  return { status: "warn", detail: `${detail}, but CODEX_HOME is set and helpers do not use it: they use the sign-in in ~/.codex. Run \`codex login\` without CODEX_HOME if there is none` };
}

/**
 * The features that give Codex a tool which reads files, runs commands,
 * reaches the network or starts agents, or that adds the owner's own hooks,
 * memories and plugins. Each is on, or may be, unless it is turned off here.
 */
const OFF_FEATURES = [
  "shell_tool", "unified_exec", "view_image", "image_generation", "apps", "plugins", "tool_suggest", "hooks", "goals", "memories", "multi_agent", "multi_agent_v2",
];

/** Everything else that is off for an ask. `agents.enabled` is needed too: some models get agent tools whatever the features say. */
const OFF_SETTINGS = [
  'web_search="disabled"',
  "agents.enabled=false",
  "tools.experimental_request_user_input.enabled=false",
  "skills.include_instructions=false",
  "project_doc_max_bytes=0",
];

/**
 * Codex offers `apply_patch` to a model whatever its settings say. With no
 * execution environment every tool that touches a file or starts a program
 * fails, that one included, so this holds even if a later Codex adds one.
 */
const NO_ENVIRONMENT = { CODEX_EXEC_SERVER_URL: "none" };

/** The tools a helper reads files with. Its permission profile holds the commands they run. */
const HELPER_FEATURES: readonly string[] = ["shell_tool", "unified_exec"];

/** What an ask and a helper run share: a run without a saved session or the owner's config, its prompt on standard input; and on a local model, that server and its model. */
function execArgs(local: LocalModel | undefined, options: { readonly flags?: readonly string[]; readonly profile: readonly string[]; readonly off: readonly string[]; readonly settings: readonly string[]; readonly model: string | null }): string[] {
  const model = local?.settings.model ?? options.model;
  return [
    "exec", "--ephemeral", "--ignore-user-config", ...(options.flags ?? []), "--skip-git-repo-check", "--json",
    ...options.profile,
    ...[...options.off, ...(local === undefined ? [] : LOCAL_MODEL_OFF_FEATURES)].flatMap((feature) => ["--disable", feature]),
    ...[...options.settings, ...(local === undefined ? [] : localModelSettings(local.settings))].flatMap((setting) => ["-c", setting]),
    ...(model ? ["--model", model] : []),
    "-",
  ];
}

/** One fresh Codex run with nothing to read or run and no saved session, in an empty folder, answering one prompt. */
async function codexAsk(command: string, run: Runner, input: AskInput, stateDir: string, local: LocalModel | undefined): Promise<AskResult> {
  let profile: string[];
  try {
    profile = readOnlyArgs(askProfile(input.env));
  } catch (error) {
    // Without the profile that denies the credentials, Codex is not started.
    return { ok: false, error: startError(command, error, input.env) };
  }
  const ask = async (cwd: string): Promise<AskResult> => {
    const args = execArgs(local, { profile, off: OFF_FEATURES, settings: OFF_SETTINGS, model: input.model });
    const start = (env: NodeJS.ProcessEnv, timeoutMs: number) => run(command, args, { cwd, env: { ...env, ...NO_ENVIRONMENT }, timeoutMs, input: input.prompt });
    const result = local === undefined ? await start(input.env, input.timeoutMs) : await runOnLocalModel(local.settings, local.deps, { ...input, command }, start);
    if ("error" in result) return { ok: false, error: result.error };
    if (result.code !== 0) return { ok: false, error: exitError(command, result.code, result.stderr, input.env) };
    const reply = finalReply(result.stdout);
    const spent = turnSpend(result.stdout);
    return {
      ...(reply === undefined ? { ok: false, error: "Incomplete Codex reply or unexpected tool activity" } : { ok: true, reply }),
      ...(spent === undefined ? {} : { spent }),
    };
  };
  try {
    return await withRunFolder(stateDir, "codex-ask", ask);
  } catch (error) {
    if (error instanceof RunFolderError) return { ok: false, error: startError(command, error, input.env) };
    throw error;
  }
}

/** One `codex exec --json` line. Any item type but these is tool activity. */
const turnEvent = z.object({
  type: z.string(),
  item: z.object({
    type: z.enum(["agent_message", "reasoning", "error"]),
    phase: z.enum(["commentary", "final_answer"]).nullish(),
    text: z.string().optional(),
  }).optional(),
});
type TurnEvent = z.infer<typeof turnEvent>;

/**
 * A notice, not a part of the turn. Codex reports a warning, a deprecation or
 * a model reroute as a completed `error` item, and a retried request as an
 * `error` event. A fatal error ends the run with another exit code or without
 * `turn.completed`.
 */
const isNotice = (event: { readonly type: string; readonly item?: { readonly type: string } | undefined }) => event.type === "error" || (event.type === "item.completed" && event.item?.type === "error");

/**
 * The answer of one completed turn, or undefined when the turn is incomplete,
 * used a tool or holds no single answer. The answer is the one message marked
 * `final_answer`; where none is, the one message without a phase: Codex
 * before 0.176.0 prints no phase, and later ones only when the model gives it.
 */
function finalReply(stdout: string): string | undefined {
  let events: TurnEvent[];
  try {
    events = stdout.trim().split("\n").map(line => turnEvent.parse(JSON.parse(line))).filter(event => !isNotice(event));
  } catch { return undefined; }
  const items = events.slice(2, -1);
  if (events[0]?.type !== "thread.started" || events[1]?.type !== "turn.started" || events.at(-1)?.type !== "turn.completed") return undefined;
  if (items.some(event => !event.item || !["item.started", "item.completed"].includes(event.type))) return undefined;
  const messages = items.filter(event => event.type === "item.completed" && event.item?.type === "agent_message");
  if (messages.some(event => !event.item?.text?.trim())) return undefined;
  const marked = messages.filter(event => event.item?.phase === "final_answer");
  const answers = marked.length > 0 ? marked : messages.filter(event => !event.item?.phase);
  return answers.length === 1 && answers[0] === items.at(-1) ? answers[0]?.item?.text : undefined;
}

const tokens = z.number().int().nonnegative();
/** An event as `turnSpend` reads it: also one of a turn whose reply is refused. */
const spendEvent = z.object({ type: z.string(), item: z.object({ type: z.string() }).optional(), usage: z.unknown().optional() });
/** Its input tokens hold the cached ones. */
const turnUsage = z.object({ input_tokens: tokens, cached_input_tokens: tokens, output_tokens: tokens });

/** What a run that ends in a completed turn used; undefined when it does not, or when its counts are missing or make no sense. */
function turnSpend(stdout: string): AskSpend | undefined {
  try {
    const end = stdout.trim().split("\n").map((line) => spendEvent.parse(JSON.parse(line))).findLast((event) => !isNotice(event));
    if (end?.type !== "turn.completed") return undefined;
    const usage = turnUsage.parse(end.usage);
    if (usage.cached_input_tokens > usage.input_tokens) return undefined;
    return { newInput: usage.input_tokens - usage.cached_input_tokens, cachedInput: usage.cached_input_tokens, output: usage.output_tokens };
  } catch {
    return undefined;
  }
}

/** What a helper's own text does not say: its file names Claude Code's tools. */
const HELPER_TOOLS_NOTE =
  "You read files with shell commands such as `cat`, `sed -n`, `grep`, `find` and `ls`. There is no Read, Grep or Glob tool, whatever the text above says. Nothing can be written.";

/**
 * One read-only helper run. `input.settingsFile`, `input.pluginDir` and
 * `input.tools` are Claude Code's ways to hold a helper and are not used: here
 * the permission profile keeps its commands to the session's folder, without
 * writes or network, `helperProfileHolds` tries that profile before every
 * run, and `helperReply` drops a run that used anything but commands.
 */
async function codexRunHelper(run: Runner, input: HelperInput, stateDir: string, local: LocalModel | undefined): Promise<AskResult> {
  const { command, signal } = input;
  const env = withoutCodexVariables(input.env);
  let profile: ReturnType<typeof helperProfile>;
  try {
    profile = helperProfile(env);
  } catch (error) {
    return { ok: false, error: startError(command, error, input.env) };
  }
  const holds = await helperProfileHolds(command, run, profile, { path: env.PATH, stateDir, signal });
  if (signal.aborted) return { ok: false, error: `${command} was stopped` };
  if (!holds) return { ok: false, error: `${command} was not started: ${HELPER_CHECK_FAILED}` };
  const args = execArgs(local, {
    flags: ["--ignore-rules"],
    profile: profileArgs(profile),
    off: OFF_FEATURES.filter((feature) => !HELPER_FEATURES.includes(feature)),
    settings: [
      ...OFF_SETTINGS,
      'approval_policy="never"',
      'shell_environment_policy.inherit="core"',
      `developer_instructions=${tomlString(`${input.system}\n\n${HELPER_TOOLS_NOTE}`)}`,
    ],
    model: input.model,
  });
  const start = (given: NodeJS.ProcessEnv, timeoutMs: number) => run(command, args, { cwd: input.cwd, env: given, timeoutMs, input: input.prompt, signal });
  const result = local === undefined ? await start(env, input.timeoutMs) : await runOnLocalModel(local.settings, local.deps, { ...input, env }, start);
  if (signal.aborted) return { ok: false, error: `${command} was stopped` };
  if ("error" in result) return { ok: false, error: result.error };
  if (result.code !== 0) return { ok: false, error: exitError(command, result.code, result.stderr, input.env) };
  return helperReply(result.stdout);
}

/** One line of a helper's run. Its item types stay open, so an error can name one Klyro does not know. */
const helperEvent = z.object({
  type: z.string(),
  item: z.object({
    id: z.string().optional(),
    type: z.string(),
    tool: z.string().optional(),
    phase: z.enum(["commentary", "final_answer"]).nullish(),
    text: z.string().optional(),
  }).optional(),
});
type HelperEvent = z.infer<typeof helperEvent>;
/** An item with the event that reported it. */
type HelperItem = NonNullable<HelperEvent["item"]> & { readonly event: string };

const HELPER_ITEMS: ReadonlySet<string> = new Set(["agent_message", "reasoning", "error", "command_execution", "todo_list", "tool_call"]);
/** The names a command runs under: current models call `exec`, which wraps the others. */
const HELPER_TOOLS: ReadonlySet<string> = new Set(["exec", "wait", "exec_command", "write_stdin"]);
const ITEM_EVENTS: ReadonlySet<string> = new Set(["item.started", "item.updated", "item.completed"]);

/** The item a helper may not use, by its type and its tool's name; undefined for one it may. */
function forbiddenItem(item: NonNullable<HelperEvent["item"]>): string | undefined {
  if (!HELPER_ITEMS.has(item.type)) return item.type;
  if (item.type !== "tool_call" || (item.tool !== undefined && HELPER_TOOLS.has(item.tool))) return undefined;
  return `tool_call ${item.tool ?? "without a name"}`;
}

/** The items of one completed turn, in order and without warnings, or why there is none. */
function turnItems(events: readonly HelperEvent[]): { readonly items: readonly HelperItem[] } | { readonly problem: string } {
  const [thread, turn, ...rest] = events.filter((event) => event.type !== "error" && event.item?.type !== "error");
  const end = rest.pop();
  if (thread?.type !== "thread.started" || turn?.type !== "turn.started" || end?.type !== "turn.completed") return { problem: "the turn did not complete" };
  const items: HelperItem[] = [];
  for (const { type, item } of rest) {
    if (item === undefined || !ITEM_EVENTS.has(type)) return { problem: `unexpected event ${type}` };
    items.push({ ...item, event: type });
  }
  return { items };
}

/** Where the answer is: the one message marked `final_answer`, or where none is, the last one without a phase. */
function answerIndex(items: readonly HelperItem[]): number | { readonly problem: string } {
  const isMessage = (item: HelperItem) => item.event === "item.completed" && item.type === "agent_message";
  const marked = items.filter((item) => isMessage(item) && item.phase === "final_answer");
  if (marked.length > 1) return { problem: "it marked more than one message as final" };
  const at = items.findLastIndex((item) => isMessage(item) && (marked.length === 1 ? item === marked[0] : !item.phase));
  return at === -1 ? { problem: "it holds no final message" } : at;
}

/**
 * Whether a command or tool call starts after the answer. Codex reports some
 * only once they end, so one first seen after the answer counts as started there.
 */
function worksAfter(items: readonly HelperItem[], answer: number): boolean {
  const seen = new Set(items.slice(0, answer).map((item) => item.id));
  return items.slice(answer + 1).some((item) =>
    (item.type === "command_execution" || item.type === "tool_call") && (item.event === "item.started" || item.id === undefined || !seen.has(item.id)));
}

/** A helper's answer, from one completed turn that used nothing but commands. It may say what it does between them. */
function helperReply(stdout: string): AskResult {
  const failed = (reason: string): AskResult => ({ ok: false, error: `Codex gave no reply Klyro can use: ${reason}`.slice(0, 500) });
  let events: HelperEvent[];
  try {
    events = stdout.trim().split("\n").map((line) => helperEvent.parse(JSON.parse(line)));
  } catch {
    return failed("its output could not be read");
  }
  // First, so a forbidden tool is named also when the turn then failed.
  for (const { item } of events) {
    const forbidden = item === undefined ? undefined : forbiddenItem(item);
    if (forbidden !== undefined) return failed(`it used ${forbidden}, which a helper may not`);
  }
  const turn = turnItems(events);
  if ("problem" in turn) return failed(turn.problem);
  const answer = answerIndex(turn.items);
  if (typeof answer !== "number") return failed(answer.problem);
  if (worksAfter(turn.items, answer)) return failed("it went on working after its final message");
  const text = turn.items[answer]?.text;
  return text?.trim() ? { ok: true, reply: text } : failed("its final message is empty");
}
