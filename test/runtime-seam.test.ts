import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The AI runtime seam (SPEC "AI runtime"): only src/runtimes/claude-code/
 * names Claude Code's `claude` command. Each later ticket that moves a file
 * behind the runtime deletes its line here.
 */
const ALLOWED = new Set([
  // Permanent: "claude" is the autoCompactPercent value for Claude Code's own threshold, not a command.
  "src/settings.ts",
]);

const OWN_FOLDER = "src/runtimes/claude-code/";

/** (a) a "claude" or 'claude' string literal. */
const LITERAL = /(["'])claude\1/;
/** (b) a string or template starting with `claude ` and a word or a flag, such as "claude mcp add" or `claude -p`. */
const COMMAND = /(["'`])claude +-{0,2}[A-Za-z]/;

/** A trimmed line that is a comment. */
const isComment = (line: string) => {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
};

/** The lines of `text` that name the `claude` command, as `<path>:<line>`, unless the file may. */
function seamHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER) || ALLOWED.has(path)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && (LITERAL.test(line) || COMMAND.test(line)) ? [`${path}:${i + 1}`] : []));
}

/** Claude Code's own session and one-shot flags, as quoted literals; only src/runtimes/claude-code/ names them. */
const FLAG = /(["'])--(append-system-prompt|plugin-dir|permission-mode|strict-mcp-config|disable-slash-commands|no-session-persistence|setting-sources|safe-mode)\1/;

/** The one flag Pi has under the same name, which src/runtimes/local-pi/ may quote too. */
const PI_SHARED_FLAG = /(["'])--append-system-prompt\1/g;

/** The non-comment lines of `text` that quote one of Claude Code's flags, as `<path>:<line>`, outside its own folder. */
function flagHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  const checked = path.startsWith("src/runtimes/local-pi/") ? text.replace(PI_SHARED_FLAG, "") : text;
  return checked.split("\n").flatMap((line, i) => (!isComment(line) && FLAG.test(line) ? [`${path}:${i + 1}`] : []));
}

const ROOT = join(import.meta.dirname, "..");

async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => (e.isDirectory() ? sources(join(dir, e.name)) : Promise.resolve(e.name.endsWith(".ts") ? [join(dir, e.name)] : []))));
  return nested.flat();
}

/**
 * Claude Code's own screen text (SPEC "AI runtime": read a session's state
 * from its screen, and answer the folder-trust prompt): its prompts, menus,
 * busy line, usage-limit and compaction texts, and its box glyphs, as a
 * case-sensitive substring of a non-comment line. The last four are the
 * glyphs U+276F and U+2500 and their escape texts as they appear in source.
 */
const SCREEN_STRINGS = [
  "esc to interrupt", "Do you want to", "Enter to confirm", "I trust this folder", "Do you trust the files",
  "Accessing workspace", "No, exit", "usage limit reached", "you've hit your", "limit will reset at",
  "until auto-compact", "context low", "run /compact", "needs your permission", 'Try "',
  "❯", "─", "\\u276f", "\\u2500",
];

/**
 * The only exemption: Codex words three of its own texts as Claude Code does,
 * so its screen reader may hold those.
 */
const SCREEN_EXEMPT: Readonly<Record<string, readonly string[]>> = {
  "src/runtimes/codex/screen.ts": ["Do you want to", "usage limit reached", "you've hit your"],
};

/** The non-comment lines of `text` that hold Claude Code's screen text, as `<path>:<line> <entry>`, unless the file may. */
function screenHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  const exempt = SCREEN_EXEMPT[path] ?? [];
  return text.split("\n").flatMap((line, i) =>
    isComment(line) ? [] : SCREEN_STRINGS.filter((s) => !exempt.includes(s) && line.includes(s)).map((s) => `${path}:${i + 1} ${s}`),
  );
}

/**
 * Claude Code's screen and folder-trust modules: outside src/runtimes/, code
 * reads a screen only through the session's runtime's `ScreenReader`
 * (`sessionScreen`, `DEFAULT_SCREEN_READER`). The hook adapter
 * (`claude-code/hooks.ts`, klyro-sh/klyro#258) has its own rules below.
 */
const SCREEN_MODULE = /from\s+["'][^"']*runtimes\/claude-code\/(screen|trust-prompt)\.js["']/;

/** The lines of `text` that import Claude Code's screen or trust-prompt module, as `<path>:<line>`, outside src/runtimes/. */
function importHits(path: string, text: string): string[] {
  if (path.startsWith("src/runtimes/")) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && SCREEN_MODULE.test(line) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's screen modules stay behind the runtime seam", () => {
  it("are imported only under src/runtimes/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) hits.push(...importHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("fails on an import of the screen or trust-prompt module from outside, and passes the registry and other claude-code modules", () => {
    expect(importHits("src/pipeline/trust.ts", 'import { NO_OPTION } from "../runtimes/claude-code/trust-prompt.js";')).toEqual(["src/pipeline/trust.ts:1"]);
    expect(importHits("src/commands/sessions.ts", 'import { peekText } from "../runtimes/claude-code/screen.js";')).toEqual(["src/commands/sessions.ts:1"]);
    expect(importHits("src/runtimes/index.ts", 'import { CLAUDE_CODE_SCREEN } from "./claude-code/screen.js";')).toEqual([]);
    expect(importHits("src/config.ts", 'import { CLAUDE_CODE_DEFAULTS } from "./runtimes/claude-code/index.js";')).toEqual([]);
    expect(importHits("src/plugin/guard-hook.ts", 'import { CLAUDE_CODE_HOOKS } from "../runtimes/claude-code/hooks.js";')).toEqual([]);
  });
});

describe("Claude Code's screen text stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/claude-code/, but for the texts SCREEN_EXEMPT lists per file", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...screenHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on another entry in src/pipeline/trust.ts", () => {
    expect(screenHits("src/pipeline/trust.ts", "const X = /esc to interrupt/;")).toEqual(["src/pipeline/trust.ts:1 esc to interrupt"]);
  });

  it("passes the three texts Codex shares in its screen reader, and no other entry there or in another Codex file", () => {
    for (const text of ["Do you want to", "usage limit reached", "you've hit your"]) {
      expect(screenHits("src/runtimes/codex/screen.ts", `const X = /${text}/;`), text).toEqual([]);
      expect(screenHits("src/runtimes/codex/index.ts", `const X = /${text}/;`), text).toEqual([`src/runtimes/codex/index.ts:1 ${text}`]);
    }
    expect(screenHits("src/runtimes/codex/screen.ts", "const X = /esc to interrupt/;")).toEqual(["src/runtimes/codex/screen.ts:1 esc to interrupt"]);
  });

  it("passes the same text in a comment, and fails on the trust option in src/pipeline/trust.ts", () => {
    expect(screenHits("src/pipeline/trust.ts", "// const X = /esc to interrupt/;\n * esc to interrupt")).toEqual([]);
    expect(screenHits("src/pipeline/trust.ts", 'this.act(`press "Yes, I trust this folder"`);')).toEqual(["src/pipeline/trust.ts:1 I trust this folder"]);
    expect(screenHits("src/runtimes/claude-code/screen.ts", "const X = /esc to interrupt/;")).toEqual([]);
  });

  it("fails on the prompt glyph, and on its escape text, outside the runtime's folder", () => {
    expect(screenHits("src/sessions/service.ts", "const mark = '❯';")).toEqual(["src/sessions/service.ts:1 ❯"]);
    expect(screenHits("src/sessions/service.ts", "const RULE = /^\\u2500{10,}$/;")).toEqual(["src/sessions/service.ts:1 \\u2500"]);
    expect(screenHits("src/pipeline/trust.ts", 'cursor: \'the cursor is not on "No, exit"\',')).toEqual(["src/pipeline/trust.ts:1 No, exit"]);
  });
});

describe("the claude command stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/claude-code/ and the allowlist", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...seamHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("keeps the old sessions.* runtime keys out of src/ but config.ts, the signed list and the help", async () => {
    const OLD_KEYS = /sessions\.(claude|permissionMode|plugin)/;
    const files: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      if (OLD_KEYS.test(await readFile(file, "utf8"))) files.push(relative(ROOT, file).split(sep).join("/"));
    }
    expect(files.sort()).toEqual(["src/config.ts", "src/web/shared-admin.ts", "src/web/shared-settings-help.ts"]);
  });

  it("lists only files that still exist", async () => {
    const all = new Set((await sources(join(ROOT, "src"))).map((f) => relative(ROOT, f).split(sep).join("/")));
    for (const path of ALLOWED) expect(all.has(path), path).toBe(true);
  });

  it("fails on a \"claude\" literal outside the allowlist", () => {
    expect(seamHits("src/elsewhere.ts", 'const cli = "claude";')).toEqual(["src/elsewhere.ts:1"]);
    expect(seamHits("src/elsewhere.ts", "const cli = 'claude';")).toEqual(["src/elsewhere.ts:1"]);
  });

  it("fails on a string or template starting with claude and a word or a flag", () => {
    expect(seamHits("src/elsewhere.ts", 'run("claude mcp add klyro")')).toEqual(["src/elsewhere.ts:1"]);
    expect(seamHits("src/elsewhere.ts", "const x = `claude -p ${prompt}`;")).toEqual(["src/elsewhere.ts:1"]);
    expect(seamHits("src/elsewhere.ts", "a\nconst y = 'claude --settings f';")).toEqual(["src/elsewhere.ts:2"]);
  });

  it("passes a comment line, the runtime's own folder, an allowlisted file and other words", () => {
    expect(seamHits("src/elsewhere.ts", "// run claude --settings here\n * \"claude\" is the CLI\n/* `claude -p` */")).toEqual([]);
    expect(seamHits("src/runtimes/claude-code/index.ts", 'command: "claude",')).toEqual([]);
    expect(seamHits("src/settings.ts", 'const cli = "claude";')).toEqual([]);
    expect(seamHits("src/elsewhere.ts", 'const id = "claude-code"; const s = "the claude app";')).toEqual([]);
  });
});

describe("Claude Code's flags stay behind the runtime seam", () => {
  it("are quoted in src/ only under src/runtimes/claude-code/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...flagHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on each flag in single or double quotes outside the runtime's folder", () => {
    for (const flag of ["append-system-prompt", "plugin-dir", "permission-mode", "strict-mcp-config", "disable-slash-commands", "no-session-persistence", "setting-sources", "safe-mode"]) {
      expect(flagHits("src/sessions/elsewhere.ts", `argv.indexOf("--${flag}")`), flag).toEqual(["src/sessions/elsewhere.ts:1"]);
      expect(flagHits("src/sessions/elsewhere.ts", `a\nconst f = '--${flag}';`), flag).toEqual(["src/sessions/elsewhere.ts:2"]);
    }
  });

  it("passes the flag Pi shares in Pi's folder, and no other flag there", () => {
    expect(flagHits("src/runtimes/local-pi/index.ts", 'flags.push("--append-system-prompt", "");')).toEqual([]);
    expect(flagHits("src/runtimes/local-pi/index.ts", 'flags.push("--append-system-prompt", "--plugin-dir");')).toEqual(["src/runtimes/local-pi/index.ts:1"]);
  });

  it("passes a comment line, the runtime's own folder, an unquoted mention and other flags", () => {
    expect(flagHits("src/elsewhere.ts", "// passes \"--plugin-dir\"\n * '--permission-mode' is Claude Code's")).toEqual([]);
    expect(flagHits("src/runtimes/claude-code/argv.ts", 'const f = "--plugin-dir";')).toEqual([]);
    expect(flagHits("src/elsewhere.ts", "const doc = `the --plugin-dir folder`;")).toEqual([]);
    expect(flagHits("src/elsewhere.ts", 'const f = ["--name", "--force-with-lease", "--plugin-dirs"];')).toEqual([]);
  });
});

// Hook fields (klyro-sh/klyro#258): Claude Code's hook input and output field names stay in its adapter.

/** Claude Code's hook field names, notification types and SessionEnd reason that only src/runtimes/claude-code/ may name. */
const HOOK_FIELDS =
  /\b(tool_input|tool_name|hookSpecificOutput|hookEventName|permissionDecision|additionalContext|transcript_path|notification_type|agent_id|idle_prompt|permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input|prompt_input_exit)\b/;

/** Codex names its hook fields as Claude Code does; its adapter is the one other file that may hold them. */
const CODEX_HOOK_FILE = "src/runtimes/codex/hooks.ts";

/** The non-comment lines of `text` that name a hook field, as `<path>:<line>`, outside Claude Code's folder and Codex's adapter. */
function hookFieldHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER) || path === CODEX_HOOK_FILE) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && HOOK_FIELDS.test(line) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's hook fields stay behind the runtime seam", () => {
  it("are named in src/ only under src/runtimes/claude-code/ and in Codex's hook adapter", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...hookFieldHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on a hook field outside the runtime's folder", () => {
    expect(hookFieldHits("src/elsewhere.ts", "const c = input.tool_input.command;")).toEqual(["src/elsewhere.ts:1"]);
    expect(hookFieldHits("src/elsewhere.ts", 'a\nif (type === "idle_prompt") return;')).toEqual(["src/elsewhere.ts:2"]);
    expect(hookFieldHits("src/runtimes/codex/index.ts", "const c = input.tool_input.command;")).toEqual(["src/runtimes/codex/index.ts:1"]);
  });

  it("passes a comment line, the runtime's own folder and Codex's hook adapter", () => {
    expect(hookFieldHits("src/runtimes/codex/hooks.ts", "const c = input.tool_input.command;")).toEqual([]);
    expect(hookFieldHits("src/elsewhere.ts", "// const c = input.tool_input.command;\n * tool_input.command\n/* tool_input.command */")).toEqual([]);
    expect(hookFieldHits("src/runtimes/claude-code/hooks.ts", "const c = input.tool_input.command;")).toEqual([]);
  });
});

// Delivery (klyro-sh/klyro#261): the plugin copy's hook-path and agent-model rewrites stay in src/runtimes/claude-code/.

/** Claude Code's plugin root variable, or a `model:` frontmatter rewrite. */
const DELIVERY = /\bCLAUDE_PLUGIN_ROOT\b|replace\(\/\^model:/;

/** The non-comment lines of `text` that rewrite Claude Code's plugin, as `<path>:<line>`, outside its own folder. */
function deliveryHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && DELIVERY.test(line) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's plugin delivery stays behind the runtime seam", () => {
  it("names CLAUDE_PLUGIN_ROOT or rewrites a model: line in src/ only under src/runtimes/claude-code/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...deliveryHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on the plugin root variable or a model: rewrite outside the runtime's folder", () => {
    expect(deliveryHits("src/elsewhere.ts", "const bin = \"${CLAUDE_PLUGIN_ROOT}/../dist/bin.js\";")).toEqual(["src/elsewhere.ts:1"]);
    expect(deliveryHits("src/elsewhere.ts", "a\ntext = front.replace(/^model:.*$/m, next);")).toEqual(["src/elsewhere.ts:2"]);
  });

  it("passes a comment line, the runtime's own folder and other words", () => {
    expect(deliveryHits("src/elsewhere.ts", "// const bin = \"${CLAUDE_PLUGIN_ROOT}/../dist/bin.js\";")).toEqual([]);
    expect(deliveryHits("src/runtimes/claude-code/plugin.ts", "const bin = \"${CLAUDE_PLUGIN_ROOT}/../dist/bin.js\";")).toEqual([]);
    expect(deliveryHits("src/elsewhere.ts", "const model = /^model:\\s*(\\S+)/m.exec(front);")).toEqual([]);
  });
});

describe("the shared rules", () => {
  it("name no Claude Code tool, sandbox, command or model; its appendix does", async () => {
    const rules = await readFile(join(ROOT, "plugin", "rules", "KLYRO-RULES.md"), "utf8");
    for (const word of ["Bash sandbox", "AskUserQuestion", "Claude Code", "`claude`", "opus", "Haiku", "Sonnet"]) expect(rules, word).not.toContain(word);
    const appendix = await readFile(join(ROOT, "plugin", "rules", "claude-code.md"), "utf8");
    expect(appendix.startsWith("## Claude Code\n")).toBe(true);
    for (const word of ["AskUserQuestion", "Bash sandbox", "`claude`", 'model: "opus"']) expect(appendix, word).toContain(word);
    const line = (name: string) => appendix.split("\n").find((l) => l.includes(name)) ?? "";
    expect(line("`klyro-lookup`")).toMatch(/`klyro-lookup` runs on Haiku/);
    expect(line("`klyro-gatherer`")).toMatch(/`klyro-gatherer` and `klyro-editor` on Sonnet/);
  });
});

// Transcripts (klyro-sh/klyro#259): Claude Code's config folder, its `.claude` folder and its helpers' `subagents` folder stay in its transcript source.

/** CLAUDE_CONFIG_DIR, a quoted `.claude`, or a quoted `subagents`. */
const TRANSCRIPT_NAMES = /CLAUDE_CONFIG_DIR|(["'])\.claude\1|(["'])subagents\2/;

/**
 * The one exemption: src/platform/index.ts passes CLAUDE_CONFIG_DIR through
 * to tmux, so a session finds its own config, and reads nothing from it.
 */
const TRANSCRIPT_EXEMPT = new Set(["src/platform/index.ts"]);

/** The non-comment lines of `text` that name where Claude Code keeps its transcripts, as `<path>:<line>`, outside its own folder. */
function transcriptHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER) || TRANSCRIPT_EXEMPT.has(path)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && TRANSCRIPT_NAMES.test(line) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's transcript folders stay behind the runtime seam", () => {
  it("are named in src/ only under src/runtimes/claude-code/ and src/platform/index.ts", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...transcriptHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on each name outside the runtime's folder", () => {
    expect(transcriptHits("src/elsewhere.ts", 'const x = ".claude";')).toEqual(["src/elsewhere.ts:1"]);
    expect(transcriptHits("src/elsewhere.ts", "const x = '.claude';")).toEqual(["src/elsewhere.ts:1"]);
    expect(transcriptHits("src/elsewhere.ts", "const dir = env.CLAUDE_CONFIG_DIR;")).toEqual(["src/elsewhere.ts:1"]);
    expect(transcriptHits("src/elsewhere.ts", 'a\nconst sub = join(dir, "subagents");')).toEqual(["src/elsewhere.ts:2"]);
  });

  it("passes a comment line and the runtime's own folder", () => {
    expect(transcriptHits("src/elsewhere.ts", "// CLAUDE_CONFIG_DIR\n * \".claude\" and \"subagents\"")).toEqual([]);
    for (const line of ['const x = ".claude";', "const dir = env.CLAUDE_CONFIG_DIR;", 'const sub = join(dir, "subagents");']) {
      expect(transcriptHits("src/runtimes/claude-code/transcripts.ts", line)).toEqual([]);
    }
  });

  it("exempts only a file that still exists", async () => {
    const all = new Set((await sources(join(ROOT, "src"))).map((f) => relative(ROOT, f).split(sep).join("/")));
    for (const path of TRANSCRIPT_EXEMPT) expect(all.has(path), path).toBe(true);
  });
});

// Session security (klyro-sh/klyro#260): Claude Code's settings keys and rule syntax stay in its renderer.

/** Claude Code's settings keys; the neutral policy says `writable`, `allowedHosts` and `outsideCommands`. */
const SETTINGS_KEYS =
  /\b(blockWritesOutsideWorkingDirectories|allowUnsandboxedCommands|strictAllowlist|excludedCommands|allowWrite|allowedDomains|disableAgentView|promptSuggestionEnabled|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE|CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION|remoteControlAtStartup|deniedMcpServers|disableClaudeAiConnectors|disableBundledSkills|claudeMdExcludes|CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)\b/;
/** A quoted or templated Claude Code permission rule, such as "Bash(gh *)" or `Read(${p})`. */
const RULE_SYNTAX = /["'`](Read|Edit|Bash)\(/;

/** The non-comment lines of `text` that name a Claude Code settings key or rule, as `<path>:<line>`, outside its own folder. No allowlist. */
function settingsHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && (SETTINGS_KEYS.test(line) || RULE_SYNTAX.test(line)) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's settings keys and rule syntax stay behind the runtime seam", () => {
  it("are named in src/ only under src/runtimes/claude-code/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...settingsHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on a quoted or templated rule outside the runtime's folder", () => {
    expect(settingsHits("src/elsewhere.ts", "const r = `Read(${p})`;")).toEqual(["src/elsewhere.ts:1"]);
    expect(settingsHits("src/elsewhere.ts", 'a\nconst r = "Bash(gh *)";')).toEqual(["src/elsewhere.ts:2"]);
    expect(settingsHits("src/elsewhere.ts", "const r = 'Edit(~/.npmrc)';")).toEqual(["src/elsewhere.ts:1"]);
  });

  it("fails on a settings key outside the runtime's folder", () => {
    expect(settingsHits("src/elsewhere.ts", "  remoteControlAtStartup: false,")).toEqual(["src/elsewhere.ts:1"]);
    expect(settingsHits("src/elsewhere.ts", "network: { allowedDomains: hosts }")).toEqual(["src/elsewhere.ts:1"]);
    expect(settingsHits("src/elsewhere.ts", "  deniedMcpServers: [],")).toEqual(["src/elsewhere.ts:1"]);
  });

  it("passes the bare word permissions, a comment line, the runtime's own folder and longer words", () => {
    expect(settingsHits("src/github/app.ts", 'permissions: { checks: "write" }')).toEqual([]);
    expect(settingsHits("src/elsewhere.ts", "// const r = `Read(${p})`; remoteControlAtStartup: false\n * \"Bash(gh *)\"\n/* allowWrite */")).toEqual([]);
    expect(settingsHits("src/runtimes/claude-code/settings.ts", "const r = `Read(${p})`; remoteControlAtStartup: false;")).toEqual([]);
    expect(settingsHits("src/elsewhere.ts", "const allowWrites = read(x); const readme = Read(x);")).toEqual([]);
  });
});

// Codex (docs/runtimes/codex.md): its command and flags stay in src/runtimes/codex/. A bare "codex" is also the kind's name, so it may be named elsewhere.

const CODEX_FOLDER = "src/runtimes/codex/";
const CODEX_NAMES = [
  /(["'`])codex +-{0,2}[a-z]/,
  /(["'])--(ephemeral|ignore-user-config|skip-git-repo-check)\1/,
];

/** The non-comment lines of `text` that hold Codex's command line or flags, as `<path>:<line>`, outside its own folder. */
function codexHits(path: string, text: string): string[] {
  if (path.startsWith(CODEX_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && CODEX_NAMES.some((name) => name.test(line)) ? [`${path}:${i + 1}`] : []));
}

describe("Codex's command and flags stay behind the runtime seam", () => {
  it("are named in src/ only under src/runtimes/codex/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...codexHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on each outside the folder", () => {
    for (const line of ['run("codex exec --json")', "const f = '--ignore-user-config';"]) {
      expect(codexHits("src/elsewhere.ts", `a\n${line}`), line).toEqual(["src/elsewhere.ts:2"]);
    }
  });

  it("passes a comment, the runtime's own folder and the kind's name", () => {
    expect(codexHits("src/elsewhere.ts", '// "codex exec"\nif (kind === "codex") return;')).toEqual([]);
    expect(codexHits("src/runtimes/codex/index.ts", 'const f = "--ephemeral";')).toEqual([]);
  });
});

/** Codex's screen text: its placeholder, trust prompt and busy row, as a case-sensitive substring of a non-comment line. */
const CODEX_SCREEN_STRINGS = ["Ask Codex to do anything", "Trust and continue", "Folder access", "to interrupt)"];

/** The non-comment lines of `text` that hold Codex's screen text, as `<path>:<line> <entry>`, outside its own folder. */
function codexScreenHits(path: string, text: string): string[] {
  if (path.startsWith(CODEX_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (isComment(line) ? [] : CODEX_SCREEN_STRINGS.filter((s) => line.includes(s)).map((s) => `${path}:${i + 1} ${s}`)));
}

describe("Codex's screen text stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/codex/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) hits.push(...codexScreenHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("fails on each text outside the folder, and passes a comment and the folder itself", () => {
    for (const text of CODEX_SCREEN_STRINGS) {
      expect(codexScreenHits("src/sessions/service.ts", `a\nconst x = "${text}";`), text).toEqual([`src/sessions/service.ts:2 ${text}`]);
      expect(codexScreenHits("src/runtimes/claude-code/screen.ts", `const x = "${text}";`), text).toEqual([`src/runtimes/claude-code/screen.ts:1 ${text}`]);
      expect(codexScreenHits("src/sessions/service.ts", `// ${text}`), text).toEqual([]);
      expect(codexScreenHits("src/runtimes/codex/screen.ts", `const x = "${text}";`), text).toEqual([]);
    }
  });
});

/** OpenCode's screen text, as a case-sensitive substring of a non-comment line, which only src/runtimes/opencode/ names. */
const OPENCODE_SCREEN_STRINGS = ["esc interrupt", "Session location unavailable", "╹"];
const openCodeScreenHits = (path: string, text: string): string[] =>
  path.startsWith("src/runtimes/opencode/")
    ? []
    : text.split("\n").flatMap((line, i) => (isComment(line) ? [] : OPENCODE_SCREEN_STRINGS.filter((s) => line.includes(s)).map((s) => `${path}:${i + 1} ${s}`)));

describe("OpenCode's screen text stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/opencode/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) hits.push(...openCodeScreenHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("fails on each text outside the folder, and passes a comment and the folder itself", () => {
    for (const text of OPENCODE_SCREEN_STRINGS) {
      expect(openCodeScreenHits("src/sessions/service.ts", `a\nconst x = "${text}";`), text).toEqual([`src/sessions/service.ts:2 ${text}`]);
      expect(openCodeScreenHits("src/runtimes/codex/screen.ts", `const x = "${text}";`), text).toEqual([`src/runtimes/codex/screen.ts:1 ${text}`]);
      expect(openCodeScreenHits("src/sessions/service.ts", `// ${text}`), text).toEqual([]);
      expect(openCodeScreenHits("src/runtimes/opencode/screen.ts", `const x = "${text}";`), text).toEqual([]);
    }
  });
});

/** Pi's own flags, its agent folder's variable and Rec's launch, which only src/runtimes/local-pi/ names. */
const PI_TEXT = /--no-context-files|--no-prompt-templates|--no-extensions|PI_CODING_AGENT_DIR|(["'])rec\1,/;
const piHits = (path: string, text: string): string[] =>
  path.startsWith("src/runtimes/local-pi/") ? [] : text.split("\n").flatMap((line, i) => (!isComment(line) && PI_TEXT.test(line) ? [`${path}:${i + 1}`] : []));

/** OpenCode's own variables, flags and command, which only src/runtimes/opencode/ names. */
const OPENCODE_TEXT = /OPENCODE_(?:CONFIG|DISABLE|PASSWORD|RIPGREP|FILEWATCHER)|["'`]--server["'`],|(["'])opencode\1,\s*\[/;
const openCodeHits = (path: string, text: string): string[] =>
  path.startsWith("src/runtimes/opencode/") ? [] : text.split("\n").flatMap((line, i) => (!isComment(line) && OPENCODE_TEXT.test(line) ? [`${path}:${i + 1}`] : []));

describe("OpenCode's command line stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/opencode/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) hits.push(...openCodeHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("fails on the command, a flag or a variable outside it", () => {
    for (const line of ['await run("opencode", ["--version"]);', 'const args = ["run", "--server", url];', 'env.OPENCODE_DISABLE_AUTOUPDATE = "1";']) {
      expect(openCodeHits("src/context.ts", line)).toEqual(["src/context.ts:1"]);
      expect(openCodeHits("src/runtimes/opencode/index.ts", line)).toEqual([]);
    }
  });
});

describe("Pi's command line stays behind the runtime seam", () => {
  it("is named in src/ only under src/runtimes/local-pi/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) hits.push(...piHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("fails on a flag, the variable or Rec outside it", () => {
    for (const line of ['args.push("--no-extensions");', "env.PI_CODING_AGENT_DIR = dir;", 'await run("rec", ["status"]);']) {
      expect(piHits("src/context.ts", line)).toEqual(["src/context.ts:1"]);
      expect(piHits("src/runtimes/local-pi/index.ts", line)).toEqual([]);
    }
  });
});
