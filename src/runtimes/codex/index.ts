import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Runner } from "../../exec.js";
import type { Env, KlyroPaths } from "../../paths.js";
import { DEFAULT_SCREEN_READER } from "../default-screen.js";
import { unrecordedCredentialFiles } from "../../sessions/credential-files.js";
import type { AgentRuntime, AskInput, AskIsolation, AskResult, RuntimeCapability } from "../types.js";
import { codexProbe } from "./cli.js";
import { CODEX_CREDENTIAL_PATHS } from "./credentials.js";
import { askProfile, codexHomeProblem, probeSandbox, profileArgs } from "./sandbox.js";

export const CODEX_CATALOG = { models: [], acceptsOtherModels: true, effortLevels: [] };
/** None: Codex answers one-shot prompts only, so no session role runs on it. */
export const CODEX_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set();

export interface CodexRuntime extends AgentRuntime {
  readonly kind: "codex";
}

/** A `codex` runtime's settings, resolved from its config entry (src/config.ts `runtimeEntries`). */
export interface CodexSettings {
  readonly command: string;
}

/** Codex's CLI, found on PATH, for an entry that sets no command. */
export const CODEX_DEFAULT_COMMAND = "codex";

/** Variable-name prefixes a session must not inherit: Codex's own settings and session markers. */
export const CODEX_INHERITED_ENV_PREFIXES: readonly string[] = ["CODEX_"];

const ONE_SHOT_ONLY = "Codex answers one-shot prompts only";

function unsupported(): never {
  throw new Error(ONE_SHOT_ONLY);
}

/** The `codex` runtime under `id`: a one-shot ask and its probe. Every session member refuses. */
export function codexRuntime(id: string, { command }: CodexSettings): CodexRuntime {
  return {
    id,
    kind: "codex",
    displayName: "Codex CLI",
    command,
    catalog: CODEX_CATALOG,
    capabilities: CODEX_CAPABILITIES,
    screen: DEFAULT_SCREEN_READER,
    hooks: { event: unsupported, reply: unsupported },
    delivery: { rulesAppendix: null, plan: unsupported, prepare: unsupported },
    launchArgs: unsupported,
    launchOptions: unsupported,
    promptArgs: unsupported,
    parseLaunchArgs: () => undefined,
    security: {
      credentialPaths: CODEX_CREDENTIAL_PATHS,
      render: unsupported,
      sandboxReadiness: async () => ({ ok: false, detail: ONE_SHOT_ONLY }),
    },
    installHint: "Install Codex CLI from https://developers.openai.com/codex/cli/",
    signInArgs: ["login"],
    probe: (run) => codexProbe(command, run),
    askIsolation: (run, env, paths) => codexIsolation(command, run, env, paths),
    ask: (run, input) => codexAsk(command, run, input),
  };
}

/** The isolation check, and whether Klyro's deny rules cover the sign-in file in the folder `CODEX_HOME` names. */
async function codexIsolation(command: string, run: Runner, env: Env, paths: KlyroPaths): Promise<AskIsolation> {
  const problem = codexHomeProblem(env);
  if (problem !== undefined) {
    return { status: "fail", detail: `${problem}, so Klyro cannot deny its sessions the Codex sign-in file there. Set it to a plain absolute path, or unset it, then run \`klyro install\`` };
  }
  const { ok, detail } = await probeSandbox(command, run, env, paths);
  if (!ok) return { status: "fail", detail };
  if (unrecordedCredentialFiles(paths.stateDir, env).length === 0) return { status: "ok", detail };
  return { status: "warn", detail: `${detail}, but Klyro does not know the folder CODEX_HOME names yet. Run \`klyro install\` in this shell, so its jobs get the variable and its sessions are denied the Codex sign-in file there` };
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

/** One fresh Codex run with nothing to read or run and no saved session, in an empty folder, answering one prompt. */
async function codexAsk(command: string, run: Runner, input: AskInput): Promise<AskResult> {
  let profile: string[];
  try {
    profile = profileArgs(askProfile(input.env));
  } catch (error) {
    // Without the profile that denies the credentials, Codex is not started.
    return { ok: false, error: `${command} was not started: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) };
  }
  const cwd = await mkdtemp(join(tmpdir(), "klyro-codex-"));
  try {
    const args = [
      "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--json",
      ...profile,
      ...OFF_FEATURES.flatMap((feature) => ["--disable", feature]),
      ...OFF_SETTINGS.flatMap((setting) => ["-c", setting]),
      ...(input.model ? ["--model", input.model] : []),
      "-",
    ];
    const result = await run(command, args, { cwd, env: { ...input.env, ...NO_ENVIRONMENT }, timeoutMs: input.timeoutMs, input: input.prompt });
    if (result.code !== 0) return { ok: false, error: `${command} exited ${result.code}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`.slice(0, 500) };
    const reply = finalReply(result.stdout);
    return reply === undefined ? { ok: false, error: "Incomplete Codex reply or unexpected tool activity" } : { ok: true, reply };
  } finally { await rm(cwd, { force: true, recursive: true }); }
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
const isNotice = (event: TurnEvent) => event.type === "error" || (event.type === "item.completed" && event.item?.type === "error");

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
