import { describe, expect, it } from "vitest";
import { Refusal } from "../src/refusal.js";
import { codexLaunchArgs, codexParseLaunchArgs, codexResumeArgs } from "../src/runtimes/codex/argv.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import type { LaunchInput } from "../src/runtimes/types.js";

/** A session's command lines on Codex (klyro-sh/klyro#630), against written-out ones. */

const ID = "klyro-0123456789abcdef";
const CONVERSATION = "01990000-0000-7000-8000-00000000000a";
const BARE: LaunchInput = { name: "klyro-worker-o-r-12", model: null, effort: null, settingsFile: "/s/sessions/klyro-worker-o-r-12/settings.json", pluginDir: null, appendSystemPrompt: null, confined: false };
const FULL: LaunchInput = { ...BARE, model: "gpt-x", effort: "xhigh", appendSystemPrompt: 'Say "hi".\nThen \\ stop\x7f' };

/** What every session gets, after the command. */
const FIXED = [
  "--no-daemon",
  "--no-alt-screen",
  "--ask-for-approval", "never",
  "--profile", "klyro-0123456789abcdef",
  "-c", 'default_permissions="klyro-0123456789abcdef"',
  "-c", "features.network_proxy=true",
  "-c", 'web_search="disabled"',
  "-c", "agents.enabled=false",
  "-c", 'approvals_reviewer="user"',
  "-c", "check_for_update_on_startup=false",
  "-c", "allow_login_shell=false",
  "-c", "features.unified_exec_tty=false",
  "-c", "features.view_image=false",
  "-c", "features.image_generation=false",
  "-c", "features.apps=false",
  "-c", "features.plugins=false",
  "-c", "features.browser_use=false",
  "-c", "features.computer_use=false",
  "-c", "features.in_app_browser=false",
  "-c", "features.memories=false",
  "-c", "features.multi_agent_v2=false",
  "-c", "features.guardian_approval=false",
  "-c", "features.goals=false",
  "-c", "features.sleep_tool=false",
  "-c", "tools.experimental_request_user_input.enabled=false",
];
const MARKER = String.raw`shell_environment_policy.set.KLYRO_LAUNCH="{\"session\":\"klyro-worker-o-r-12\",\"settings\":\"/s/sessions/klyro-worker-o-r-12/settings.json\"}"`;

describe("the command line", () => {
  it("of a worker with a model, an effort and instructions", () => {
    expect(codexLaunchArgs("/opt/codex", FULL, { id: ID })).toEqual([
      "/opt/codex", ...FIXED,
      "--model", "gpt-x",
      "-c", 'model_reasoning_effort="xhigh"',
      "-c", String.raw`developer_instructions="Say \"hi\".\nThen \\ stop\u007f"`,
      "-c", MARKER,
    ]);
  });

  it("of a worker with none of them", () => {
    expect(codexLaunchArgs("codex", BARE, { id: ID })).toEqual(["codex", ...FIXED, "-c", MARKER]);
    expect(() => codexLaunchArgs("codex", { ...BARE, confined: true }, { id: ID })).toThrow("track-author");
  });

  it("of a resume, with every switch again", () => {
    expect(codexResumeArgs(codexLaunchArgs("codex", BARE, { id: ID }), CONVERSATION)).toEqual(["codex", "resume", ...FIXED, "-c", MARKER, CONVERSATION]);
  });

  it("differs between two launches only in the profile's name, the same in both places", () => {
    const [a, b] = [codexLaunchArgs("codex", FULL), codexLaunchArgs("codex", FULL)];
    const idOf = (argv: readonly string[]) => argv[argv.indexOf("--profile") + 1] ?? "";
    for (const argv of [a, b]) {
      expect(idOf(argv)).toMatch(/^klyro-[0-9a-f]{16}$/);
      expect(argv).toContain(`default_permissions="${idOf(argv)}"`);
    }
    expect(idOf(a)).not.toBe(idOf(b));
    expect(a.map((arg) => arg.replaceAll(idOf(a), idOf(b)))).toEqual(b);
  });
});

describe("parseLaunchArgs", () => {
  const built = codexLaunchArgs("codex", FULL, { id: ID });
  const at = (arg: string) => (built.includes(arg) ? built.indexOf(arg) : expect.fail(`no ${arg}`));
  const replaced = (from: string, to: string) => built.with(at(from), to);
  const OTHER = "klyro-fedcba9876543210";
  const marker = (json: string) => replaced(MARKER, `shell_environment_policy.set.KLYRO_LAUNCH=${JSON.stringify(json)}`);

  it("gives back what the line was built from, and another program as it is", () => {
    const read = { ...FULL, options: {} };
    expect(codexParseLaunchArgs(built)).toEqual({ ...read, program: "codex" });
    expect(codexParseLaunchArgs(built.with(0, "/bin/other"))).toEqual({ ...read, program: "/bin/other" });
  });

  it.each<[string, readonly string[]]>([
    ["a switch left out", built.toSpliced(at("--no-daemon"), 1)],
    ["a setting left out", built.toSpliced(at("features.apps=false") - 1, 2)],
    ["one added", built.toSpliced(at("--model"), 0, "-c", "features.apps=true")],
    ["one added at the end", [...built, "--search"]],
    ["two swapped", replaced("features.apps=false", "features.plugins=false").with(at("features.plugins=false"), "features.apps=false")],
    ["on-request for never", replaced("never", "on-request")],
    ["the web search on", replaced('web_search="disabled"', 'web_search="live"')],
    ["another name in --profile", replaced(ID, OTHER)],
    ["another name in default_permissions", replaced(`default_permissions="${ID}"`, `default_permissions="${OTHER}"`)],
    ["a name of another form", built.map((arg) => arg.replaceAll(ID, "x"))],
    ["a marker that is no JSON", marker("{")],
    ["a marker with an extra key", marker(JSON.stringify({ session: BARE.name, settings: BARE.settingsFile, more: "x" }))],
    ["a marker that is no TOML string", replaced(MARKER, "shell_environment_policy.set.KLYRO_LAUNCH=x")],
    ["an effort that is no TOML string", replaced('model_reasoning_effort="xhigh"', "model_reasoning_effort=xhigh")],
    ["no marker", built.slice(0, -2)],
    ["nothing", []],
  ])("refuses a command line with %s", (_what, argv) => {
    expect(argv).not.toEqual(built);
    expect(codexParseLaunchArgs(argv)).toBeUndefined();
  });
});

describe("resumeArgs", () => {
  const built = codexLaunchArgs("codex", BARE, { id: ID });
  it.each(["--last", "", "x", `${CONVERSATION} `, `${CONVERSATION}\n`])("throws for the id %j", (id) => {
    expect(() => codexResumeArgs(built, id)).toThrow("has no valid id");
  });

  it("throws for a command line Klyro did not build", () => {
    for (const argv of [[], ["codex"], built.with(4, "on-request")]) expect(() => codexResumeArgs(argv, CONVERSATION)).toThrow("Klyro did not build this Codex command line");
  });
});

/** A runtime with a local model (klyro-sh/klyro#1071). */
describe("with a local model", () => {
  const LOCAL = { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.6:35b", contextTokens: 65_536 };
  const BLOCK = [
    "--model", "qwen3.6:35b",
    "-c", 'model_provider="klyro-local"',
    "-c", 'model_providers.klyro-local.name="Klyro local model"',
    "-c", 'model_providers.klyro-local.base_url="http://127.0.0.1:11434/v1"',
    "-c", 'model_providers.klyro-local.wire_api="responses"',
    "-c", "model_providers.klyro-local.requires_openai_auth=false",
    "-c", "model_context_window=65536",
    "-c", "analytics.enabled=false",
    "-c", "feedback.enabled=false",
    "-c", "features.statsig_gates=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
  ];
  const EFFORT: LaunchInput = { ...BARE, effort: "high" };
  const runtime = (localModel?: typeof LOCAL) => codexRuntime("desk", { command: "codex", ...(localModel ? { localModel } : {}) });
  const built = codexLaunchArgs("codex", EFFORT, { id: ID, local: LOCAL });
  const at = (arg: string) => (built.includes(arg) ? built.indexOf(arg) : expect.fail(`no ${arg}`));
  const replaced = (from: string, to: string) => built.with(at(from), to);

  it.each([["without an effort", BARE, []], ["with one", EFFORT, ["-c", 'model_reasoning_effort="high"']]] as const)("the line %s holds the block, each setting once, and parses back", (_what, input, effort) => {
    const argv = codexLaunchArgs("codex", input, { id: ID, local: LOCAL });
    expect(argv).toEqual(["codex", ...FIXED, ...BLOCK, ...effort, "-c", MARKER]);
    const keys = argv.filter((_arg, i) => argv[i - 1] === "-c").map((arg) => arg.slice(0, arg.indexOf("=")));
    expect(new Set(keys).size).toBe(keys.length);
    expect(argv.filter((arg) => arg === "--model")).toHaveLength(1);
    expect(codexParseLaunchArgs(argv)).toEqual({ ...input, program: "codex", model: null, options: { baseUrl: LOCAL.baseUrl, model: LOCAL.model, contextTokens: "65536" } });
  });

  it("the runtime builds that line, and says the same three values", () => {
    const argv = runtime(LOCAL).launchArgs(EFFORT);
    expect(argv.slice(1 + FIXED.length)).toEqual([...BLOCK, "-c", 'model_reasoning_effort="high"', "-c", MARKER]);
    expect(runtime(LOCAL).launchOptions()).toEqual({ baseUrl: LOCAL.baseUrl, model: LOCAL.model, contextTokens: "65536" });
    expect(runtime().parseLaunchArgs(argv)?.options).toEqual(runtime(LOCAL).launchOptions());
    expect(runtime().launchOptions()).toEqual({});
  });

  it.each([{ baseUrl: "http://[::1]:8080/v1" }, { model: "tiny" }, { contextTokens: 16_384 }])("a line with %j parses and gives it", (change) => {
    const local = { ...LOCAL, ...change };
    expect(codexParseLaunchArgs(codexLaunchArgs("codex", BARE, { id: ID, local }))?.options).toEqual({ baseUrl: local.baseUrl, model: local.model, contextTokens: String(local.contextTokens) });
  });

  const SETTINGS = BLOCK.filter((arg) => arg !== "-c" && arg !== "--model" && arg !== LOCAL.model);
  it.each<[string, readonly string[]]>([
    ["another host", replaced(`model_providers.klyro-local.base_url="${LOCAL.baseUrl}"`, 'model_providers.klyro-local.base_url="http://models.example:11434/v1"')],
    ["a -cloud model", replaced(LOCAL.model, "qwen-cloud")],
    ["a :cloud model", replaced(LOCAL.model, "qwen:cloud")],
    ["too small a context", replaced("model_context_window=65536", "model_context_window=1")],
    ["a context written another way", replaced("model_context_window=65536", "model_context_window=65536.0")],
    ["no model", built.toSpliced(at("--model"), 2)],
    ["a second --model", built.toSpliced(at("--model") + 2, 0, "--model", "gpt-x")],
    ["a second --model at the end", [...built, "--model", "gpt-x"]],
    ["the effort before the block", built.toSpliced(at('model_reasoning_effort="high"') - 1, 2).toSpliced(at("--model"), 0, "-c", 'model_reasoning_effort="high"')],
    ...SETTINGS.flatMap((entry, i): [string, readonly string[]][] => {
      const next = SETTINGS[(i + 1) % SETTINGS.length] ?? "";
      return [
        [`no ${entry}`, built.toSpliced(at(entry) - 1, 2)],
        [`${entry} twice`, built.toSpliced(at(entry) + 1, 0, "-c", entry)],
        [`${entry} and ${next} swapped`, replaced(entry, next).with(at(next), entry)],
      ];
    }),
  ])("refuses a command line with %s", (_what, argv) => {
    expect(argv).not.toEqual(built);
    expect(codexParseLaunchArgs(argv)).toBeUndefined();
    expect(() => codexResumeArgs(argv, CONVERSATION)).toThrow("Klyro did not build this Codex command line");
  });

  it("a resume keeps the block, in the same order", () => {
    expect(codexResumeArgs(built, CONVERSATION)).toEqual(["codex", "resume", ...FIXED, ...BLOCK, "-c", 'model_reasoning_effort="high"', "-c", MARKER, CONVERSATION]);
  });

  it("an input that names a model throws, the configured one too", () => {
    for (const model of ["gpt-x", LOCAL.model]) expect(() => runtime(LOCAL).launchArgs({ ...BARE, model })).toThrow(new Refusal(`This runtime runs only its configured model, ${LOCAL.model}. Clear the model set for the role, then start the session again`));
  });
});
