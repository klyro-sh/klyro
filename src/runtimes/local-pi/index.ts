import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, systemClock } from "../../clock.js";
import { type Runner, tooMuchOutput } from "../../exec.js";
import { resolvePaths } from "../../paths.js";
import { withRunFolder } from "../../run-folder.js";
import { DEFAULT_SCREEN_READER } from "../default-screen.js";
import type { AgentRuntime, AskInput, AskSpend } from "../types.js";
import { LOCAL_PI_CREDENTIAL_PATHS } from "./credentials.js";
import { LOCAL_PI_INSTALL_HINTS, LocalPiError, localProbe, localReadiness, READINESS_TIMEOUT_MS, versionHint } from "./readiness.js";
import { type LocalReply, readReply } from "./reply.js";
import { LOCAL_PI_CAPABILITIES, LOCAL_PI_CATALOG, type LocalPiSettings } from "./settings.js";

export { LOCAL_PI_CAPABILITIES, LOCAL_PI_CATALOG, LOCAL_PI_SETTINGS, type LocalPiSettings } from "./settings.js";

/** The longest prompt sent, whatever the model's context. */
const MAX_PROMPT_BYTES = 160_000;
/** The context assumed for a server that does not say. */
const ASSUMED_CONTEXT_TOKENS = 80_000;
/** A cautious share of the context for the prompt: English text has about four bytes a token. */
const PROMPT_BYTES_PER_CONTEXT_TOKEN = 2;
/**
 * The most output read from one run. The Pi that Rec 0.1.3 pins (0.73.1) prints
 * the whole reply so far twice for every token, so its output grows with the
 * square of the reply: 64 MB holds about 3,900 tokens of four characters.
 * Twice the reply would need four times the memory.
 */
const MAX_OUTPUT_BYTES = { rec: 64 * 1024 * 1024, "openai-compatible": 16 * 1024 * 1024 } as const;

/** What a runtime takes from its caller, so a test passes a fake clock and server; the real ones when left out. */
export interface LocalPiDeps {
  readonly clock?: Pick<Clock, "now"> | undefined;
  readonly request?: typeof fetch | undefined;
  /** Where Pi's folder is made: the caller's state folder, else this process's, never one the environment of the ask names. */
  readonly stateDir?: string | undefined;
}

/** Runs one tool-free prompt through a fresh Pi in a folder of its own. Readiness and inference share `input.timeoutMs`. */
export async function askLocal(run: Runner, local: LocalPiSettings, input: AskInput, deps: LocalPiDeps = {}): Promise<LocalReply> {
  // Both Pi launchers trim stdin. Bind the transcript to exactly what we send.
  const prompt = input.prompt.trim();
  if (prompt === "") throw new LocalPiError("the prompt is empty");
  if (input.model !== null && input.model !== local.model) throw new LocalPiError(`it runs only its configured model, ${local.model}`);
  const clock = deps.clock ?? systemClock;
  const deadline = clock.now() + input.timeoutMs;
  const timedOut = () => new LocalPiError(`timed out after ${input.timeoutMs / 1000} s`);
  const remaining = () => {
    const ms = deadline - clock.now();
    if (ms <= 0) throw timedOut();
    return ms;
  };
  const ready = await localReadiness(run, local, deps.request ?? fetch, () => Math.min(READINESS_TIMEOUT_MS, remaining()));
  if (ready.state !== "ready") throw new LocalPiError(ready.problem);
  const maxBytes = Math.min(MAX_PROMPT_BYTES, (ready.contextTokens ?? ASSUMED_CONTEXT_TOKENS) * PROMPT_BYTES_PER_CONTEXT_TOKEN);
  if (Buffer.byteLength(prompt) > maxBytes) throw new LocalPiError(`the prompt is over ${maxBytes} bytes, the most this model takes`);
  return withRunFolder(deps.stateDir ?? resolvePaths().stateDir, "pi", async (cwd) => {
    const flags = ["--offline", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files",
      "--no-prompt-templates", "--no-session", "--mode", "json", "--print"];
    const env: NodeJS.ProcessEnv = { PATH: input.env.PATH, TMPDIR: cwd };
    if (local.server === "rec") {
      env.HOME = input.env.HOME;
      if (input.env.XDG_DATA_HOME) env.XDG_DATA_HOME = input.env.XDG_DATA_HOME;
      flags.unshift("launch", "pi", "--");
      // Rec gives Pi the owner's own agent folder. An empty value keeps its SYSTEM.md and APPEND_SYSTEM.md out and Pi's default prompt in.
      flags.push("--system-prompt", "", "--append-system-prompt", "");
    } else {
      env.HOME = cwd;
      env.PI_CODING_AGENT_DIR = cwd;
      const provider = { baseUrl: local.baseUrl, api: "openai-completions", apiKey: "local", models: [{ id: local.model }] };
      await writeFile(join(cwd, "models.json"), JSON.stringify({ providers: { local: provider } }), { mode: 0o600, flag: "wx" });
      flags.push("--provider", "local", "--model", local.model);
    }
    const command = commandOf(local);
    const maxOutputBytes = MAX_OUTPUT_BYTES[local.server];
    const result = await run(command, flags, { cwd, env, input: prompt, timeoutMs: remaining(), maxOutputBytes });
    remaining();
    if (result.code === 124) throw timedOut();
    if (result.code === 1 && result.stderr === tooMuchOutput(command, maxOutputBytes)) {
      throw new LocalPiError(`the reply is too long: ${result.stderr}`);
    }
    if (result.code !== 0) throw new LocalPiError(`${command} exited ${result.code} during the request`);
    try {
      return readReply(result.stdout, local, prompt);
    } catch {
      // The cause may quote the model's output, so only the step is named.
      throw new LocalPiError(`Pi's reply was incomplete or in a form Klyro cannot read (${versionHint(ready.version)})`);
    }
  });
}

const commandOf = (local: LocalPiSettings) => (local.server === "rec" ? "rec" : "pi");

function unsupported(): never {
  throw new Error("Local Pi supports one-shot requests only");
}

export interface LocalPiRuntime extends AgentRuntime {
  readonly kind: "local-pi";
  ask(run: Runner, input: AskInput): Promise<(LocalReply & { readonly spent: AskSpend }) | { readonly ok: false; readonly error: string }>;
}

/** The `local-pi` runtime under `id`: a one-shot ask and its probe. Every session member refuses. */
export function localPiRuntime(id: string, { local }: { readonly local: LocalPiSettings }, deps: LocalPiDeps = {}): LocalPiRuntime {
  return {
    id,
    kind: "local-pi",
    displayName: "Local Pi",
    command: commandOf(local),
    catalog: LOCAL_PI_CATALOG,
    capabilities: LOCAL_PI_CAPABILITIES,
    screen: DEFAULT_SCREEN_READER,
    hooks: { event: unsupported, reply: unsupported },
    delivery: { rulesAppendix: null, plan: unsupported, prepare: unsupported },
    launchArgs: unsupported,
    launchOptions: unsupported,
    promptArgs: unsupported,
    parseLaunchArgs: () => undefined,
    security: { credentialPaths: LOCAL_PI_CREDENTIAL_PATHS, render: unsupported, sandboxReadiness: unsupported },
    installHint: LOCAL_PI_INSTALL_HINTS[local.server],
    signInArgs: null,
    probe: (run) => localProbe(run, local, deps.request ?? fetch),
    async ask(run, input) {
      try {
        const answer = await askLocal(run, local, input, deps);
        const { usage } = answer;
        return { ...answer, spent: { newInput: usage.input + usage.cacheWrite, cachedInput: usage.cacheRead, output: usage.output } };
      } catch (error) {
        return { ok: false, error: `Local Pi (${id}): ${error instanceof LocalPiError ? error.message : "the request could not be started"}` };
      }
    },
  };
}
