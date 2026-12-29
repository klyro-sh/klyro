/**
 * Codex on a model server of this machine (SPEC "Codex CLI", A local model):
 * a `codex` runtime's `localModel` setting, and what an ask and a helper run
 * get with it. A worker's command line is built from it too
 * (src/runtimes/codex/argv.ts), and src/runtimes/codex/local-tool-check.ts
 * tries whether the server can do a worker's work.
 * Written from Codex's source at 0.180.0; no real Codex and no real server has
 * run it.
 */
import { readdir } from "node:fs/promises";
import { z } from "zod";
import { type Clock, systemClock } from "../../clock.js";
import type { RunResult } from "../../exec.js";
import { resolvePaths } from "../../paths.js";
import { isLocalAddress, LOCAL_MODEL } from "../../patterns.js";
import { RunFolderError, withRunFolder } from "../../run-folder.js";
import { startError } from "../ask-error.js";
import { modelListProblem, READINESS_TIMEOUT_MS } from "../local-server.js";
import type { ProbeRun, RuntimeProbe } from "../types.js";
import { codexVersion, MIN_CODEX_LOCAL_MODEL_VERSION } from "./cli.js";
import { withoutCodexVariables } from "./sandbox.js";
import { tomlString } from "./toml.js";

/** Ollama sends the prompts of a model with such a name to its own servers. */
const CLOUD_MODEL = /[-:]cloud$/i;

/** A `codex` runtime's `localModel` in the config file. */
export const LOCAL_MODEL_SETTINGS = z.strictObject({
  baseUrl: z.string().refine(isLocalAddress, "must be an address on this machine with its port and /v1, such as http://127.0.0.1:11434/v1"),
  model: z
    .string()
    .regex(LOCAL_MODEL, "must be a model name of letters, digits, ., _, :, / or -, at most 160 characters")
    .refine((name) => !CLOUD_MODEL.test(name), "a -cloud model does not run on this machine"),
  /** The context the server gives the model. No default: Codex assumes 272000 for a model it does not know, and takes no larger value for one. */
  contextTokens: z.number().int().min(16_384).max(272_000),
});
export type LocalModelSettings = z.infer<typeof LOCAL_MODEL_SETTINGS>;

/** What a runtime takes from its caller, so a test passes a fake clock and server; the real ones when left out. */
export interface LocalModelDeps {
  readonly clock?: Pick<Clock, "now"> | undefined;
  readonly request?: typeof fetch | undefined;
  /** Klyro's state folder, where each run's Codex home is made; this process's own when left out, and never the one a run's environment names. */
  readonly stateDir?: string | undefined;
}

/** What a run takes beside that: what makes and removes its home folder. `withRunFolder` when left out; only a test sets it, to put a file into the new home. */
interface RunDeps extends LocalModelDeps {
  readonly runFolder?: typeof withRunFolder;
}

/** Klyro's own provider id: `ollama` and `lmstudio` belong to Codex. */
const PROVIDER = "klyro-local";

/** The settings that hold the server's address and the context, by which a session's command line is read back. */
export const LOCAL_MODEL_KEYS = { baseUrl: `model_providers.${PROVIDER}.base_url`, contextTokens: "model_context_window" } as const;

/** The settings that send Codex's requests to the server, and nothing of its own to OpenAI. */
export function localModelSettings({ baseUrl, contextTokens }: LocalModelSettings): string[] {
  const provider = `model_providers.${PROVIDER}`;
  return [
    `model_provider=${tomlString(PROVIDER)}`,
    `${provider}.name=${tomlString("Klyro local model")}`,
    `${LOCAL_MODEL_KEYS.baseUrl}=${tomlString(baseUrl)}`,
    `${provider}.wire_api=${tomlString("responses")}`,
    `${provider}.requires_openai_auth=false`,
    `${LOCAL_MODEL_KEYS.contextTokens}=${contextTokens}`,
    "analytics.enabled=false",
    "feedback.enabled=false",
  ];
}

/** The features only such a run turns off: this one may ask OpenAI's servers for feature settings. */
export const LOCAL_MODEL_OFF_FEATURES: readonly string[] = ["statsig_gates"];

const PROXY_VARIABLES: ReadonlySet<string> = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);
const LOOPBACK = ["127.0.0.1", "::1"];

/**
 * What keeps a session's prompts from a proxy in the owner's environment. The
 * owner's own exceptions are not added, as they are for a run: a launch record
 * is compared with these.
 */
export const LOCAL_MODEL_SESSION_ENV: Readonly<Record<string, string>> = { NO_PROXY: LOOPBACK.join(","), no_proxy: LOOPBACK.join(",") };

/** `env` without a variable that moves Codex to another account, host or proxy, with `home` as its Codex home. */
function localModelEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(withoutCodexVariables(env)).filter(([name]) => !PROXY_VARIABLES.has(name.toUpperCase())));
  const exceptions = (value: string | undefined) => [...(value ? [value] : []), ...LOOPBACK].join(",");
  return { ...kept, NO_PROXY: exceptions(env.NO_PROXY), no_proxy: exceptions(env.no_proxy), CODEX_HOME: home };
}

export interface LocalModelRun {
  readonly command: string;
  /** The model the caller names, or null for the configured one. */
  readonly model: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** For the read of the server's list and the run together. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Starts Codex once the server lists the model, with a new, empty Codex home
 * that is gone afterwards: Codex loads `.env` from its home over the variables
 * it was started with, so the owner's could bring a proxy or a key back. It is
 * in `<state>/run`, Klyro's own place for such folders.
 * An error holds only Klyro's own words, since Codex's stderr can hold the
 * server's text.
 */
export async function runOnLocalModel(
  local: LocalModelSettings,
  { clock = systemClock, request = fetch, stateDir = resolvePaths().stateDir, runFolder = withRunFolder }: RunDeps,
  { command, model, env, timeoutMs, signal }: LocalModelRun,
  start: (env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<RunResult>,
): Promise<RunResult | { readonly error: string }> {
  const notStarted = (reason: string) => ({ error: `${command} was not started: ${reason}` });
  const stopped = { error: `${command} was stopped` };
  if (model !== null && model !== local.model) return notStarted(`it runs only its configured model, ${local.model}`);
  if (signal?.aborted) return stopped;
  const deadline = clock.now() + timeoutMs;
  // Real time, as the runner's own limit on a process is: the clock counts what of the time limit is left, and nothing waits on it.
  const limit = AbortSignal.timeout(Math.min(READINESS_TIMEOUT_MS, timeoutMs));
  const problem = await modelListProblem(local, request, signal === undefined ? limit : AbortSignal.any([limit, signal]));
  if (signal?.aborted) return stopped;
  if (problem !== undefined) return notStarted(problem);
  const runIn = async (home: string) => {
    if (signal?.aborted) return stopped;
    const remaining = deadline - clock.now();
    if (remaining <= 0) return notStarted(`the time limit of ${timeoutMs / 1000} s passed while Klyro read the model list at ${local.baseUrl}`);
    if ((await readdir(home)).length > 0) return notStarted("something else put a file into its new, empty home folder");
    const result = await start(localModelEnvironment(env, home), remaining);
    return result.code === 0 ? result : { error: `${command} exited ${result.code} while it used the model server at ${local.baseUrl}` };
  };
  try {
    return await runFolder(stateDir, "codex-local", runIn);
  } catch (error) {
    if (error instanceof RunFolderError) return { error: startError(command, error, env) };
    throw error;
  }
}

/** Whether the CLI is new enough for these settings and the server lists the model. There is no sign-in to ask for, and no inference. */
export async function localModelProbe(command: string, local: LocalModelSettings, run: ProbeRun, request: typeof fetch = fetch): Promise<RuntimeProbe> {
  const probe = { ...(await codexVersion(command, run, MIN_CODEX_LOCAL_MODEL_VERSION)), signedIn: null };
  if (!probe.installed) return probe;
  const problem = await modelListProblem(local, request, AbortSignal.timeout(READINESS_TIMEOUT_MS));
  return problem !== undefined ? { ...probe, problem } : { ...probe, note: `${local.baseUrl} lists ${local.model}; Klyro does not see how much context the server really gives it` };
}
