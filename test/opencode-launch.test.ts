import { describe, expect, it } from "vitest";
import { openCodeLaunch, openCodeTools, type OpenCodeLaunchInput } from "../src/runtimes/opencode/launch.js";

const BASE = "/state/opencode/run-1";
const FOLDER = "/work/repo";
const RIPGREP = "/opt/tools/rg";
const RELAY_PATH = "/made-up_Token1/v1";
const PASSWORD = "made-up-word";

const INPUT: OpenCodeLaunchInput = {
  base: BASE,
  port: 4101,
  password: PASSWORD,
  relay: { port: 4102, basePath: RELAY_PATH },
  api: "anthropic",
  model: "model-5.1",
  system: "You review one diff.",
  read: null,
};
const READ = { folder: FOLDER, ripgrep: RIPGREP };

const DENY_ALL = { action: "*", resource: "*", effect: "deny" };
const READ_RULES = [
  DENY_ALL,
  { action: "read", resource: "/work/repo", effect: "allow" },
  { action: "read", resource: "/work/repo/*", effect: "allow" },
  { action: "external_directory", resource: "/work/repo/*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
];

const expectedConfig = (packageName: string, permissions: readonly unknown[]) => ({
  model: "klyro/model-5.1",
  default_agent: "klyro",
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
    { action: "provider.use", resource: "klyro", effect: "allow" },
    { action: "skill.use", resource: "*", effect: "deny" },
    { action: "mcp.use", resource: "*", effect: "deny" },
    { action: "websearch.use", resource: "*", effect: "deny" },
  ],
  providers: {
    klyro: {
      name: "Klyro",
      package: packageName,
      settings: { baseURL: "http://127.0.0.1:4102/made-up_Token1/v1", apiKey: "none" },
      models: {
        "model-5.1": {
          modelID: "model-5.1",
          name: "model-5.1",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 200000, output: 32000 },
        },
      },
    },
  },
  agents: {
    title: { disabled: true },
    klyro: { mode: "primary", system: "You review one diff.", permissions },
  },
});

const EXPECTED_ENV = {
  HOME: `${BASE}/home`,
  XDG_DATA_HOME: `${BASE}/data`,
  XDG_CACHE_HOME: `${BASE}/cache`,
  XDG_CONFIG_HOME: `${BASE}/config`,
  XDG_STATE_HOME: `${BASE}/state`,
  TMPDIR: `${BASE}/tmp`,
  PATH: "/usr/bin:/bin",
  OPENCODE_CONFIG: `${BASE}/opencode.json`,
  OPENCODE_PASSWORD: PASSWORD,
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  OPENCODE_FILEWATCHER_DISABLE: "1",
  OPENCODE_DISABLE_FFF: "1",
};

interface AgentConfig { readonly system: string; readonly permissions: readonly { readonly action: string; readonly resource: string; readonly effect: string }[] }
const agentOf = (content: string) => (JSON.parse(content) as { agents: { klyro: AgentConfig } }).agents.klyro;

describe("what OpenCode is started with", () => {
  it.each([
    { api: "anthropic", read: null, packageName: "@opencode/ai/providers/anthropic-compatible" },
    { api: "anthropic", read: READ, packageName: "@opencode/ai/providers/anthropic-compatible" },
    { api: "openai", read: null, packageName: "@opencode/ai/providers/openai/responses" },
    { api: "openai", read: READ, packageName: "@opencode/ai/providers/openai/responses" },
  ] as const)("is exactly the config, environment and arguments for $api with read $read", ({ api, read, packageName }) => {
    const launch = openCodeLaunch({ ...INPUT, api, read });
    expect(launch.configFile.path).toBe(`${BASE}/opencode.json`);
    expect(JSON.parse(launch.configFile.content)).toStrictEqual(expectedConfig(packageName, read === null ? [DENY_ALL] : READ_RULES));
    expect(launch.env).toStrictEqual(read === null ? EXPECTED_ENV : { ...EXPECTED_ENV, OPENCODE_RIPGREP_PATH: RIPGREP });
    expect(launch.serveArgs).toStrictEqual(["serve", "--hostname", "127.0.0.1", "--port", "4101"]);
    expect(launch.runArgs).toStrictEqual([
      "run", "--server", "http://127.0.0.1:4101", "--format", "json", "--agent", "klyro", "--model", "klyro/model-5.1", "--title", "klyro",
    ]);
    expect(launch.folders).toStrictEqual(["home", "data", "cache", "config", "state", "tmp", "start"].map((name) => `${BASE}/${name}`));
    expect(launch.startFolder).toBe(`${BASE}/start`);
  });

  it("denies every action first, and allows nothing without a folder to read", () => {
    expect(agentOf(openCodeLaunch({ ...INPUT, read: READ }).configFile.content).permissions[0]).toStrictEqual(DENY_ALL);
    const { permissions } = agentOf(openCodeLaunch(INPUT).configFile.content);
    expect(permissions[0]).toStrictEqual(DENY_ALL);
    expect(permissions.filter((rule) => rule.effect !== "deny")).toEqual([]);
  });

  it.each([null, READ])("names exactly the tools its rules allow with read %j", (read) => {
    const { permissions } = agentOf(openCodeLaunch({ ...INPUT, read }).configFile.content);
    // A permission of its own that no tool is named after.
    const allowed = permissions.filter((rule) => rule.effect === "allow" && rule.action !== "external_directory").map((rule) => rule.action);
    expect([...openCodeTools(read)].sort()).toEqual([...new Set(allowed)].sort());
  });

  it("leaves no variable or file in the config's text for OpenCode to replace, and changes no character", () => {
    const system = 'Say "hi" {env:HOME}\n{file:/etc/passwd} { \\{env:A} {{file:b}} {';
    const folder = "/work/{env:HOME}";
    const { content } = openCodeLaunch({ ...INPUT, system, read: { folder, ripgrep: RIPGREP } }).configFile;
    expect(content).not.toContain("{env:");
    expect(content).not.toContain("{file:");
    expect(agentOf(content).system).toBe(system);
    expect(agentOf(content).permissions.slice(1, 4).map((rule) => rule.resource)).toEqual([folder, `${folder}/*`, `${folder}/*`]);
  });

  it("holds the password only in the environment, the relay's path only in the config file, and none of them or the system prompt in an argument", () => {
    const { configFile, env, serveArgs, runArgs } = openCodeLaunch({ ...INPUT, read: READ });
    const args = [...serveArgs, ...runArgs].join("\n");
    expect(Object.entries(env).filter(([, value]) => value.includes(PASSWORD)).map(([name]) => name)).toEqual(["OPENCODE_PASSWORD"]);
    expect(configFile.content).not.toContain(PASSWORD);
    expect(configFile.content).toContain(RELAY_PATH);
    expect(JSON.stringify(env)).not.toContain(RELAY_PATH);
    for (const value of [PASSWORD, RELAY_PATH, INPUT.system]) expect(args).not.toContain(value);
  });
});

describe("an input OpenCode cannot be started with", () => {
  const withFolder = (folder: string): Partial<OpenCodeLaunchInput> => ({ read: { folder, ripgrep: RIPGREP } });
  const withRipgrep = (ripgrep: string): Partial<OpenCodeLaunchInput> => ({ read: { folder: FOLDER, ripgrep } });
  const withPath = (basePath: string): Partial<OpenCodeLaunchInput> => ({ relay: { port: 4102, basePath } });
  const withRelayPort = (port: number): Partial<OpenCodeLaunchInput> => ({ relay: { port, basePath: RELAY_PATH } });
  const error = (change: Partial<OpenCodeLaunchInput>): string => {
    try {
      openCodeLaunch({ ...INPUT, ...change });
    } catch (thrown) {
      return (thrown as Error).message;
    }
    return "did not throw";
  };

  const notPlain = ["", "state/run", "./run", "//", "/.", "/repo/..", "/repo/", "/a//b", "/a/./b", "/a/../b"];
  it.each(notPlain)("refuses the path %j as base, folder and ripgrep", (path) => {
    expect(error({ base: path })).toMatch(/^OpenCode: base must be an absolute path/);
    expect(error(withFolder(path))).toMatch(/^OpenCode: read\.folder must be an absolute path/);
    expect(error(withRipgrep(path))).toMatch(/^OpenCode: read\.ripgrep must be an absolute path/);
  });

  it("refuses the root folder", () => {
    expect(error(withFolder("/"))).toBe("OpenCode: read.folder must not be the root folder");
  });

  it.each(["*", "?", "\\", "\n", "\r", "\0"])("refuses a folder with %j in its name", (char) => {
    expect(error(withFolder(`/work/a${char}b`))).toMatch(/^OpenCode: read\.folder must not hold/);
  });

  it.each([
    ["the same folder", BASE],
    ["a folder in base", `${BASE}/repo`],
    ["a base in folder", "/state"],
  ])("refuses %s", (_, folder) => {
    expect(error(withFolder(folder))).toBe("OpenCode: read.folder and base must not lie in each other");
  });

  it("takes a folder beside base whose name only starts the same", () => {
    expect(error(withFolder(`${BASE}0`))).toBe("did not throw");
  });

  it.each([0, -1, 65_536, 80.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses the port %s", (port) => {
    expect(error({ port })).toMatch(/^OpenCode: port must be a whole number/);
    expect(error(withRelayPort(port))).toMatch(/^OpenCode: relay\.port must be a whole number/);
  });

  it("takes the ports 1 and 65535, and refuses two equal ones", () => {
    expect(error({ port: 1, ...withRelayPort(65_535) })).toBe("did not throw");
    expect(error(withRelayPort(INPUT.port))).toBe("OpenCode: port and relay.port must differ");
  });

  it("refuses an empty password", () => {
    expect(error({ password: "" })).toBe("OpenCode: password must not be empty");
  });

  it.each(["", "/v1", "//v1", "/a/v1/x", "/a/b/v1", "/a/v1/", "a/v1", "/a/v2", "/a.b/v1", "/a/v1\n"])("refuses the relay's path %j", (basePath) => {
    expect(error(withPath(basePath))).toMatch(/^OpenCode: relay\.basePath must have the form/);
  });

  it.each(["", "a/b", "a#high", "-a", ".a", "a b", "a\n", "{env:A}"])("refuses the model %j", (model) => {
    expect(error({ model })).toMatch(/^OpenCode: model must start with/);
  });

  it.each<[string, Partial<OpenCodeLaunchInput>]>([
    ["base", { base: "/zebra-value/" }],
    ["read.folder", withFolder("/zebra-value/")],
    ["read.folder", withFolder("/zebra-value*")],
    ["read.folder", { base: "/zebra-value/run", ...withFolder("/zebra-value") }],
    ["read.ripgrep", withRipgrep("zebra-value/rg")],
    ["relay.basePath", withPath("/zebra-value/v2")],
    ["model", { model: "zebra-value/x" }],
  ])("names %s and not its value", (field, change) => {
    expect(error(change)).toContain(`OpenCode: ${field} `);
    expect(error(change)).not.toContain("zebra");
  });
});
