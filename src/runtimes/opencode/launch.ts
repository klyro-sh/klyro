import { isAbsolute, join, resolve } from "node:path";
import { isInside } from "../../paths-inside.js";
import { PROVIDER_MODEL as MODEL } from "../../patterns.js";

/** On purpose: the pattern is in src/patterns.ts for the Settings page, and what is built on this file takes it from here. */
export { MODEL };

/**
 * What OpenCode is started with: its config file, its environment and its two
 * command lines. Written from the source of OpenCode v2.6.7; no real OpenCode
 * has run it. ./run.ts uses it.
 */

export interface OpenCodeLaunchInput {
  /** An absolute folder of this run alone. */
  readonly base: string;
  /** The port of OpenCode's own server. */
  readonly port: number;
  /** That server's password, made for this run. */
  readonly password: string;
  /** Where the key relay listens, and its path, `/<token>/v1`. */
  readonly relay: { readonly port: number; readonly basePath: string };
  readonly api: "anthropic" | "openai";
  /** The model's id at that API. */
  readonly model: string;
  /** The system prompt. */
  readonly system: string;
  /** Null for an answer without tools, or the folder the model may read and the program file `rg`. */
  readonly read: { readonly folder: string; readonly ripgrep: string } | null;
}

export interface OpenCodeLaunch {
  /** The folders to make, each directly in `base`: home, data, cache, config, state, tmp and start. */
  readonly folders: readonly string[];
  /** The empty folder both programs start in, the last of `folders`. */
  readonly startFolder: string;
  readonly configFile: { readonly path: string; readonly content: string };
  /** The whole environment of both programs. */
  readonly env: Readonly<Record<string, string>>;
  /** The server's arguments, without the program itself. */
  readonly serveArgs: readonly string[];
  /** The arguments of the run that asks it, without the program itself. The prompt goes to its standard input. */
  readonly runArgs: readonly string[];
}

const PACKAGES: Readonly<Record<OpenCodeLaunchInput["api"], string>> = {
  anthropic: "@opencode/ai/providers/anthropic-compatible",
  openai: "@opencode/ai/providers/openai/responses",
};

/** The provider's and the agent's id. Under the id `openai` OpenCode would use a WebSocket, which the relay does not serve. */
const ID = "klyro";

/**
 * The size of every model in the config, since OpenCode is told of no other
 * model list. The relay allows no more than these output tokens for one
 * request. A model with a smaller context fails a prompt that is too long, and
 * the run then has no answer.
 */
const CONTEXT_TOKENS = 200_000;
const OUTPUT_TOKENS = 32_000;

/** The tools a run with a folder to read may use. */
const READ_TOOLS = ["read", "glob", "grep"] as const;

/** `*` and `?` are wildcards in a rule, a backslash becomes `/`, and OpenCode has no way to escape them. */
const UNSAFE_IN_RULE = /[*?\\\n\r\0]/;
const BASE_PATH = /^\/[A-Za-z0-9_-]+\/v1$/;

/**
 * What to start `opencode serve` and `opencode run` with for one prompt. It
 * touches no file and starts nothing. The caller must:
 *
 * - pass real paths, with links resolved, since OpenCode compares paths as text;
 * - make `folders` with mode 0700, and write `configFile` with mode 0600, since
 *   it holds the relay's token;
 * - start both programs in `startFolder`, with `env` and nothing of its own.
 *
 * It throws for an input it cannot use. The text names the field and never its
 * value.
 */
export function openCodeLaunch(input: OpenCodeLaunchInput): OpenCodeLaunch {
  checkInput(input);
  const { base, port, password, model, read } = input;
  // In the order of `folders`.
  const folders = {
    home: join(base, "home"),
    data: join(base, "data"),
    cache: join(base, "cache"),
    config: join(base, "config"),
    state: join(base, "state"),
    tmp: join(base, "tmp"),
    start: join(base, "start"),
  };
  const configPath = join(base, "opencode.json");
  return {
    folders: Object.values(folders),
    startFolder: folders.start,
    configFile: { path: configPath, content: configText(input) },
    env: {
      HOME: folders.home,
      XDG_DATA_HOME: folders.data,
      XDG_CACHE_HOME: folders.cache,
      XDG_CONFIG_HOME: folders.config,
      XDG_STATE_HOME: folders.state,
      TMPDIR: folders.tmp,
      PATH: "/usr/bin:/bin",
      OPENCODE_CONFIG: configPath,
      OPENCODE_PASSWORD: password,
      // OpenCode takes an `rg` it finds on PATH first.
      ...(read === null ? {} : { OPENCODE_RIPGREP_PATH: read.ripgrep }),
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_FILEWATCHER_DISABLE: "1",
      OPENCODE_DISABLE_FFF: "1",
    },
    serveArgs: ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    // --title stops a second call to a model that would name the session. --auto would allow what the rules do not.
    runArgs: ["run", "--server", `http://127.0.0.1:${port}`, "--format", "json", "--agent", ID, "--model", `${ID}/${model}`, "--title", ID],
  };
}

/** The tools the config of a run with this `read` allows: what to give `openCodeReply` in ./events.ts. */
export function openCodeTools(read: OpenCodeLaunchInput["read"]): readonly string[] {
  return read === null ? [] : READ_TOOLS;
}

function checkInput({ base, port, password, relay, model, read }: OpenCodeLaunchInput): void {
  checkPath("base", base);
  if (read !== null) {
    checkPath("read.folder", read.folder);
    checkPath("read.ripgrep", read.ripgrep);
    if (read.folder === "/") throw new Error("OpenCode: read.folder must not be the root folder");
    if (UNSAFE_IN_RULE.test(read.folder)) throw new Error("OpenCode: read.folder must not hold *, ?, a backslash, a line break or a NUL");
    if (isInside(base, read.folder) || isInside(read.folder, base)) throw new Error("OpenCode: read.folder and base must not lie in each other");
  }
  checkPort("port", port);
  checkPort("relay.port", relay.port);
  if (port === relay.port) throw new Error("OpenCode: port and relay.port must differ");
  if (password === "") throw new Error("OpenCode: password must not be empty");
  if (!BASE_PATH.test(relay.basePath)) throw new Error("OpenCode: relay.basePath must have the form /<token>/v1");
  if (!MODEL.test(model)) throw new Error("OpenCode: model must start with a letter or digit and hold only letters, digits, dots, underscores and hyphens");
}

function checkPath(field: string, value: string): void {
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw new Error(`OpenCode: ${field} must be an absolute path without //, a . or .. part or a slash at the end`);
  }
}

function checkPort(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new Error(`OpenCode: ${field} must be a whole number from 1 to 65535`);
}

/**
 * The config file's text. OpenCode replaces `{env:NAME}` and `{file:path}`
 * anywhere in it before it reads the JSON, so their brace is written as
 * `\u007b`, which JSON reads as the same character. Both can only stand inside
 * a JSON string here: outside one, a quote or a line break follows a brace.
 */
function configText(input: OpenCodeLaunchInput): string {
  return JSON.stringify(configOf(input), null, 2).replace(/\{(?=env:|file:)/g, "\\u007b");
}

function configOf({ relay, api, model, system, read }: OpenCodeLaunchInput) {
  return {
    model: `${ID}/${model}`,
    default_agent: ID,
    update: "disable",
    share: "disabled",
    snapshots: false,
    automations: false,
    formatter: false,
    lsp: false,
    warming: false,
    websearch: false,
    compaction: { auto: false, background: false },
    mcp: {},
    skills: [],
    instructions: [],
    plugins: ["-opencode.provider.ollama", "-opencode.provider.lmstudio", "-opencode.provider.vllm"],
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: ID, effect: "allow" },
      { action: "skill.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "websearch.use", resource: "*", effect: "deny" },
    ],
    providers: {
      [ID]: {
        name: "Klyro",
        package: PACKAGES[api],
        // The real key is with the relay.
        settings: { baseURL: `http://127.0.0.1:${relay.port}${relay.basePath}`, apiKey: "none" },
        models: {
          [model]: {
            modelID: model,
            name: model,
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
          },
        },
      },
    },
    agents: {
      title: { disabled: true },
      [ID]: { mode: "primary", system, permissions: permissionsFor(read) },
    },
  };
}

/**
 * The agent's rules. The last one that matches wins, and a tool denied for
 * everything is not offered to the model. They stand in the agent and not at
 * the top: OpenCode drops a top-level entry it cannot read with only a log
 * line, which would leave the rest open, while a bad rule in an agent drops
 * the whole agent, and the run ends because `--agent` finds none.
 */
function permissionsFor(read: OpenCodeLaunchInput["read"]) {
  const allow = (action: (typeof READ_TOOLS)[number] | "external_directory", resource: string) => ({ action, resource, effect: "allow" });
  const denyAll = { action: "*", resource: "*", effect: "deny" };
  if (read === null) return [denyAll];
  const inside = `${read.folder}/*`;
  return [
    denyAll,
    allow("read", read.folder),
    allow("read", inside),
    allow("external_directory", inside),
    // Matched against the search pattern, not a path: external_directory holds the folder they may search.
    allow("glob", "*"),
    allow("grep", "*"),
  ];
}
