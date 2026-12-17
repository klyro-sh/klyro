import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The AI runtime seam (SPEC "AI runtime"): only src/runtimes/claude-code/
 * names Claude Code's `claude` command. Each later ticket that moves a file
 * behind the runtime deletes its line here.
 */
const ALLOWED = new Set([
  // klyro-sh/klyro#263 moves the probe, the setup wizard and `klyro mcp --install` behind the runtime and deletes these three lines.
  "src/doctor.ts",
  "src/setup/wizard.ts",
  "src/commands/mcp.ts",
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
const FLAG = /(["'])--(append-system-prompt|plugin-dir|permission-mode|strict-mcp-config|disable-slash-commands|no-session-persistence)\1/;

/** The non-comment lines of `text` that quote one of Claude Code's flags, as `<path>:<line>`, outside its own folder. */
function flagHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && FLAG.test(line) ? [`${path}:${i + 1}`] : []));
}

const ROOT = join(import.meta.dirname, "..");

async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => (e.isDirectory() ? sources(join(dir, e.name)) : Promise.resolve(e.name.endsWith(".ts") ? [join(dir, e.name)] : []))));
  return nested.flat();
}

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
    expect(seamHits("src/doctor.ts", 'const cli = "claude";')).toEqual([]);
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
    for (const flag of ["append-system-prompt", "plugin-dir", "permission-mode", "strict-mcp-config", "disable-slash-commands", "no-session-persistence"]) {
      expect(flagHits("src/sessions/elsewhere.ts", `argv.indexOf("--${flag}")`), flag).toEqual(["src/sessions/elsewhere.ts:1"]);
      expect(flagHits("src/sessions/elsewhere.ts", `a\nconst f = '--${flag}';`), flag).toEqual(["src/sessions/elsewhere.ts:2"]);
    }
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

/** The non-comment lines of `text` that name a Claude Code hook field, as `<path>:<line>`, unless the file is the runtime's own. No allowlist. */
function hookFieldHits(path: string, text: string): string[] {
  if (path.startsWith(OWN_FOLDER)) return [];
  return text.split("\n").flatMap((line, i) => (!isComment(line) && HOOK_FIELDS.test(line) ? [`${path}:${i + 1}`] : []));
}

describe("Claude Code's hook fields stay behind the runtime seam", () => {
  it("are named in src/ only under src/runtimes/claude-code/", async () => {
    const hits: string[] = [];
    for (const file of await sources(join(ROOT, "src"))) {
      hits.push(...hookFieldHits(relative(ROOT, file).split(sep).join("/"), await readFile(file, "utf8")));
    }
    expect(hits).toEqual([]);
  });

  it("fails on a hook field outside the runtime's folder", () => {
    expect(hookFieldHits("src/elsewhere.ts", "const c = input.tool_input.command;")).toEqual(["src/elsewhere.ts:1"]);
    expect(hookFieldHits("src/elsewhere.ts", 'a\nif (type === "idle_prompt") return;')).toEqual(["src/elsewhere.ts:2"]);
  });

  it("passes a comment line and the runtime's own folder", () => {
    expect(hookFieldHits("src/elsewhere.ts", "// const c = input.tool_input.command;\n * tool_input.command\n/* tool_input.command */")).toEqual([]);
    expect(hookFieldHits("src/runtimes/claude-code/hooks.ts", "const c = input.tool_input.command;")).toEqual([]);
  });
});
