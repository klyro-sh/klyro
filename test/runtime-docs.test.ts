import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig, setConfigValue } from "../src/config.js";
import { unwrap } from "../src/markdown-lines.js";
import { CLAUDE_CODE_DEFAULTS, PERMISSION_MODES } from "../src/runtimes/claude-code/index.js";
import { CLAUDE_INSTALL_HINT, CLAUDE_SIGN_IN_ARGS } from "../src/runtimes/claude-code/probe.js";
import { MIN_CLAUDE_VERSION } from "../src/runtimes/claude-code/sandbox.js";
import { roleRefusal } from "../src/runtimes/capabilities.js";
import { helperRuntime, READ_ONLY_HELPERS, routedHelpers } from "../src/runtimes/catalog.js";
import { NO_REAL_CODEX } from "../src/runtimes/codex/preview.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { blindPickRuntime, resolveRuntime, roleRuntime, RUNTIME_CAPABILITIES, RUNTIME_KINDS } from "../src/runtimes/index.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { RUNTIME_CASES } from "./runtime-contract.js";

/**
 * Keeps docs/runtimes.md, docs/runtimes/claude-code.md and
 * docs/runtimes/mixing.md true: the paths, links, names, values and commands
 * they give, and the README's links. Each check returns its problems, so a
 * case can show that it fails on a wrong text. Whether the prose is right is
 * a reviewer's job.
 */

const ROOT = join(import.meta.dirname, "..");
const GUIDE = "docs/runtimes.md";
const CLAUDE_PAGE = "docs/runtimes/claude-code.md";
const MIXING_PAGE = "docs/runtimes/mixing.md";
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const guide = read(GUIDE);
const claudePage = read(CLAUDE_PAGE);
const mixingPage = read(MIXING_PAGE);

const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm;
const withoutFences = (text: string) => text.replace(FENCE, "");
/** The whole tokens in backticks, outside code blocks. */
const tokens = (text: string) => [...withoutFences(text).matchAll(/`([^`\n]+)`/g)].map((match) => match[1] ?? "");
/** The target of each `[text](target)`, outside code blocks. */
const links = (text: string) => [...withoutFences(text).matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? "");
const missingTokens = (text: string, names: readonly string[]) => {
  const found = new Set(tokens(text));
  return names.filter((name) => !found.has(name));
};

const isPath = (token: string) => !token.includes("<") && (/^(src|test|docs|plugin|changes)\//.test(token) || /^[^/\s]+\.md$/.test(token));

function pathProblems(text: string): string[] {
  const paths = tokens(text).filter(isPath);
  return paths.length === 0 ? ["no path"] : paths.filter((path) => !existsSync(join(ROOT, path)));
}

/** The anchors GitHub gives a page's headings. */
function anchors(text: string): Set<string> {
  const found = new Set<string>();
  for (const [, heading = ""] of withoutFences(text).matchAll(/^#{1,6} +(.+?) *$/gm)) {
    const slug = heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    let anchor = slug;
    for (let n = 1; found.has(anchor); n += 1) anchor = `${slug}-${n}`;
    found.add(anchor);
  }
  return found;
}

/** The links of `page` that lead nowhere; each relative one is resolved from the page's own folder. */
function linkProblems(page: string, text: string): string[] {
  const all = links(text);
  if (all.length === 0) return ["no link"];
  return all.filter((link) => {
    if (/^https?:\/\//.test(link)) return false;
    const [path = "", anchor] = link.split("#");
    const target = path === "" ? page : join(dirname(page), path);
    if (!existsSync(join(ROOT, target))) return true;
    if (anchor === undefined) return false;
    return !target.endsWith(".md") || !anchors(target === page ? text : read(target)).has(anchor);
  });
}

/** Every place a new kind is added, by the name the guide gives it, and its file. The help has no name of its own, so it goes by its path. */
const REGISTRATION: Readonly<Record<string, string>> = {
  RUNTIME_KINDS: "src/runtimes/choices.ts",
  RUNTIME_PROGRAMS: "web/src/views/settings/validate.ts",
  RUNTIMES: "src/runtimes/index.ts",
  KnownRuntime: "src/runtimes/index.ts",
  INHERITED_ENV_BY_KIND: "src/runtimes/index.ts",
  RUNTIME_CATALOGS: "src/runtimes/catalog.ts",
  RUNTIME_CAPABILITY_SETS: "src/runtimes/catalog.ts",
  CREDENTIALS_BY_KIND: "src/runtimes/credentials.ts",
  ENV_CREDENTIALS_BY_KIND: "src/runtimes/credentials.ts",
  runtimeEntry: "src/config.ts",
  RuntimeEntry: "src/config.ts",
  runtimeEntries: "src/config.ts",
  CREDENTIAL_SEGMENT: "src/plugin/hooks.ts",
  PASSED_ENV: "src/platform/index.ts",
  PASSED_ON: "src/install.ts",
  "src/web/shared-settings-help.ts": "src/web/shared-settings-help.ts",
  KLYRO_EXTRAS: "src/pipeline/sensitive-paths.ts",
};
const GUIDE_NAMES = [...RUNTIME_CAPABILITIES, ...Object.keys(REGISTRATION), ...RUNTIME_CASES.map((c) => c.name)];

/** An import or export from src/runtimes/claude-code/, static or `import(…)`. */
const CLAUDE_IMPORT = /\b(?:from|import)\s*\(?\s*["'][^"'\n]*\/runtimes\/claude-code\/[^"'\n]*["']/;
const withoutCommentLines = (text: string) => text.split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");

/** The files of `files` outside src/runtimes/ that import from src/runtimes/claude-code/. */
function claudeImporters(files: Readonly<Record<string, string>>): string[] {
  return Object.entries(files)
    .filter(([path, text]) => !path.startsWith("src/runtimes/") && CLAUDE_IMPORT.test(withoutCommentLines(text)))
    .map(([path]) => path)
    .sort();
}

/** Every TypeScript file under src/, by its path in the repo, with its text. */
function sources(): Record<string, string> {
  const files = readdirSync(join(ROOT, "src"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name));
  return Object.fromEntries(
    files.map((entry) => {
      const path = relative(ROOT, join(entry.parentPath, entry.name)).split(sep).join("/");
      return [path, read(path)];
    }),
  );
}

const SEAM_HEADING = "## Not behind the interface yet";

/** What the section on Claude-only code leaves out. */
function seamProblems(text: string, importers: readonly string[]): string[] {
  const section = text.split(/^(?=## )/m).find((part) => part.startsWith(`${SEAM_HEADING}\n`));
  if (section === undefined) return ["no section"];
  return missingTokens(section, ["pre-tool-hook", "guard-bash", "guard-file", "src/runtimes/default-screen.ts", "src/pipeline/trust.ts", ...importers]);
}

const kindProblems = (kinds: readonly string[]) => kinds.map((kind) => `docs/runtimes/${kind}.md`).filter((path) => !existsSync(join(ROOT, path)));

/** The page's one JSON example. */
function example(text: string): string {
  const blocks = [...text.matchAll(FENCE)].filter(([, language]) => language === "json").map(([, , code = ""]) => code);
  return blocks.length === 1 ? (blocks[0] ?? "") : expect.fail(`the page has ${blocks.length} JSON examples, not one`);
}

/** Every key in a JSON value, at any depth. */
function keysOf(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

/** Why the example does not bind one session role and the blind pick to a second `claude-code` runtime that sets only its command. */
function exampleProblems(text: string): string[] {
  const json = example(text);
  const problems = keysOf(JSON.parse(json))
    .filter((key) => key === "plugin" || key === "permissionMode")
    .map((key) => `sets ${key}`);
  const config = parseConfig(JSON.parse(json));
  const second = Object.keys(config.runtimes).find((id) => id !== "claude-code");
  if (second === undefined) return [...problems, "no second runtime"];
  const entry = config.runtimes[second];
  if (entry?.command === undefined || !isAbsolute(entry.command)) problems.push("no absolute command");
  if (resolveRuntime(config, second).kind !== "claude-code") problems.push("another kind");
  const bound = (["manager", "worker", "triage"] as const).filter((role) => roleRuntime(config, role) === second);
  if (bound.length !== 1) problems.push(`${bound.length} session roles on the second runtime`);
  if (blindPickRuntime(config) !== second) problems.push("the blind pick is not on the second runtime");
  return problems;
}

/** Why the mix's example does not put each role, helper and the blind pick where the page says, or a role may not start there. */
function mixProblems(text: string): string[] {
  const config = parseConfig(JSON.parse(example(text)));
  const problems: string[] = [];
  const check = (what: string, found: string, wanted: string) => {
    if (found !== wanted) problems.push(`${what} on ${found}, not ${wanted}`);
  };
  for (const [role, wanted] of [["manager", "claude-code"], ["worker", "desk"], ["triage", "claude-code"]] as const) {
    const id = roleRuntime(config, role);
    check(role, id, wanted);
    const refusal = roleRefusal(role, resolveRuntime(config, id), config);
    if (refusal !== undefined) problems.push(refusal);
  }
  check("blind pick", blindPickRuntime(config), "claude-code");
  check("the manager's routed helpers", routedHelpers(config, "manager").join(", "), "klyro-brief-reviewer");
  const wanted = { "klyro-brief-reviewer": "cx", "klyro-code-reviewer": "claude-code", "klyro-premise-checker": "desk", "klyro-security-reviewer": "claude-code" };
  for (const name of READ_ONLY_HELPERS) check(`the worker's ${name}`, helperRuntime(config, name, "worker"), wanted[name]);
  return problems;
}

const STEPS_HEADING = "## Set it up";
const GO_BACK_HEADING = "## Go back";

/** The page's part under a `##` heading. */
const part = (text: string, heading: string): string =>
  text.split(/^(?=## )/m).find((section) => section.startsWith(`${heading}\n`)) ?? expect.fail(`the page has no part "${heading}"`);

/** Each `klyro config set <key> <value>` of a text, in order, with the shell quotes off the value. */
const configCommands = (text: string): (readonly [key: string, value: string])[] =>
  [...text.matchAll(/klyro config set ([^\s`]+) (?:'([^'\n]*)'|([^\s`']+))/g)].map(([, key = "", quoted, plain = ""]) => [key, quoted ?? plain] as const);

type Raw = Parameters<typeof setConfigValue>[0];
/** `raw` after the commands, one by one, as the CLI applies them. */
const applied = (raw: Raw, commands: ReturnType<typeof configCommands>): Raw => commands.reduce((config, [key, value]) => setConfigValue(config, key, value), raw);

const MIX_BINDINGS = ["klyro-brief-reviewer", "klyro-code-reviewer", "klyro-security-reviewer"].map((name) => `sessions.agentRuntimes.${name}`);

/** What the commands of the steps do wrong; throws when one of them is refused. */
function stepsProblems(text: string): string[] {
  const commands = configCommands(part(text, STEPS_HEADING));
  const result = parseConfig(applied({}, commands));
  const wanted = parseConfig(JSON.parse(example(text)));
  const problems: string[] = [];
  if (commands.map(([key]) => key).join() !== ["sessions.manager.model", "runtimes.cx", ...MIX_BINDINGS].join()) problems.push("other commands");
  const same = (what: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`another ${what}`);
  };
  same("manager's model", result.sessions.manager.model, wanted.sessions.manager.model);
  same("runtimes.cx", result.runtimes.cx, wanted.runtimes.cx);
  same("sessions.agentRuntimes", result.sessions.agentRuntimes, wanted.sessions.agentRuntimes);
  return problems;
}

/** What the commands of "Go back" and the wait before them do wrong; throws when one of them is refused. */
function goBackProblems(text: string): string[] {
  const section = part(text, GO_BACK_HEADING);
  const commands = configCommands(section);
  const config = parseConfig(applied(JSON.parse(example(text)) as Raw, commands));
  const problems: string[] = [];
  const keys = ["sessions.worker.runtime", "sessions.worker.allowPreviewRuntime", ...MIX_BINDINGS, "runtimes.desk", "runtimes.cx"];
  if (commands.map(([key]) => key).join() !== keys.join()) problems.push("other commands");
  if (roleRuntime(config, "worker") !== "claude-code") problems.push("the worker is not on claude-code");
  if (config.sessions.worker.allowPreviewRuntime) problems.push("the preview switch is on");
  if (Object.values(config.sessions.agentRuntimes).some((id) => id !== null)) problems.push("a helper is still bound");
  if (["cx", "desk"].some((id) => Object.hasOwn(config.runtimes, id))) problems.push("a runtime is left");
  const before = section.slice(0, section.indexOf("klyro config set"));
  if (!/\bpause the tracks\b[^.]*\bwait until `klyro session list`[^.]*`desk`/i.test(before)) problems.push("no wait for the workers on desk");
  return problems;
}

/** The sentences a reader must meet before the first command, by what each is about. */
const WARNINGS: Readonly<Record<string, RegExp>> = {
  preview: /\*\*[^*]*\bworker\b[^*]*\bpreview\b[^*]*\bnobody has tried\b[^*]*\*\*/,
  providers: /[^.]*\bprovider receives the briefs and the code\b[^.]*\./,
  hooks: /Klyro's hooks were never tried on a real Codex\./,
};

/** The warnings that do not stand before the page's first `klyro config set`. */
function warningProblems(text: string): string[] {
  const first = text.indexOf("klyro config set");
  if (first === -1) return ["no command"];
  return Object.entries(WARNINGS).filter(([, warning]) => !warning.test(text.slice(0, first))).map(([name]) => name);
}

/** Whether `text`, from `page` or a part of it, links to the page on mixing. */
const linksToMixing = (page: string, text = read(page)): boolean => links(text).some((link) => join(dirname(page), link.split("#")[0] ?? "") === MIXING_PAGE);

const VERSION = MIN_CLAUDE_VERSION.join(".");
const INSTALL_LINK = /https:\S+/.exec(CLAUDE_INSTALL_HINT)?.[0] ?? "no link in CLAUDE_INSTALL_HINT";
const SIGN_IN = [CLAUDE_CODE_DEFAULTS.command, ...CLAUDE_SIGN_IN_ARGS].join(" ");

/** The start of each setting's row in the Settings table: its name and its default. */
const DEFAULT_ROWS = Object.entries(CLAUDE_CODE_DEFAULTS).map(([setting, value]) => `| \`${setting}\` | \`${String(value)}\` |`);

/** The settings whose row is missing or gives another default than the source. */
const defaultProblems = (text: string) => DEFAULT_ROWS.filter((row) => !text.split("\n").some((line) => line.startsWith(row)));

/** The values from the source and the warnings that Claude Code's page leaves out. */
function claudePageProblems(text: string): string[] {
  return [...missingTokens(text, [VERSION, SIGN_IN, '"plugin": false', ...PERMISSION_MODES]), ...(links(text).includes(INSTALL_LINK) ? [] : [INSTALL_LINK])];
}

/** `text` with every `from` replaced; fails when it holds none, so a wrong text differs from the page. */
function change(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replaceAll(from, to);
}

describe.each([
  [GUIDE, guide],
  [CLAUDE_PAGE, claudePage],
  [MIXING_PAGE, mixingPage],
])("%s", (page, text) => {
  it("names only paths that exist", () => {
    expect(pathProblems(text)).toEqual([]);
  });

  it("links only to files and headings that exist", () => {
    expect(linkProblems(page, text)).toEqual([]);
  });
});

describe("README.md", () => {
  it("links only to files and headings that exist", () => {
    expect(linkProblems("README.md", read("README.md"))).toEqual([]);
  });

  it("fails on a wrong anchor and a missing file", () => {
    const text = change(change(read("README.md"), "(SPEC.md#providers)", "(SPEC.md#gone)"), "(docs/providers.md)", "(docs/gone.md)");
    expect([...new Set(linkProblems("README.md", text))]).toEqual(["docs/gone.md", "SPEC.md#gone"]);
  });
});

describe("the path check", () => {
  it("fails on a file, a folder and a top-level page that do not exist, and on a page without a path", () => {
    expect(pathProblems("`src/config.ts` `src/gone.ts` `test/gone/` `GONE.md` `SPEC.md`")).toEqual(["src/gone.ts", "test/gone/", "GONE.md"]);
    expect(pathProblems("src/config.ts and `klyro doctor`")).toEqual(["no path"]);
  });

  it("passes files, folders and a path with a placeholder", () => {
    expect(pathProblems("`src/config.ts` `src/runtimes/` `docs/runtimes/<kind>.md`")).toEqual([]);
  });
});

describe("the link check", () => {
  it("fails on a missing file, a missing heading and a path from another folder, and on a page without a link", () => {
    const text = "# Top\n[a](gone.md) [b](#gone) [c](../SPEC.md#gone) [d](docs/providers.md) [e](../src/config.ts#top)";
    expect(linkProblems(GUIDE, text)).toEqual(["gone.md", "#gone", "../SPEC.md#gone", "docs/providers.md", "../src/config.ts#top"]);
    expect(linkProblems(CLAUDE_PAGE, "[a](../SPEC.md)")).toEqual(["../SPEC.md"]);
    expect(linkProblems(GUIDE, "none")).toEqual(["no link"]);
  });

  it("passes headings as GitHub links them, and skips http and https", () => {
    const text = '# Top\n## It\'s "a" `b_c`, d\n## Top\n[a](#its-a-b_c-d) [b](#top-1) [c](../SPEC.md#ai-runtime) [d](https://x.example/#y) [e](http://x.example)';
    expect(linkProblems(GUIDE, text)).toEqual([]);
  });

  it("reads no heading from a code block", () => {
    expect(linkProblems(GUIDE, "```sh\n# comment\n```\n[a](#comment)")).toEqual(["#comment"]);
  });
});

describe("the names in docs/runtimes.md", () => {
  it("hold every capability, registration place and contract case", () => {
    expect(missingTokens(guide, GUIDE_NAMES)).toEqual([]);
  });

  it.each(GUIDE_NAMES)("fails without `%s`, also when only the prose or a longer token has it", (name) => {
    expect(missingTokens(change(guide, `\`${name}\``, `${name} \`${name} x\``), GUIDE_NAMES)).toEqual([name]);
  });

  it("are the names the source uses", () => {
    const stale = (names: Readonly<Record<string, string>>) =>
      Object.entries(names).filter(([name, path]) => name !== path && !new RegExp(`\\b(const|type|function) ${name}\\b`).test(read(path)));
    expect(stale(REGISTRATION)).toEqual([]);
    expect(stale({ RUNTIME_GONE: "src/config.ts" })).toHaveLength(1);
  });
});

describe('"Not behind the interface yet"', () => {
  const importers = claudeImporters(sources());

  it("names the rule's hooks and every Claude-only file", () => {
    expect(importers).toContain("src/plugin/hooks.ts");
    expect(seamProblems(guide, importers)).toEqual([]);
  });

  it("fails without the section, and on a name only another section holds", () => {
    expect(seamProblems(change(guide, SEAM_HEADING, "## Something else"), importers)).toEqual(["no section"]);
    for (const name of ["pre-tool-hook", "guard-bash", "guard-file", "src/runtimes/default-screen.ts", "src/pipeline/trust.ts", ...importers]) {
      expect(seamProblems(`${change(guide, `\`${name}\``, "it")}\n## Later\n\`${name}\`\n`, importers), name).toEqual([name]);
    }
  });

  it("fails on a new import from src/runtimes/claude-code/", () => {
    const files = {
      "src/new.ts": 'import {\n  X,\n} from "./runtimes/claude-code/hooks.js";',
      "src/a/lazy.ts": 'const x = await import("../runtimes/claude-code/hooks.js");',
      "src/a/again.ts": "export { X } from '../runtimes/claude-code/hooks.js';",
      "src/comment.ts": '// import { X } from "./runtimes/claude-code/hooks.js";\nconst source = "src/runtimes/claude-code/index.ts";',
      "src/registry.ts": 'import { X } from "./runtimes/index.js";',
      "src/runtimes/index.ts": 'import { X } from "../runtimes/claude-code/index.js";',
    };
    expect(claudeImporters(files)).toEqual(["src/a/again.ts", "src/a/lazy.ts", "src/new.ts"]);
    expect(seamProblems(guide, [...importers, "src/new.ts"])).toEqual(["src/new.ts"]);
  });
});

describe("the page of each kind", () => {
  it("exists", () => {
    expect(kindProblems(RUNTIME_KINDS)).toEqual([]);
  });

  it("is missed for a kind without one", () => {
    expect(kindProblems([...RUNTIME_KINDS, "made-up"])).toEqual(["docs/runtimes/made-up.md"]);
  });
});

describe("the JSON example in docs/runtimes/claude-code.md", () => {
  it("binds one session role and the blind pick to a second runtime, and leaves the guard and permissions alone", () => {
    expect(exampleProblems(claudePage)).toEqual([]);
  });

  it("fails when it sets plugin or permissionMode", () => {
    const kind = '"kind": "claude-code",';
    expect(exampleProblems(change(claudePage, kind, `${kind} "plugin": true,`))).toEqual(["sets plugin"]);
    expect(exampleProblems(change(claudePage, kind, `${kind} "permissionMode": null,`))).toEqual(["sets permissionMode"]);
  });

  it("fails when the role or the blind pick stays on claude-code, and on a relative command", () => {
    expect(exampleProblems(change(claudePage, '"runtime": "claude-second"', '"runtime": "claude-code"'))).toEqual(["0 session roles on the second runtime"]);
    expect(exampleProblems(change(claudePage, '"blindPickRuntime": "claude-second"', '"blindPickRuntime": null'))).toEqual(["the blind pick is not on the second runtime"]);
    expect(exampleProblems(change(claudePage, '"/path/to/second/claude"', '"claude"'))).toEqual(["no absolute command"]);
  });

  it("fails when the config does not load", () => {
    expect(() => exampleProblems(change(claudePage, '"runtime": "claude-second"', '"runtime": "gone"'))).toThrow(/unknown runtime "gone"/);
  });
});

describe("the values in docs/runtimes/claude-code.md", () => {
  it("are the source's, with every permission mode and the plugin warning", () => {
    expect(claudePageProblems(claudePage)).toEqual([]);
  });

  it.each([VERSION, SIGN_IN, '"plugin": false', ...PERMISSION_MODES])("fails without `%s`", (name) => {
    expect(claudePageProblems(change(claudePage, `\`${name}\``, "it"))).toEqual([name]);
  });

  it("give each setting the source's default", () => {
    expect(DEFAULT_ROWS).toHaveLength(3);
    expect(defaultProblems(claudePage)).toEqual([]);
  });

  it.each(DEFAULT_ROWS)("fails on another default than %s", (row) => {
    expect(defaultProblems(change(claudePage, row, row.replace(/`[^`]*` \|$/, "`other` |")))).toEqual([row]);
  });

  it("fails without the install link", () => {
    expect(claudePageProblems(change(claudePage, INSTALL_LINK, "https://docs.example/setup"))).toEqual([INSTALL_LINK]);
  });
});

describe("the JSON example in docs/runtimes/mixing.md", () => {
  it("puts each role, helper and the blind pick where the page says, and each role may start there", () => {
    expect(mixProblems(mixingPage)).toEqual([]);
  });

  it("fails without the worker's runtime, and with the preview switch off", () => {
    expect(mixProblems(change(mixingPage, '"runtime": "desk", ', ""))).toContain("worker on claude-code, not desk");
    expect(mixProblems(change(mixingPage, '"allowPreviewRuntime": true', '"allowPreviewRuntime": false'))).toEqual([expect.stringContaining("it is a preview")]);
  });

  it("fails with too little context for a worker, and on a runtime that is not there", () => {
    expect(mixProblems(change(mixingPage, '"contextTokens": 65536', '"contextTokens": 65535'))).toEqual([expect.stringContaining("contextTokens 65535")]);
    expect(() => mixProblems(change(mixingPage, '"klyro-brief-reviewer": "cx"', '"klyro-brief-reviewer": "gone"'))).toThrow(/unknown runtime "gone"/);
  });
});

describe("the commands in docs/runtimes/mixing.md", () => {
  it("make the manager's and the helpers' part of the example from an empty config", () => {
    expect(stepsProblems(mixingPage)).toEqual([]);
  });

  it("take the example back to Claude Code, after a wait for the workers that still run", () => {
    expect(goBackProblems(mixingPage)).toEqual([]);
  });

  it("fail on a misspelt key", () => {
    expect(() => stepsProblems(change(mixingPage, "set sessions.manager.model", "set sessions.manager.modell"))).toThrow(/is not a setting/);
    expect(() => goBackProblems(change(mixingPage, "set sessions.worker.runtime", "set sessions.worker.runtimes"))).toThrow(/is not a setting/);
  });

  it("fail when cx is removed before the helper on it is unbound", () => {
    const remove = "klyro config set runtimes.cx null\n";
    const unbind = "klyro config set sessions.agentRuntimes.klyro-brief-reviewer null\n";
    expect(() => goBackProblems(change(change(mixingPage, remove, ""), unbind, `${remove}${unbind}`))).toThrow(/runtimes\.cx: still in use/);
  });

  it("fail without the wait before the first of them, and with it after that one", () => {
    const wait = "First pause the tracks, so that no new worker starts, and wait until `klyro session list` shows no worker on `desk`.";
    expect(goBackProblems(change(mixingPage, wait, ""))).toEqual(["no wait for the workers on desk"]);
    expect(goBackProblems(`${change(mixingPage, wait, "")}\n${wait}\n`)).toEqual(["no wait for the workers on desk"]);
  });
});

describe("the warnings in docs/runtimes/mixing.md", () => {
  it("stand before the first command", () => {
    expect(warningProblems(mixingPage)).toEqual([]);
  });

  it.each(Object.entries(WARNINGS))("fail when the one on %s comes after it", (name, warning) => {
    const sentence = warning.exec(mixingPage)?.[0] ?? expect.fail("not on the page");
    expect(warningProblems(`${change(mixingPage, sentence, "")}\n${sentence}\n`)).toEqual([name]);
  });
});

it.each(["## Providers", "## Documentation"])("links to docs/runtimes/mixing.md from the README's part %s", (heading) => {
  expect(linksToMixing("README.md", part(read("README.md"), heading))).toBe(true);
});

it.each([CLAUDE_PAGE, "docs/runtimes/codex.md"])("links to docs/runtimes/mixing.md from %s", (page) => {
  expect(linksToMixing(page)).toBe(true);
});

it("quotes in SPEC.md why a worker on Codex is a preview as the runtime says it, and the settings help says the same", () => {
  const { workerPreview } = codexRuntime("cx", { command: "codex" });
  expect(workerPreview).toBe(`${NO_REAL_CODEX} or Klyro's hooks`);
  expect(unwrap(read("SPEC.md"))).toContain(`Only \`codex\` has the member, with \`${workerPreview}\``);
  expect(SETTINGS_HELP["sessions.worker.allowPreviewRuntime"]?.what).toContain(NO_REAL_CODEX);
});
