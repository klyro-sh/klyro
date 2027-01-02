/**
 * A runtime that is not Claude Code: made-up formats for every adapter of
 * `AgentRuntime`, written from src/runtimes/types.ts alone, so passing
 * test/runtime-contract.ts shows which of its cases another runtime can meet.
 * It lives only under test/; no config can name it. From src/ it imports types
 * only. test/fake-runtime.test.ts runs the contract on it.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { KnownRuntime } from "../src/runtimes/index.js";
import type {
  AskInput,
  AskResult,
  DenyRule,
  HookAdapter,
  HookEvent,
  LaunchInput,
  McpAddress,
  ParsedLaunch,
  RuntimeCapability,
  RuntimeProbe,
  RuntimeSecurity,
  ScreenReader,
  TranscriptSource,
  UsageLine,
} from "../src/runtimes/types.js";
import type { RuntimeWorld } from "./runtime-contract.js";

const COMMAND = "fake-agent";

/** What the fake declares unless `lacks` takes it away. */
const CAPABILITIES: readonly RuntimeCapability[] = ["file-deny-rules", "pre-tool-hook", "os-sandbox", "resume", "transcripts-with-usage"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");
const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).sort().join() === [...keys].sort().join();

/** The JSON value of a text, or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The string after `<word> ` in output such as `REPLY "hi"`; undefined for any other output. */
function wordAndString(word: string, output: unknown): string | undefined {
  if (typeof output !== "string" || !output.startsWith(`${word} `)) return undefined;
  const value = parseJson(output.slice(word.length + 1));
  return typeof value === "string" ? value : undefined;
}

// Command lines: `fake-agent run|ask key=value … [continue <id>] [say=<prompt>]`.

/** The settings a command line may hold, in the order the fake writes them. */
const KEYS = ["name", "confined", "model", "effort", "settings", "plugin", "rules"] as const;
type Key = (typeof KEYS)[number];
const SAY = "say=";
const CONTINUE = "continue";

interface CommandLine {
  readonly verb: "run" | "ask";
  readonly settings: ReadonlyMap<Key, string>;
  readonly continues?: string;
  readonly say?: string;
}

function settingArgs(settings: Readonly<Partial<Record<Key, string | null>>>): string[] {
  return KEYS.flatMap((key) => {
    const value = settings[key] ?? null;
    return value === null ? [] : [`${key}=${value}`];
  });
}

/** Reads a whole command line as the CLI would; undefined for one it would refuse. */
function readCommandLine(argv: unknown): CommandLine | undefined {
  if (!isStrings(argv)) return undefined;
  const [program, verb, ...args] = argv;
  if (program !== COMMAND || (verb !== "run" && verb !== "ask")) return undefined;
  const settings = new Map<Key, string>();
  let last = -1;
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === CONTINUE || arg.startsWith(SAY)) break;
    const split = arg.indexOf("=");
    const index = split < 0 ? -1 : KEYS.findIndex((k) => k === arg.slice(0, split));
    const key = KEYS[index];
    // Settings come in one order, so an unknown, repeated or misplaced key is refused.
    if (key === undefined || index <= last) return undefined;
    last = index;
    settings.set(key, arg.slice(split + 1));
  }
  const rest = args.slice(i);
  let continues: string | undefined;
  if (rest[0] === CONTINUE) {
    continues = rest[1];
    if (continues === undefined) return undefined;
    rest.splice(0, 2);
  }
  const say = rest.shift();
  if (rest.length > 0 || say?.startsWith(SAY) === false) return undefined;
  return { verb, settings, ...(continues !== undefined ? { continues } : {}), ...(say !== undefined ? { say: say.slice(SAY.length) } : {}) };
}

const launchArgs = (input: LaunchInput): string[] => [
  COMMAND,
  "run",
  ...settingArgs({
    name: input.name,
    confined: input.confined ? "yes" : null,
    model: input.model,
    effort: input.effort,
    settings: input.settingsFile,
    plugin: input.pluginDir,
    rules: input.appendSystemPrompt,
  }),
];

function parseLaunchArgs(argv: readonly string[]): ParsedLaunch | undefined {
  const line = readCommandLine(argv);
  if (line === undefined || line.verb !== "run" || line.continues !== undefined || line.say !== undefined) return undefined;
  const name = line.settings.get("name");
  if (name === undefined) return undefined;
  const setting = (key: Key) => line.settings.get(key) ?? null;
  const confined = setting("confined");
  if (confined !== null && confined !== "yes") return undefined;
  return {
    program: COMMAND,
    name,
    model: setting("model"),
    effort: setting("effort"),
    settingsFile: setting("settings"),
    pluginDir: setting("plugin"),
    appendSystemPrompt: setting("rules"),
    confined: confined !== null,
    options: {},
  };
}

const promptArgs = (prompt: string): string[] => [`${SAY}${prompt}`];

async function ask(run: Parameters<KnownRuntime["ask"]>[0], { prompt, model, env, timeoutMs }: AskInput): Promise<AskResult> {
  const { code, stdout, stderr } = await run(COMMAND, ["ask", ...settingArgs({ model }), ...promptArgs(prompt)], { env: { ...env }, timeoutMs });
  if (code !== 0) return { ok: false, error: `${COMMAND} exited with code ${code}: ${stderr.trimEnd().split("\n").at(-1) ?? ""}` };
  const reply = wordAndString("REPLY", stdout);
  return reply === undefined ? { ok: false, error: `${COMMAND} exited with code 0 and printed no reply` } : { ok: true, reply };
}

// Hooks: one JSON object in, `NO "<reason>"` or `NOTE "<context>"` out.

type Act = "exec" | "open" | "write" | "say" | "end";
interface FakeCall {
  readonly act: Act;
  readonly with: Readonly<Record<string, string>>;
  readonly at: string;
}

/** What each hook call of the fake says; `at` is the working directory. */
export interface FakeHookInputs {
  readonly "guard-bash": { readonly line: string; readonly at: string };
  readonly "guard-file": { readonly act: "open" | "write"; readonly path: string; readonly at: string };
  readonly prompt: { readonly text: string; readonly at: string };
  readonly stop: { readonly at: string };
}

const HOOK_CALLS: { readonly [H in keyof FakeHookInputs]: (input: FakeHookInputs[H]) => FakeCall } = {
  "guard-bash": ({ line, at }) => ({ act: "exec", with: { line }, at }),
  "guard-file": ({ act, path, at }) => ({ act, with: { path }, at }),
  prompt: ({ text, at }) => ({ act: "say", with: { text }, at }),
  stop: ({ at }) => ({ act: "end", with: {}, at }),
};

/** The text the fake writes to a hook's stdin. */
export function fakeHookInput<H extends keyof FakeHookInputs>(hook: H, input: FakeHookInputs[H]): string {
  return JSON.stringify(HOOK_CALLS[hook](input));
}

/** A hook call's parts; every one missing when the text is not a call of one of `acts`. */
function readCall(stdin: string, acts: readonly Act[]): { act?: Act; with: Record<string, unknown>; cwd?: string } {
  const call = parseJson(stdin);
  const act = isRecord(call) ? acts.find((a) => a === call.act) : undefined;
  if (!isRecord(call) || act === undefined) return { with: {} };
  return { act, with: isRecord(call.with) ? call.with : {}, ...(typeof call.at === "string" ? { cwd: call.at } : {}) };
}

const HOOKS: HookAdapter = {
  event(hook, stdin): HookEvent | undefined {
    switch (hook) {
      case "guard-bash": {
        const { with: input, cwd } = readCall(stdin, ["exec"]);
        // The fake has no way to ask for a command outside its sandbox.
        return { kind: "tool-call", tool: "shell", command: typeof input.line === "string" ? input.line : "", outsideSandbox: false, ...(cwd !== undefined ? { cwd } : {}) };
      }
      case "guard-file": {
        const { act, with: input, cwd } = readCall(stdin, ["open", "write"]);
        return {
          kind: "tool-call",
          tool: act === "write" ? "write" : "read",
          ...(typeof input.path === "string" ? { path: input.path } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        };
      }
      case "prompt": {
        const { text } = readCall(stdin, ["say"]).with;
        return { kind: "prompt", text: typeof text === "string" ? text : "" };
      }
      case "stop":
        return { kind: "stop" };
      default:
        return undefined;
    }
  },
  reply(_hook, reply) {
    if (reply.kind === "deny") return `NO ${JSON.stringify(reply.reason)}`;
    return reply.kind === "context" ? `NOTE ${JSON.stringify(reply.text)}` : "";
  },
};

// Screen: plain text; the last line is the input box, `fake… working`, or a menu's last option.

const BOX = "fake>";
const WORKING = "fake… working";
const MENU = "choose:";

/** The bottom of a screen: what its input box holds, undefined without one, and the options of the menu it ends in. */
function readScreen(screen: string): { last: string; box?: string; options: number[]; menuInBox: boolean } {
  const lines = screen.trimEnd().split("\n");
  const last = lines.at(-1) ?? "";
  const box = last === BOX ? "" : last.startsWith(`${BOX} `) ? last.slice(BOX.length + 1) : undefined;
  const above = box === "?" ? lines.slice(0, -1) : lines;
  const options: number[] = [];
  let row = above.length - 1;
  for (; row >= 0; row -= 1) {
    const option = /^\[(\d+)\] /.exec(above[row] ?? "")?.[1];
    if (option === undefined) break;
    options.unshift(Number(option));
  }
  const menu = above[row] === MENU ? options : [];
  return { last, ...(box !== undefined ? { box } : {}), options: menu, menuInBox: box === "?" && menu.length > 0 };
}

const SCREEN: ScreenReader = {
  state: (screen) => (readScreen(screen).options.length > 0 ? "menu" : "running"),
  menuOptions: (screen) => readScreen(screen).options,
  typedText(screen) {
    const { last, box, options, menuInBox } = readScreen(screen);
    if (menuInBox || box === "") return undefined;
    if (box !== undefined) return box;
    // A working turn and a menu draw no box. On any other screen the reader cannot tell, so it says something is typed.
    return last === WORKING || options.length > 0 ? undefined : "(no input box found)";
  },
  boxFound: (screen) => readScreen(screen).box !== undefined,
  boxShowsMenu: (screen) => readScreen(screen).menuInBox,
  peek: (screen) => screen,
  permissionPrompt: () => false,
  usageLimit: () => false,
  compactAsk: () => false,
  statusLine: (line) => line.trim() === WORKING,
  trust: {
    read: () => [{ check: "d", text: `(d) ${COMMAND} has no folder-trust prompt` }],
    option: "(no option that trusts)",
    noOption: "(no option that refuses)",
    startsOn: "no",
    projectConfig: [],
    keys: { toTrust: "Down", confirm: "Enter" },
  },
};

// Settings: `{ forbid, cage, shun }`.

/** The fake's sandbox: the hosts it reaches, the folders it writes, the commands outside it, and whether a session must have it. */
export interface FakeCage {
  readonly hosts: readonly string[];
  readonly write: readonly string[];
  readonly outside: readonly string[];
  readonly must: boolean;
}

export interface FakeSettings {
  readonly forbid: readonly DenyRule[];
  readonly cage: FakeCage | null;
  /** The MCP addresses a session does not load: `here:<port>`, or `under <domain> <path>`. */
  readonly shun: readonly string[];
}

const shunned = (address: McpAddress) => (address.kind === "localhost" ? `here:${address.port}` : `under ${address.domain} ${address.path}`);

/** Reads one entry of `shun` back; undefined for any other text. */
function shunnedAddress(text: string): McpAddress | undefined {
  const port = /^here:(\d+)$/.exec(text)?.[1];
  if (port !== undefined) return { kind: "localhost", port: Number(port) };
  const [, domain, path] = /^under (\S+) (\/\S+)$/.exec(text) ?? [];
  return domain !== undefined && path !== undefined ? { kind: "domain", domain, path } : undefined;
}

function isForbidden(rule: unknown): rule is DenyRule {
  if (!isRecord(rule)) return false;
  if (rule.kind === "command") return hasOnlyKeys(rule, ["kind", "pattern"]) && typeof rule.pattern === "string";
  if (rule.kind === "reach") return hasOnlyKeys(rule, ["kind", "what"]) && (rule.what === "web" || rule.what === "connectors");
  return (rule.kind === "read" || rule.kind === "edit") && hasOnlyKeys(rule, ["kind", "path"]) && typeof rule.path === "string";
}

function isCage(cage: unknown): cage is FakeCage {
  return (
    isRecord(cage) && hasOnlyKeys(cage, ["hosts", "write", "outside", "must"]) && isStrings(cage.hosts) && isStrings(cage.write) && isStrings(cage.outside) && typeof cage.must === "boolean"
  );
}

/** Reads a settings file's text; throws on anything but the fake's own settings. */
export function readFakeSettings(text: string): FakeSettings {
  const settings = parseJson(text);
  if (!isRecord(settings) || !hasOnlyKeys(settings, ["forbid", "cage", "shun"])) throw new Error(`not ${COMMAND} settings: expected { forbid, cage, shun }`);
  const { forbid, cage, shun } = settings;
  if (!Array.isArray(forbid) || !forbid.every(isForbidden)) throw new Error(`not ${COMMAND} settings: bad forbid`);
  if (cage !== null && !isCage(cage)) throw new Error(`not ${COMMAND} settings: bad cage`);
  if (!isStrings(shun) || shun.some((text) => shunnedAddress(text) === undefined)) throw new Error(`not ${COMMAND} settings: bad shun`);
  return { forbid, cage, shun };
}

/** A rule with its own keys alone. */
function forbidden(rule: DenyRule): DenyRule {
  if (rule.kind === "command") return { kind: rule.kind, pattern: rule.pattern };
  return rule.kind === "reach" ? { kind: rule.kind, what: rule.what } : { kind: rule.kind, path: rule.path };
}

const SECURITY: RuntimeSecurity = {
  credentialPaths: [],
  render({ rules, sandbox, ownMcpAddresses }) {
    if (sandbox !== null && rules === null) throw new Error(`${COMMAND}: a sandbox needs its deny rules`);
    if (sandbox?.egressPort !== undefined) throw new Error(`${COMMAND}: its cage has no way to a proxy`);
    const cage: FakeCage | null =
      sandbox === null ? null : { hosts: sandbox.allowedHosts, write: sandbox.writable, outside: sandbox.outsideCommands, must: sandbox.failIfUnavailable };
    const forbid = (rules ?? []).map(forbidden);
    return { forbid, cage, shun: ownMcpAddresses.map(shunned) };
  },
  sandboxReadiness: async () => ({ ok: true, detail: `${COMMAND} brings its own sandbox` }),
};

// Transcripts: `<home>/fake-agent/<folder>/<id>.log`, a header line and one line per reply.

const LOG = ".log";
const logFolder = (path: string) => encodeURIComponent(path);

/** The JSON objects of a log, one per line that holds one. */
function logLines(text: string): { line: string; entry: Record<string, unknown> }[] {
  return text.split("\n").flatMap((line) => {
    const entry = parseJson(line);
    return isRecord(entry) ? [{ line, entry }] : [];
  });
}

const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

function usageLine({ line, entry }: { line: string; entry: Record<string, unknown> }): UsageLine {
  const { cwd, when, reply, spent } = entry;
  return {
    length: line.length,
    ...(typeof when === "number" && Number.isFinite(when) ? { at: when } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
    ...(typeof reply === "string" ? { messageId: reply } : {}),
    ...(typeof reply === "string" && isRecord(spent) ? { usage: { input: count(spent.took), cacheCreation: 0, cacheRead: 0, output: count(spent.gave) } } : {}),
  };
}

function transcripts(_env: unknown, home: string): TranscriptSource {
  const location = join(home, COMMAND);
  const list: TranscriptSource["list"] = async (folder, onError) => {
    try {
      const names = (await readdir(join(location, folder))).filter((name) => name.endsWith(LOG)).sort();
      return names.map((name) => ({ file: join(location, folder, name), session: basename(name, LOG), helper: false }));
    } catch (error) {
      onError?.(error);
      return [];
    }
  };
  return {
    location,
    async folders() {
      try {
        const entries = await readdir(location, { withFileTypes: true });
        return { names: entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name) };
      } catch (error) {
        return { unavailable: `${location} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})` };
      }
    },
    folderOf: logFolder,
    list,
    usageLines: (text) => logLines(text).map(usageLine),
    helperType: async () => undefined,
    async lastWorkAt(path) {
      const text = await readFile(path, "utf8").catch(() => "");
      return logLines(text).map(usageLine).findLast((line) => line.at !== undefined)?.at;
    },
    async writtenAfter(paths, since) {
      const files = (await Promise.all(paths.map((path) => list(logFolder(path))))).flat();
      const times = await Promise.all(files.map(({ file }) => stat(file).then((s) => s.mtimeMs, () => 0)));
      return times.some((time) => time > since);
    },
    async conversation(path, cwd) {
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined) return { fail: "its transcript cannot be read" };
      const header = parseJson(text.split("\n")[0] ?? "");
      if (!isRecord(header) || typeof header.id !== "string" || header.id !== basename(path, LOG)) return { fail: `its transcript is not a ${COMMAND} log` };
      return header.cwd === cwd ? { id: header.id } : { fail: "its transcript belongs to another folder" };
    },
  };
}

/** `fake-agent about` prints `build=1.2.3`; the fake has no sign-in. */
async function probe(run: Parameters<KnownRuntime["probe"]>[0]): Promise<RuntimeProbe> {
  const { code, stdout } = await run(COMMAND, ["about"], { timeoutMs: 10_000 });
  const version = (code === 0 ? /^build=(\d+\.\d+\.\d+)$/.exec(stdout.trim())?.[1] : undefined) ?? null;
  return { installed: code !== 127, version, requirement: null, versionOk: version === null ? null : true, signedIn: null };
}

/** The fake runtime under `id`, without the capabilities `lacks` names and the members that go with them. */
export function fakeRuntime({ id = "fake", lacks = [] }: { readonly id?: string; readonly lacks?: readonly RuntimeCapability[] } = {}): KnownRuntime {
  const capabilities = new Set(CAPABILITIES.filter((capability) => !lacks.includes(capability)));
  return {
    id,
    // `KnownRuntime` has no kind for a fake, so this one borrows the kind
    // `claude-code` with its two settings, and uses none of them.
    kind: "claude-code",
    permissionMode: null,
    plugin: false,
    capabilities,
    command: COMMAND,
    displayName: "Fake Agent",
    catalog: { models: ["small", "large"], acceptsOtherModels: false, effortLevels: [] },
    launchArgs,
    promptArgs,
    parseLaunchArgs,
    ...(capabilities.has("resume") ? { resumeArgs: (argv: readonly string[], conversationId: string) => [...argv, CONTINUE, conversationId] } : {}),
    launchOptions: () => ({}),
    ask,
    hooks: HOOKS,
    screen: SCREEN,
    delivery: {
      rulesAppendix: null,
      plan: async () => ({ pluginDir: null, generated: false }),
      prepare: async () => ({ pluginDir: null }),
    },
    ...(capabilities.has("transcripts-with-usage") ? { transcripts } : {}),
    security: SECURITY,
    installHint: "nowhere: it exists only in Klyro's tests",
    signInArgs: [],
    probe,
  };
}

const MARKER = "fakegarbagemarker";

/** The settings a runtime rendered, or undefined when they are not the fake's; never throws. */
function renderedSettings(settings: Record<string, unknown>): FakeSettings | undefined {
  try {
    return readFakeSettings(JSON.stringify(settings));
  } catch {
    return undefined;
  }
}

/** The fake's formats as the contract suite reads them. */
export function fakeWorld(runtime: KnownRuntime): RuntimeWorld {
  const at = "/w";
  const menu = `Pick one\n${MENU}\n[1] Yes\n[2] No`;
  return {
    runtime,
    id: runtime.id,
    promptOf: (argv) => readCommandLine(argv)?.say,
    hooks: {
      samples: [
        { hook: "guard-bash", stdin: fakeHookInput("guard-bash", { line: "ls", at }), event: { kind: "tool-call", tool: "shell", command: "ls", outsideSandbox: false, cwd: at } },
        { hook: "guard-file", stdin: fakeHookInput("guard-file", { act: "open", path: "/w/a", at }), event: { kind: "tool-call", tool: "read", path: "/w/a", cwd: at } },
        { hook: "guard-file", stdin: fakeHookInput("guard-file", { act: "write", path: "/w/a", at }), event: { kind: "tool-call", tool: "write", path: "/w/a", cwd: at } },
        { hook: "prompt", stdin: fakeHookInput("prompt", { text: "hi", at }), event: { kind: "prompt", text: "hi" } },
        { hook: "stop", stdin: fakeHookInput("stop", { at }), event: { kind: "stop" } },
      ],
      guardHooks: runtime.capabilities.has("pre-tool-hook") ? ["guard-bash", "guard-file"] : [],
      denied: (output) => wordAndString("NO", output),
    },
    screens: {
      typed: `All done.\n${BOX} fix the test`,
      empty: `All done.\n${BOX} `,
      menu: { screen: menu, options: [1, 2] },
      boxMenu: `${menu}\n${BOX} ?`,
      running: `Reading files.\n${WORKING}`,
      hidden: null,
      trust: null,
    },
    answer: (reply) => ({ code: 0, stdout: `REPLY ${JSON.stringify(reply)}\n`, stderr: "" }),
    probe: {
      ready: async (_program, args) => (args.join(" ") === "about" ? { code: 0, stdout: "build=1.2.3\n", stderr: "" } : { code: 2, stdout: "", stderr: "unknown command\n" }),
      signedOut: null,
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    security: {
      denies(settings, rule) {
        const text = JSON.stringify(forbidden(rule));
        return renderedSettings(settings)?.forbid.some((r) => JSON.stringify(forbidden(r)) === text) ?? false;
      },
      sandbox(settings) {
        const cage = renderedSettings(settings)?.cage ?? null;
        return cage === null ? null : { hosts: cage.hosts, writable: cage.write, outside: cage.outside, failIfUnavailable: cage.must };
      },
      ownMcpAddresses: (settings) => (renderedSettings(settings)?.shun ?? []).flatMap((text) => shunnedAddress(text) ?? []),
    },
    ...(runtime.capabilities.has("transcripts-with-usage")
      ? {
          transcripts: {
            async write(home, cwd, { input, output }) {
              const id = "fake-session-1";
              const path = join(home, COMMAND, logFolder(cwd), `${id}${LOG}`);
              const lines = [
                { id, cwd },
                { reply: "r1", when: Date.UTC(2026, 11, 10), spent: { took: input, gave: output } },
              ];
              await mkdir(dirname(path), { recursive: true });
              await writeFile(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
              return { env: {}, path, id };
            },
          },
        }
      : {}),
  };
}
