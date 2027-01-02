import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { APPROVE_MERGE_OWNER_ONLY, DECISION_ANSWER_OWNER_ONLY, DRAFT_OWNER_ONLY, EGRESS_KLYRO_ONLY, ENV_OWNER_ONLY, GATE_OWNER_ONLY, LINEAR_CONNECT_OWNER_ONLY, LINEAR_KEY_OWNER_ONLY, MERGE_RULE_KEYS, MERGE_RULE_OWNER_ONLY, MERGE_RULE_TREES, PREVIEW_RUNTIME_KEYS, PREVIEW_RUNTIME_OWNER_ONLY, PRIORITY_OWNER_ONLY, PUSH_OWNER_ONLY, RUNTIME_SIGN_IN_OWNER_ONLY, SECRET_OWNER_ONLY, TICKET_BLOCK_MANAGER_ONLY, TICKET_CLOSE_MANAGER_ONLY, TRACK_REMOVE_OWNER_ONLY, TRACK_SET_OWNER_ONLY } from "../owner-only.js";
import type { GhSubcommand } from "../github/budget.js";
import type { Env } from "../paths.js";
import type { SessionRole } from "../runtimes/choices.js";
import { isProtectedPath } from "../sessions/protected-paths.js";
import { AUTHOR_COMMAND_REASON, AUTHOR_REFUSED } from "../sessions/author-commands.js";
import { EXCLUDED_COMMANDS, FORMER_OUTSIDE_COMMANDS } from "../sessions/sandbox.js";
import { RESULT_TEXT } from "../tickets/result-marker.js";
import { clearsEnvironment, QUOTED_SEPARATOR } from "./cleared-environment.js";
import { MAX_COMMAND_LENGTH, MAX_READING_LENGTH } from "./command-limits.js";
import { type HeredocResult, readHeredocs, readHeredocsExactly } from "./heredocs.js";
import { readSubstitutions } from "./substitutions.js";
import { withoutFrontmatter } from "../agent-frontmatter.js";
import { CLAUDE_CODE_CONTEXT_LIMIT, CLAUDE_CODE_RULES_APPENDIX } from "../runtimes/claude-code/rules.js";
import { CODEX_RULES_APPENDIX } from "../runtimes/codex/rules.js";

export { readHeredocs, readHeredocsExactly, type HeredocBody, type HeredocResult } from "./heredocs.js";
export { readSubstitutions } from "./substitutions.js";

/** Klyro's Claude Code plugin, shipped beside dist/ in the package. */
export function pluginDir(): string {
  return fileURLToPath(new URL("../../plugin", import.meta.url));
}

export interface SessionStartInput {
  /** startup, resume, clear or compact. */
  readonly source?: string;
}

export interface SessionStartOptions {
  readonly away?: boolean;
  readonly kind?: "claude-code" | "codex";
  /** Whether a worker's shell has placeholders of secrets, or its environment a broker command. */
  readonly secrets?: boolean;
}

/**
 * What a Klyro session learns when it starts or resumes: the shared rules,
 * its runtime's appendix to them, its role, its issue, and its playbook. On
 * Claude Code that is the skill to load, and the text is cut at Claude Code's
 * cap. Codex loads no skill, so the whole playbook follows, and nothing is
 * cut. The appendix names and the cap come from modules that import nothing
 * (src/runtimes/<kind>/rules.ts): this reads no config. It reads only the
 * environment Klyro set and files of the plugin, so it is fast and needs no
 * network.
 */
export async function sessionStartContext(
  env: Env,
  input: SessionStartInput,
  rulesFile = join(pluginDir(), "rules", "KLYRO-RULES.md"),
  { away = false, kind = "claude-code", secrets = false }: SessionStartOptions = {},
): Promise<string> {
  const playbookInText = kind === "codex";
  const appendixFile = join(pluginDir(), "rules", playbookInText ? CODEX_RULES_APPENDIX : CLAUDE_CODE_RULES_APPENDIX);
  const skills = join(pluginDir(), "skills");
  const rules = `${(await readFile(rulesFile, "utf8")).trim()}\n\n${(await readFile(appendixFile, "utf8")).trim()}`;
  const role = (["manager", "triage", "track-author"] as const).find((name) => name === env.KLYRO_ROLE) ?? "worker";
  const ref = env.KLYRO_REF ?? "(unknown)";
  const lines = [
    rules.trim(),
    "",
    "## This session",
    "",
    `- Role: ${role}. Session: ${env.KLYRO_SESSION ?? "(unknown)"}.`,
    { manager: `- Track: ${ref}.`, triage: "- You triage the friction log.", "track-author": `- Draft: ${ref}.`, worker: `- Ticket: ${ref}.` }[role],
    ...(secrets && role === "worker" ? [SECRETS_LINE] : []),
    ...(playbookInText
      ? [`- Before anything else, read the ${role} playbook below and follow it.`, `- The skills are in \`${skills}\`, the \`<folder>\` of the section above.`]
      : [`- Before anything else, load the \`klyro:${role}\` skill and follow it.`]),
  ];
  const { always = [], away: whenAway, compacted } = roleLines(role);
  lines.push(...always);
  if (away) lines.push(whenAway);
  if (input.source === "compact") lines.push(compacted);
  if (playbookInText) lines.push("", withoutFrontmatter(await readFile(join(skills, role, "SKILL.md"), "utf8")).trim());
  const text = lines.join("\n");
  if (playbookInText) return text;
  return text.length > CLAUDE_CODE_CONTEXT_LIMIT ? `${text.slice(0, CLAUDE_CODE_CONTEXT_LIMIT - 40)}\n\n(rules cut short at the size limit)` : text;
}

/** Short, since a compacted worker's text while the owner is away has under 100 characters left below Claude Code's cap. */
const SECRETS_LINE = "- Secrets: `klyro worker secrets` lists yours.";
const ASK_IN_INBOX = "- The owner is away now: never ask in chat. Decide what the evidence decides, and post the rest to the decision inbox.";
const BACK_TO_THE_BRIEF = "- You were just compacted: re-read the brief (`klyro brief show`) and your PR's state before going on.";

/** A role's lines at the end of its start text: in every one, while the owner is away, and after a compaction. */
function roleLines(role: SessionRole): { readonly always?: readonly string[]; readonly away: string; readonly compacted: string } {
  switch (role) {
    case "manager":
      return { away: ASK_IN_INBOX, compacted: "- You were just compacted: re-read `current-state.md`, and make sure exactly one `klyro events wait` watcher is running." };
    case "worker":
    case "triage":
      return { away: ASK_IN_INBOX, compacted: BACK_TO_THE_BRIEF };
    case "track-author":
      // Few characters are left under Claude Code's limit: a longer line here can cut the text.
      return {
        always: ["- Where the rules above name a command you may not run, do not run it. Ask the owner here, never in the inbox."],
        away: "- The owner is away now: go on with what needs no answer.",
        compacted: "- You were just compacted: load your skill again, and go on from the draft's newest revision.",
      };
  }
}

/** Where the guard resolves paths: the owner's home, Klyro's state, and the folder the session started in. */
export interface GuardContext {
  readonly home?: string;
  readonly stateDir?: string;
  /** Klyro's config folder, which holds the GitHub App key. */
  readonly configDir?: string;
  /** The credential files a variable named (src/sessions/credential-files.ts), by their given and real paths. */
  readonly credentialFiles?: readonly string[];
  /** The session's own folder (a worker's worktree); a `.env` file outside it is refused. */
  readonly root?: string;
  /** The folder relative paths start from; the root when unset. */
  readonly cwd?: string;
  /** Reads a file a gh call sends; tests pass their own. Defaults to readGuardFile. */
  readonly readFile?: (path: string) => GuardFileRead;
}

/** What the guard learned reading a file a gh call sends. */
export type GuardFileRead = { kind: "text"; text: string } | { kind: "not-regular" } | { kind: "too-big" } | { kind: "unreadable" };

/** The most bytes the guard reads of a file a gh call sends. */
const GUARD_FILE_LIMIT = 1_048_576;

/**
 * Reads a file a gh call sends, following symlinks. A FIFO, device or folder
 * is never opened (a FIFO would block the hook), and a file over 1 MiB is not read.
 */
export function readGuardFile(path: string): GuardFileRead {
  try {
    const info = statSync(path);
    if (!info.isFile()) return { kind: "not-regular" };
    if (info.size > GUARD_FILE_LIMIT) return { kind: "too-big" };
    return { kind: "text", text: readFileSync(path, "utf8") };
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * Why a Bash command is refused for this role, or undefined when it may run.
 * A seatbelt for cooperative sessions, not a security boundary: it catches
 * the plain forms of commands the rules forbid. The OS-level limits are the
 * worker's Bash sandbox and deny rules (src/sessions/sandbox.ts).
 */
export function guardBash(command: string, role: string | undefined, context: GuardContext = {}): string | undefined {
  return guardAt(command, role, context, 0);
}

/** How deep command substitutions may nest: text at this depth is checked, a substitution in it is refused. */
const MAX_SUBSTITUTION_DEPTH = 8;

export const SUBSTITUTION_REASON = `The guard could not read every command substitution ($(…), backticks, <(…) or >(…)) in this call to its end, so it refuses the call: close each one, nest them at most ${MAX_SUBSTITUTION_DEPTH} deep, keep case statements and heredocs it cannot read away from them, put a space before a backslash that ends a line, or put the text in single quotes.`;

export const LENGTH_REASON = `This command is too long for the guard to read: at most ${MAX_READING_LENGTH.toLocaleString("en-US")} characters without heredoc file text, and ${MAX_COMMAND_LENGTH.toLocaleString("en-US")} in all. Write the long text to a file with your file tool, then run a short command that uses the file.`;

/**
 * guardBash on a command found at `depth` substitutions deep. The bound keeps
 * the recursion at most MAX_SUBSTITUTION_DEPTH + 1 calls deep: a throw would make the hook fail open.
 */
function guardAt(command: string, role: string | undefined, context: GuardContext, depth: number): string | undefined {
  // The length limits come before anything else reads the text, at every depth.
  if (command.length > MAX_COMMAND_LENGTH) return LENGTH_REASON;
  // Two readings of the command: the heredoc reader's, and main's older one
  // with its heredoc regex. A command passes only when neither finds a
  // reason, so the reader can only add refusals, never remove one.
  const stripped = withoutQuoted(command);
  const legacy = legacyWithoutQuoted(command);
  if (stripped.length > MAX_READING_LENGTH || legacy.length > MAX_READING_LENGTH) return LENGTH_REASON;
  // Only the command as typed can be a text command, never a substitution's text.
  const ownerText = depth === 0 ? ownerCallText(command, role) : undefined;
  // Before every other rule, so that no text for another role answers an author first.
  if (role === "track-author") {
    const refused = authorReason(stripped, ownerText) ?? authorReason(legacy, ownerText);
    if (refused !== undefined) return refused;
  }
  // The same holds for the plain `klyro decision post`.
  const plainPost = depth === 0 && isPlainDecisionPost(command);
  const reason = checkReading(command, stripped, role, context, ownerText, plainPost) ?? checkReading(command, legacy, role, context, ownerText, plainPost);
  if (reason !== undefined) return reason;
  // Then each command substitution the shell would run, as its own command.
  const substitutions = substitutionTexts(command);
  if (substitutions === undefined) return SUBSTITUTION_REASON;
  const texts = role === "track-author" ? [...substitutions, ...shellTexts(command)] : substitutions;
  if (texts.length > 0 && depth >= MAX_SUBSTITUTION_DEPTH) return SUBSTITUTION_REASON;
  for (const text of texts) {
    const inner = guardAt(text, role, context, depth + 1);
    if (inner !== undefined) return inner;
  }
  // Last, so every other reason wins where it applies.
  if (role !== "worker") return undefined;
  // Only the call as typed must name its branch, never a substitution's text.
  return plainCallReason(command, stripped, legacy) ?? (depth === 0 ? pullBranchReason(command) : undefined);
}

export const AUTHOR_GH_REASON =
  "A track author has no sign-in to GitHub and never calls gh. Work from the files you can read, and ask the owner in this conversation for what only GitHub shows.";
export const AUTHOR_OTHER_REASON = "No Klyro session may make this call. Go on without it, or tell the owner in this conversation what you need it for.";

/** What no text for an author holds: another role's helper, or a command it is refused. */
const NOT_FOR_AUTHOR = new RegExp(String.raw`\bmanager\b|\bklyro (?:${AUTHOR_REFUSED.join("|")})(?![A-Za-z0-9-])`);

/** A refusal as a track author gets it: one that sends another role to its manager or to a command the author may not run says less. */
export function authorText(reason: string): string {
  return NOT_FOR_AUTHOR.test(reason) ? AUTHOR_OTHER_REASON : reason;
}

/**
 * Why a track author's command is refused, in one reading of it: a call of a
 * `klyro` command in AUTHOR_REFUSED, found as an owner-only call is, or a part
 * that starts with `gh`, also behind variables, `env` and a path.
 */
function authorReason(stripped: string, ownerText: string | undefined): string | undefined {
  for (const part of ownerText === undefined ? commandParts(stripped) : [ownerText]) {
    const found = AUTHOR_CALL.exec(part.trim());
    if (found !== null) return AUTHOR_COMMAND_REASON + mentionHint(part.trim(), found[0]);
  }
  // A loop's condition is a command too: commandStart leaves `while` and `until` in place.
  const programs = commandParts(stripped).map((part) => firstWord(programWords(commandStart(part).replace(/^(?:while|until)\s/, ""))[0] ?? ""));
  return programs.some((program) => /^(?:\S*\/)?gh$/i.test(program)) ? AUTHOR_GH_REASON : undefined;
}

/** What quoted text may hold that the shell would read outside quotes. */
const SHELL_SYNTAX = /[\s;&|<>(){}'"`$\\#]/g;
/** Moves SHELL_SYNTAX to Unicode's private use area, so quoted text is one word whose own text `unmasked` gives back. */
const MASK_BASE = 0xe000;
const masked = (text: string): string => text.replace(SHELL_SYNTAX, (c) => (c.charCodeAt(0) < 0x80 ? String.fromCharCode(MASK_BASE + c.charCodeAt(0)) : c));
const unmasked = (text: string): string => text.replace(/[\ue000-\ue07f]/g, (c) => String.fromCharCode(c.charCodeAt(0) - MASK_BASE));

/**
 * The texts a command has `sh -c`, `bash -c`, `zsh -c` or `eval` run, each
 * checked as its own command: withoutQuoted makes such a text one word, in
 * which a call looks like the same words in a search.
 */
function shellTexts(command: string): string[] {
  const texts: string[] = [];
  for (const part of commandParts(unquoted(readHeredocs(command).command, masked))) {
    const program = programWords(part);
    if (program[0] === "eval") texts.push(program.slice(1).join(" "));
    const words = part.split(/\s+/);
    const shell = words.findIndex((word) => /^\(*(?:\S*\/)?(?:ba|z)?sh$/.test(word));
    const option = shell === -1 ? -1 : words.findIndex((word, i) => i > shell && /^-[A-Za-z]*c[A-Za-z]*$/.test(word));
    const text = option === -1 ? undefined : words.slice(option + 1).find((word) => !word.startsWith("-"));
    if (text !== undefined) texts.push(text);
  }
  return texts.map(unmasked);
}

/** A heredoc opener that is not part of `<<<`. */
const HEREDOC_OPENER = /(?<!<)<<(?!<)/;
/** A command substitution opener. */
const SUBSTITUTION_OPENER = /\$\(|`|[<>]\(/;
/**
 * A line continuation right after a character that is not a space: bash joins
 * it into the word, so `<`+pair+`<` is `<<` and `$`+pair+`'` is `$'`, but the
 * heredoc reader looks at the next character before it drops the pair, and
 * can read an opener as text or text as an opener. Its read is then not
 * trusted. A continuation after a space (`--title t \` at a line end) is safe.
 * It is looked for in the reader's command, without the bodies it removed: a
 * pair that misleads the reader comes before the opener it hides or makes up,
 * so it stays there, and a pair inside a body (a markdown line break in a
 * quoted PR body) refuses nothing. The one exception is a pair the reader
 * takes for comment text (it writes its backslash as "·"): where bash reads
 * no comment there, readSubstitutions refuses the `#` (see holdsOpener).
 */
const SPLIT_HEREDOC_OPENER = /[^\s\\](?:\\\\)*\\\n/;

/** readHeredocsExactly's result, or undefined when it was unsure or a line continuation may have misled it (SPLIT_HEREDOC_OPENER). */
function readCertainly(command: string): HeredocResult | undefined {
  const exact = readHeredocsExactly(command);
  return exact !== undefined && SPLIT_HEREDOC_OPENER.test(exact.command) ? undefined : exact;
}

/**
 * The heredoc reader's command for readSubstitutions: its `<<HEREDOC`
 * placeholder must not be read as an opener again when an inner text is
 * checked, so each becomes "‹‹HEREDOC", where "‹" is a `<` that is text.
 */
function maskPlaceholders(command: string): string {
  return command.replaceAll("<<HEREDOC", "‹‹HEREDOC");
}

/**
 * The text of each command substitution in a command and in its unquoted
 * heredoc bodies, or undefined when the guard cannot read them all.
 */
function substitutionTexts(command: string): string[] | undefined {
  const heredocs = readCertainly(command);
  if (heredocs === undefined) {
    // The heredoc reader was unsure, or could not see an opener: body text
    // could pass for command text. The openers are looked for with every
    // line continuation dropped, which can only find more of them.
    const joined = command.replaceAll("\\\n", "");
    if (HEREDOC_OPENER.test(joined) && SUBSTITUTION_OPENER.test(joined)) return undefined;
    return readSubstitutions(command);
  }
  // The reader read a comment where bash may read none (`|#`, `(#`, `))#`)
  // and wrote its quotes as "·": those refusals count an opener anywhere
  // in the call, bodies included.
  const holdsOpener = SUBSTITUTION_OPENER.test(command.replaceAll("\\\n", ""));
  const found = readSubstitutions(maskPlaceholders(heredocs.command), "command", holdsOpener);
  if (found === undefined) return undefined;
  const texts = [...found];
  for (const body of heredocs.bodies) {
    if (!body.expands) continue;
    const inBody = readSubstitutions(body.text, "body");
    if (inBody === undefined) return undefined;
    texts.push(...inBody);
  }
  return texts;
}

/** The separators between the parts of a chain, pipe or background `&`, captured so they stay at odd indexes (see checkReading). */
const PART_SEPARATORS = /(&&|\|\||(?<!>)\|&|;|(?<!>)\||\n|(?<![<>])&(?!>))/;

/** The parts of one reading, without the separators, which PART_SEPARATORS keeps at the odd indexes. */
function commandParts(stripped: string): string[] {
  return stripped.split(PART_SEPARATORS).filter((_, i) => i % 2 === 0);
}

/**
 * The checks guardBash runs on one reading (`stripped`) of the command.
 * `ownerText` is what the owner-call rules read in place of it, for a text
 * command that stands alone (see ownerCallText). `plainPost` says that the
 * command is the plain `klyro decision post`.
 */
function checkReading(command: string, stripped: string, role: string | undefined, context: GuardContext, ownerText: string | undefined, plainPost: boolean): string | undefined {
  // A download piped or substituted into a shell runs code nobody read. Checked
  // before the split, which would cut the pipe in two.
  if (DOWNLOAD_TO_SHELL.some((pattern) => pattern.test(stripped))) return DOWNLOAD_REASON;
  // Read over the whole command: `export` or `unset` in one part changes the next.
  if (SESSION_VARIABLE.test(stripped) && TICKET_CLOSE.test(ownerText ?? stripped) && role === "manager") return TICKET_CLOSE_IDENTITY_REASON;
  // A lone text command (ownerText) starts no session, whatever its text says.
  if (ownerText === undefined && startsSessionAsAnother(command, stripped)) return SESSION_START_IDENTITY_REASON;
  // Each part of a chain, pipe or background `&` is checked on its own, after
  // heredoc bodies are removed and quoted text is made one word (see withoutQuoted).
  // An `&` in a redirection (`2>&1`, `>&2`, `&>file`) is not a separator, and
  // neither is the `|` of a clobber redirect (`>|file`): every `>` left after
  // withoutQuoted is a real redirect.
  // The separators are kept (odd indexes), so each part knows whether a pipe
  // feeds its stdin: `|` or `|&`, never `||`.
  const pieces = stripped.split(PART_SEPARATORS);
  // Polling GitHub by hand, in every role: a `gh` call in a loop, read over
  // the parts in order, then a fast check watch in each part.
  const loopReason = ghInLoopReason(stripped, role);
  if (loopReason !== undefined) return loopReason;
  for (let i = 0; i < pieces.length; i += 2) {
    const part = pieces[i] ?? "";
    const separator = pieces[i - 1];
    const afterPipe = separator === "|" || separator === "|&";
    // ownerText is the whole command, so the owner-call rules read it once, with the first part.
    let ownerPart: string | undefined = part.trim();
    if (ownerText !== undefined) ownerPart = i === 0 ? ownerText : undefined;
    const reason =
      guardOne(part.trim(), role, ownerPart, plainPost) ??
      ghWatchReason(part, role) ??
      guardPaths(part, context) ??
      (role === "worker" ? (ghFileReason(part.trim(), context) ?? ghResultReason(command, stripped, part.trim(), afterPipe, context) ?? ghAttachReason(part.trim())) : undefined);
    if (reason !== undefined) return reason;
  }
  return helperEnvironmentReason(stripped);
}

export const HELPER_ENVIRONMENT_REASON =
  "Run klyro helper on its own, without setting, exporting or unsetting a variable in the same call: it runs with the session's own environment.";

/**
 * Why a call that runs `klyro helper` and changes the environment is refused,
 * in every role. It splits the reading itself, as ghInLoopReason does.
 */
function helperEnvironmentReason(stripped: string): string | undefined {
  const parts = commandParts(stripped);
  return parts.some(runsHelper) && parts.some(changesEnvironment) ? HELPER_ENVIRONMENT_REASON : undefined;
}

/** Command words that change the environment of the commands after them. `env` may carry a path. */
const ENVIRONMENT_COMMAND = /^(?:export|unset|(?:\S*\/)?env|declare|typeset|readonly|local|source|\.)$/;
/** `env`'s options that take the next word as their value. */
const ENV_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P"]);

/** Whether a part starts with a `NAME=value` word or runs a command that changes the environment. */
function changesEnvironment(part: string): boolean {
  const command = commandStart(part, "keep-assignments");
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(command) || ENVIRONMENT_COMMAND.test(firstWord(command));
}

/** A part's words from its program on, behind assignments and one `env`, by name or path, with its options; no other wrapper is read. */
function programWords(part: string): string[] {
  const words = commandStart(part).split(/\s+/);
  let i = 0;
  if (/^(?:\S*\/)?env$/.test(words[0] ?? "")) {
    for (i = 1; i < words.length; i += 1) {
      const word = words[i] ?? "";
      if (ENV_VALUE_OPTIONS.has(word)) i += 1;
      else if (!word.startsWith("-") && !/^[^=]+=/.test(word)) break;
    }
  }
  return words.slice(i);
}

/** Whether a part runs `klyro helper`, by name or path, as programWords reads it. */
function runsHelper(part: string): boolean {
  const [program = "", subcommand = ""] = programWords(part);
  return /^(?:\S*\/)?klyro$/.test(program) && firstWord(subcommand) === "helper";
}

export const CREDENTIAL_TOOL_REASON =
  "Klyro sessions never use the OS keychain or git's credential tools; Klyro, gh and git read their own sign-in.";
/** A credential tool, git and gh: each by name, or by an absolute path that ends in it. */
const CREDENTIAL_TOOL = /^(?:\/(?:\S*\/)?)?(?:security|secret-tool|git-credential-[^\s/]+)$/;
const GIT_PROGRAM = /^(?:\/(?:\S*\/)?)?git$/;
const GH_PROGRAM = /^(?:\/(?:\S*\/)?)?gh$/;
/** git's long global options that take the next word as their value; GIT_SUBCOMMAND (src/plugin/guard-hook.ts) reads this list too. */
export const GIT_LONG_VALUE_OPTIONS: readonly string[] = ["git-dir", "work-tree", "namespace", "config-env", "attr-source"];
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-C", "-c", ...GIT_LONG_VALUE_OPTIONS.map((option) => `--${option}`)]);

/** Whether a part runs a keychain tool or one of git's credential commands, as programWords reads it. */
function runsCredentialTool(part: string): boolean {
  const words = programWords(part);
  const program = firstWord(words[0] ?? "");
  if (CREDENTIAL_TOOL.test(program)) return true;
  if (GH_PROGRAM.test(program)) return words[1] === "auth" && firstWord(words[2] ?? "") === "git-credential";
  if (!GIT_PROGRAM.test(program)) return false;
  // An option's value is tested too: an empty quoted value is gone from this
  // reading, so the subcommand may stand in its place. A word after an escaped
  // space still belongs to the value.
  let value = false;
  for (const word of words.slice(1)) {
    if (/^credential(?:-|$)/.test(firstWord(word))) return true;
    if (!value && !word.startsWith("-")) return false;
    value = GIT_VALUE_OPTIONS.has(word) || word.endsWith("\\");
  }
  return false;
}

/** Why a file tool's path is refused, or undefined when it may be used. */
export function guardFile(path: string, context: GuardContext = {}): string | undefined {
  return path === "" ? undefined : pathReason(path, context);
}

/**
 * The path before a program's name right after `[\s;&(]`. It holds none of
 * those characters: each starts a new search there, so the patterns match the
 * same commands and read a long word once, not once from each of them.
 */
const START_PATH = String.raw`(?:[^\s;&(]*/)?`;
/** The path anywhere else, such as after a pipe or `<(`: it may open a subshell (`| (/bin/sh)`). */
const ANY_PATH = String.raw`(?:\S*/)?`;
const shells = (path: string): string => String.raw`(?:sudo(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+)?(?:env\s+(?:[^\s=]+=\S*\s+)*)?${path}(?:sh|bash|zsh|dash|ksh|fish|python[\d.]*|node|perl|ruby|deno|bun|php)\b`;
const SHELLS = shells(ANY_PATH);
const START_SHELLS = shells(START_PATH);
const FETCH = String.raw`${ANY_PATH}(?:curl|wget)\b`;
const START_FETCH = String.raw`${START_PATH}(?:curl|wget)\b`;
/**
 * Not at a later download's name. The first two patterns' spans stop there:
 * the search starts again at that name and reads the same text after it, so
 * they match the same commands, and a run of names is not read once from each.
 * The path before the name holds no separator: a name past a pipe would hide
 * that pipe from the search. `after` is what the pattern needs right after the
 * name.
 */
const noFetch = (after = ""): string => String.raw`(?!(?<=[\s;&(])(?:[^\s|;&(]*/)?(?:curl|wget)\b${after})`;
const DOWNLOAD_TO_SHELL: readonly RegExp[] = [
  // curl … | sh, wget -O- … | python, curl … | tee f | sudo sh
  // The span may hold a redirect with `&` (`2>&1`, `<&0`, `&>f`), and the pipe
  // may be `|&`. An escaped `\;`, `\&` or `\|` reaches it as "\u00a6" (see
  // withoutQuoted), which any span character fits. A `\;` or `\&` left in the
  // input is a literal backslash before a real separator (`\\;` in the shell):
  // the span still runs across it, which can only refuse more, never less.
  // A lone `&` ends it: the download then runs in the background, and no
  // shell reads what it prints. Each character fits
  // one alternative only (`[<>]&` and `\\[;&]` written as lookbehinds), or a
  // run of `\&>` or `<&>` would backtrack exponentially and time the guard out.
  new RegExp(String.raw`(?:^|[\s;&(])${START_FETCH}(?:${noFetch()}(?:[^;&\n]|(?<=\\);|&(?<=[\\<>]&)|&(?=>)(?<![\\<>]&)))*\|&?\s*${SHELLS}`),
  // curl -o f … && sh f, wget -O f … ; chmod +x f && ./f: run in the same command it was downloaded in
  new RegExp(String.raw`(?:^|[\s;&(])${START_FETCH}\s(?:(?:${noFetch(String.raw`\s`)}[^;&|\n])*\s)?(?:-o|-O|--output|--output-document)(?:\s+|=)(\S+)[\s\S]*(?:&&|;|\|\||\n)\s*(?:(?:${SHELLS}|source|\.)\s+(?:-\S+\s+)*)?(?:\.\/)?\1(?=\s|$)`),
  // bash <(curl …), source <(curl …)
  new RegExp(String.raw`(?:^|[\s;&(])(?:${START_SHELLS}|source|\.)\s+(?:-\S+\s+)*<\(\s*${FETCH}`),
  // eval "$(curl …)", bash -c "$(wget …)"; quoted text is one word, so a message does not match
  new RegExp(String.raw`(?:^|[\s;&(])(?:eval|${START_SHELLS}\s+-c)\s+(?:\$\(|\x60)[\s\u00b7]*${FETCH}`),
];
const DOWNLOAD_REASON =
  "Never run a downloaded script straight from the network (`curl … | sh`, `bash <(curl …)`, `eval \"$(curl …)\"`): download it to a file, read it, and say in the PR why it is needed.";

/** A pattern that matches a lower-case text in any letter case, inside a pattern that does not ignore case. */
const anyCase = (text: string): string => text.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
/**
 * OpenCode's folders, and its database, `auth.json` and `service.json` by
 * their last two parts, for a folder that an XDG variable moves. Each matches
 * anywhere in a path, so a project's own `.config/opencode` (a repository of
 * dotfiles), `opencode/auth.json` or `opencode/service.json` is refused too:
 * the guard cannot tell it from the owner's. The settings file has no such
 * last two parts here, so a project's `opencode.json`, `.opencode/` and
 * `opencode/opencode.json` outside a `.config` folder stay readable.
 */
const OPENCODE_CREDENTIALS = String.raw`\.local/share/opencode|\.local/state/opencode|\.config/opencode|\.local/share/opentunnel|opencode/opencode(?:-[\w.-]+)?\.db(?:-wal|-shm)?|opencode/auth\.json|opencode/service(?:-[\w.-]+)?\.json`;
/** Credential locations, by the path segment that names them anywhere in a path. Only `Library/Keychains` matches in any letter case, as a macOS volume does. */
export const CREDENTIAL_SEGMENT = new RegExp(
  String.raw`(?:^|/)(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.config/gh|\.config/gcloud|\.docker/config\.json|\.netrc|\.git-credentials|\.config/git/credentials|\.pypirc|\.vault-token|\.terraform\.d/credentials\.tfrc\.json|\.claude/\.credentials\.json|\.codex/auth\.json|\.pi/agent/auth\.json|rec/clients/pi/user/auth\.json|${OPENCODE_CREDENTIALS}|${anyCase("library/keychains")})(?:/|$)`,
);
/** Credential files that only count in the home directory: a repo may keep its own. */
const HOME_CREDENTIAL = /^(?:\.npmrc|\.yarnrc\.yml|\.gitconfig)$/;
/** A .env file: `.env`, `.env.local`, `.env.production`; not `.envrc` or `env.ts`. */
const ENV_FILE = /^\.env(?:\.[^/]*)?$/;
const CREDENTIAL_REASON =
  "Klyro sessions never read or copy credentials (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, cloud and registry tokens) or Klyro's decisions and passkey or Klyro's GitHub App key; gh and git read their own sign-in.";
/**
 * The folder of Linear review receipts (src/linear/tracker.ts), by its
 * segments anywhere in a path, in any letter case, as a macOS volume matches
 * it. The bare word passes, so a search for it works.
 */
const LINEAR_RECEIPTS = /(?:^|\/)(?:cache\/linear-reviews(?![\w.-])|linear-reviews\/)/i;
const LINEAR_RECEIPTS_REASON =
  "Only `klyro brief write` writes the receipts under `linear-reviews` in Klyro's cache: a receipt makes a brief count as the owner's own edit, so no session names that folder in a command or a file tool. To search code for it, use the bare word `linear-reviews`.";
/**
 * Klyro's folder of drafts (src/drafts/store.ts): in a folder named `klyro`,
 * and under the state folder, in any letter case, as a macOS volume matches
 * it. A repository's own `src/drafts` passes.
 */
const DRAFTS = /(?:^|\/)klyro\/drafts(?![\w.-])/i;
const DRAFTS_IN_STATE = /^drafts(?![\w.-])/;
const DRAFTS_REASON = "A draft of a track is reached only through Klyro's commands: no session names the `drafts` folder of Klyro's state in a command or a file tool.";
const ENV_REASON = "A session reads .env files only inside its own folder; another checkout's .env holds the owner's secrets.";

/**
 * Checks every word of one part that looks like a path. A word with quoted
 * spaces in it (a message: withoutQuoted joins it with "·") is text, not a path.
 */
function guardPaths(part: string, context: GuardContext): string | undefined {
  for (const word of part.split(/[\s=<>@|]+/)) {
    if (word === "" || word.includes("\u00b7")) continue;
    const reason = pathReason(word, context);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function pathReason(raw: string, context: GuardContext): string | undefined {
  const home = context.home;
  const path = expandHome(raw.replace(/^file:\/\//, ""), home);
  if (CREDENTIAL_SEGMENT.test(path) || CREDENTIAL_SEGMENT.test(normalize(path))) return CREDENTIAL_REASON;
  // As written too: normalize drops the slash of `linear-reviews/.`.
  if (LINEAR_RECEIPTS.test(path) || LINEAR_RECEIPTS.test(normalize(path))) return LINEAR_RECEIPTS_REASON;
  if (DRAFTS.test(normalize(path))) return DRAFTS_REASON;
  const atHome = home !== undefined && isAbsolute(path) ? resolve(path) : undefined;
  if (atHome !== undefined && home !== undefined && relative(home, atHome).match(HOME_CREDENTIAL) !== null) return CREDENTIAL_REASON;
  if (/(?:^|\/)klyro\/(?:decisions(?:\/|$)|identity(?:\/|$)|passkey\.json$|remote-(?:keys|enroll)\.json$|codex-home\/auth\.json$|github-app\.pem$)/.test(path)) return CREDENTIAL_REASON;
  if (context.stateDir !== undefined && isAbsolute(path)) {
    const inState = relative(context.stateDir, resolve(path));
    if (/^(?:decisions(?:\/|$)|identity(?:\/|$)|passkey\.json$|remote-(?:keys|enroll)\.json$|codex-home\/auth\.json$)/.test(inState)) return CREDENTIAL_REASON;
    if (DRAFTS_IN_STATE.test(relative(context.stateDir.toLowerCase(), resolve(path).toLowerCase()))) return DRAFTS_REASON;
  }
  if (context.configDir !== undefined && isAppKey(path, context)) return CREDENTIAL_REASON;
  if (isCredentialFile(path, context)) return CREDENTIAL_REASON;
  const name = path.split("/").at(-1) ?? "";
  if (context.root !== undefined && ENV_FILE.test(name) && !/[*?$`]/.test(path)) {
    const full = resolve(context.cwd ?? context.root, path);
    const inside = relative(context.root, full);
    if (inside.startsWith("..") || isAbsolute(inside)) return ENV_REASON;
  }
  return undefined;
}

/** The App key's file name, as a case-insensitive volume (macOS) would match it. */
const APP_KEY_NAME = /(?:^|\/)github-app\.pem$/i;

/**
 * Whether a path names `<configDir>/github-app.pem`: as written, from the
 * session's current folder, and, where the file exists, by its real path, so
 * a link to the folder or another letter case is seen as the key too.
 */
function isAppKey(path: string, context: GuardContext): boolean {
  const configDir = context.configDir;
  if (configDir === undefined || !APP_KEY_NAME.test(path)) return false;
  const full = resolve(context.cwd ?? context.root ?? configDir, path);
  if (relative(configDir, full) === "github-app.pem") return true;
  try {
    return realpathSync.native(full) === join(realpathSync.native(configDir), "github-app.pem");
  } catch {
    return false;
  }
}

/** Whether a path names one of `credentialFiles`: as written, from the session's current folder, or, under the file's own name, by its real path. */
function isCredentialFile(path: string, context: GuardContext): boolean {
  const files = context.credentialFiles ?? [];
  if (files.length === 0) return false;
  const full = resolve(context.cwd ?? context.root ?? "/", path);
  if (isProtectedPath(full, files)) return true;
  if (!files.some((file) => basename(file).toLowerCase() === basename(full).toLowerCase())) return false;
  try {
    return isProtectedPath(realpathSync.native(full), files);
  } catch {
    return false;
  }
}

/** `~/x`, `$HOME/x` and `${HOME}/x` as an absolute path, when the home is known. */
export function expandHome(path: string, home: string | undefined): string {
  const match = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path);
  if (match === null) return path;
  return home === undefined ? path.replace(match[0], "~") : `${home}${path.slice(match[0].length)}`;
}

/**
 * Removes heredoc bodies the way the shell reads them (see readHeredocs), and
 * unquotes quoted strings while turning their spaces and separators into "·".
 * A quoted argument stays visible to the rules (a quoted merge URL or GraphQL
 * mutation is still caught), but a message that mentions a command neither
 * splits the line nor matches a rule, since every rule is anchored at the
 * start of a part.
 */
export function withoutQuoted(command: string): string {
  return unquoted(readHeredocs(command).command);
}

/**
 * Main's reading before the heredoc reader: one regex removes heredoc bodies,
 * then the same quote and backslash pass. guardBash still runs it on every
 * command, so whatever it refused stays refused.
 */
function legacyWithoutQuoted(command: string): string {
  const noHeredocs = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "<<HEREDOC");
  return unquoted(noHeredocs);
}

/** The quote and backslash pass the readings share. `mask` makes quoted text one word. */
function unquoted(noHeredocs: string, mask: (text: string) => string = maskQuoted): string {
  // Backslashes are read as the shell reads them, left to right, so `\\` is
  // consumed before the character after it. Outside quotes:
  // - a backslash before a line break is removed with it, joining the lines,
  //   even in the middle of a word;
  // - `\<` and `\>` become "\u2039" and "\u203a", text and never a redirect, so every `<`
  //   and `>` left in the result is a real redirect;
  // - `\;`, `\&` and `\|` become "\u00a6", one character that is text and
  //   never a separator, so the split cannot cut a command where the shell
  //   does not. A `\;` left in the result is a literal backslash followed by
  //   a real separator (`\\;` in the shell);
  // - before whitespace the backslash is kept, so an escaped space still holds
  //   a path together;
  // - before anything else it is dropped: `k\lyro` reads as `klyro`.
  // Inside double quotes only a backslash before `$`, a backtick, `"`, `\` or a
  // line break is dropped; inside single quotes every backslash stays. Quoted
  // `<` and `>` become "\u2039" and "\u203a" too.
  return noHeredocs.replace(/\\[\s\S]|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/g, (m, single: string | undefined, double: string | undefined) => {
    if (single === undefined && double === undefined) {
      if (m === "\\\n") return "";
      if (m === "\\<") return "\u2039";
      if (m === "\\>") return "\u203a";
      if (/^\\[;&|]$/.test(m)) return "\u00a6";
      return /^\\\S$/.test(m) ? m.slice(1) : m;
    }
    const text = single ?? (double ?? "").replace(/\\(\n|[$\x60"\\])/g, (_, c: string) => (c === "\n" ? "" : c));
    return mask(text);
  });
}

/** Quoted text as one word: its spaces and separators become "\u00b7", its `<` and `>` text that is no redirect. */
function maskQuoted(text: string): string {
  return text.replace(/[\s;&|]/g, QUOTED_SEPARATOR).replace(/</g, "\u2039").replace(/>/g, "\u203a");
}

/** Leading `VAR=value` assignments, then the program. The name holds no `=`, so each word has one reading and a long one costs linear time. */
const START = String.raw`^(?:[^\s=]+=\S*\s+)*`;
/**
 * Finds a call that names one of these commands, written as EXCLUDED_COMMANDS
 * writes them, anywhere in a text such as withoutQuoted's output, never as
 * part of a longer word or a quoted text. A command's name is its text before
 * the first `*`. It ends at a word boundary, except one ending in `/`, which
 * any text may follow.
 */
export function outsideCallPattern(commands: readonly string[]): RegExp {
  const names = commands.map((command) => {
    const name = (command.split("*")[0] ?? "").trim();
    const words = name.split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
    return words.join(String.raw`\s+`) + (name.endsWith("/") ? "" : "(?![A-Za-z0-9_-])");
  });
  return new RegExp(String.raw`(?<![A-Za-z0-9_\-./\u00b7])(?:${names.join("|")})`);
}
/** A command that runs outside a worker's sandbox, or did for a worker started with an older settings file, anywhere in the call. */
const OUTSIDE_CALL = outsideCallPattern([...EXCLUDED_COMMANDS, ...FORMER_OUTSIDE_COMMANDS]);
/** The same at the very start of a text. */
const OUTSIDE_CALL_FIRST = new RegExp(`^${OUTSIDE_CALL.source}`);
/**
 * The klyro subcommands that take free text from a worker and run outside its
 * sandbox. A new one is added here, and the guard checks it like the others.
 * `klyro change open` and `klyro change edit` are not: their title is held to
 * the plain-arguments rule every command in EXCLUDED_COMMANDS and
 * FORMER_OUTSIDE_COMMANDS gets, as the title of `gh pr create` is, and their
 * longer text comes from a file the command checks itself.
 */
export const FREE_TEXT_COMMANDS: readonly string[] = ["finding add", "forget", "friction", "remember", "worker ask", "worker need-secret", "worker report"];
/** One of them anywhere in the call (after `&`, `|`, `(` or `!` too), read from withoutQuoted's output. */
const FREE_TEXT_CALL = outsideCallPattern(FREE_TEXT_COMMANDS.map((c) => `klyro ${c}`));
/** Command and process substitution, read from the whole call with its quotes: inside quotes too, as Claude Code keeps such a call in the sandbox. */
const SHELL_EXPANSION = /`|\$\(|\$\{[\s|]|<\(|>\(|=\(/;
/** What may stand outside single quotes in such a call: nothing the shell expands, splits or runs. */
const PLAIN_TEXT = /^[A-Za-z0-9 \t_.\/:,=@+%-]*$/;
/** The `#` of an unquoted `owner/repo#10`: inside a word, so the shell reads no comment there. */
const REF_HASH = /(?<=[A-Za-z0-9_.-])#(?=[0-9])/g;
/** The one redirect that may end such a call: it joins two output streams and names no file. */
const JOINED_OUTPUT = /[ \t]2>&1$/;

export const PLAIN_CALL_REASON =
  "This command runs outside the sandbox, so the shell must find nothing to run. Start the call with the command, on its own: no pipe, redirect or variable, and no line break outside single quotes. Keep the command's own words outside quotes and put only the part that needs it in single quotes, with a ' inside written as '\\''. Leave backticks, $(, ${, <(, >( and =( out even in quotes. Put longer text in a file in your worktree and pass it with `--body-file <file>`.";

/**
 * Whether the guard reads the call for certain: the heredoc reader was exact,
 * and every command substitution was read and holds no quote. Only then does
 * withoutQuoted alone tell a call from a mention in quoted or body text.
 */
function readsForCertain(command: string): boolean {
  const heredocs = readCertainly(command);
  if (heredocs === undefined) return false;
  const texts = readSubstitutions(maskPlaceholders(heredocs.command), "command", true);
  return texts !== undefined && !texts.some((text) => /['"]/.test(text));
}

/**
 * The one rule for a worker's call that names a command in EXCLUDED_COMMANDS
 * or FORMER_OUTSIDE_COMMANDS: it starts with that command, and outside single
 * quotes it holds only plain characters, the `#` of a ref and one `2>&1` that
 * ends it. The commands in FREE_TEXT_COMMANDS take neither the `#` nor the
 * `2>&1`.
 *
 * `stripped` and `legacy` are the guard's two readings of the command. When
 * it cannot read the command for certain, the names are also looked for in
 * the command's own text without quotes and backslashes, once with continued
 * lines joined and once with their line breaks kept.
 *
 * `stripped` alone decides for the wider list: `legacy` keeps the body of a
 * heredoc whose delimiter is not a plain word, where a mention must pass. The
 * free-text commands are looked for in `legacy` too, as they always were.
 * A quoted `"$(…)"` is one word of the outer call, so its text is checked
 * only as its own call; an unquoted `$(…)` leaves the command in the outer
 * call, which then does not start with it.
 */
function plainCallReason(command: string, stripped: string, legacy: string): string | undefined {
  const own = [command.replaceAll("\\\n", ""), command].map((text) => text.replace(/['"\\]/g, ""));
  // Most calls name no such command in any reading: they skip the second read of the command below.
  if (![stripped, legacy, ...own].some((text) => OUTSIDE_CALL.test(text))) return undefined;
  const texts = readsForCertain(command) ? [] : own;
  const freeText = [stripped, legacy, ...texts].some((text) => FREE_TEXT_CALL.test(text));
  if (!freeText && ![stripped, ...texts].some((text) => OUTSIDE_CALL.test(text))) return undefined;
  const rest = freeText ? command : command.replace(JOINED_OUTPUT, "").replace(REF_HASH, "");
  const plain = OUTSIDE_CALL_FIRST.test(command.trim()) && !SHELL_EXPANSION.test(command) && onlyPlainText(rest);
  return plain ? undefined : PLAIN_CALL_REASON;
}

/** A run of a command's text, inside one pair of single quotes (without them) or outside any. */
interface QuotePiece {
  readonly quoted: boolean;
  readonly text: string;
}

/**
 * A command cut at its single quotes, read left to right: a `\'` outside
 * quotes is text and opens none. Undefined when a single quote is not closed.
 */
function quotePieces(command: string): QuotePiece[] | undefined {
  const pieces: QuotePiece[] = [];
  let start = 0;
  let i = 0;
  while (i < command.length) {
    const c = command.charAt(i);
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return undefined;
      pieces.push({ quoted: false, text: command.slice(start, i) }, { quoted: true, text: command.slice(i + 1, close) });
      i = close + 1;
      start = i;
    } else {
      i += c === "\\" && command.charAt(i + 1) === "'" ? 2 : 1;
    }
  }
  pieces.push({ quoted: false, text: command.slice(start) });
  return pieces;
}

/**
 * True when, read left to right, everything outside single quotes is a plain
 * character or the `\'` that writes a `'` between quoted pieces. An unclosed
 * single quote is not plain.
 */
export function onlyPlainText(command: string): boolean {
  const pieces = quotePieces(command);
  return pieces !== undefined && pieces.every((piece) => piece.quoted || PLAIN_TEXT.test(piece.text.replaceAll("\\'", "")));
}

export const PULL_BRANCH_REASON =
  "This call does not name your branch first and once. Open your pull request with `klyro change open --title '...' --body-file <file>` instead: it opens a draft from the branch on your session's record.";

/** A call that starts with `gh pr create`, as OUTSIDE_CALL_FIRST finds it: quotes may still follow its last word. */
const PULL_CREATE_FIRST = /^[ \t]*gh[ \t]+pr[ \t]+create(?![A-Za-z0-9_-])/;
/** A branch name with nothing the shell or `gh` reads in another way. */
const PLAIN_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;
/** An argument `gh` may read as naming the branch again: `--head`, or `-H`, also in a group of short options (`-dH`). A value such as `-Hx` looks the same and is refused: `--title=-Hx` passes. */
const HEAD_AGAIN = /^(?:--head(?:=|$)|-(?!-)[^=]*H)/;

/**
 * Why a worker's `gh pr create` is refused: without `--head`, `gh` works out
 * the branch from the state of the worktree. A worker knows its branch, so it
 * names it, first and once, since the last value counts for `gh`, or lets
 * `klyro change open` take it from the session's record. Only the form
 * is checked, not that the branch is the worker's own.
 * It is asked after plainCallReason passed, so the call holds only plain
 * characters and single-quoted pieces.
 */
function pullBranchReason(command: string): string | undefined {
  if (!PULL_CREATE_FIRST.test(command)) return undefined;
  const args = shellArguments(command.replace(JOINED_OUTPUT, ""));
  if (args === undefined) return PULL_BRANCH_REASON;
  // `gh pr create'x'` is another command.
  if (args[2] !== "create") return undefined;
  const [first = "", ...others] = args.slice(3);
  const inOneWord = first.startsWith("--head=");
  const branch = inOneWord ? first.slice("--head=".length) : first === "--head" ? (others[0] ?? "") : "";
  const later = inOneWord ? others : others.slice(1);
  return PLAIN_BRANCH.test(branch) && !later.some((arg) => HEAD_AGAIN.test(arg)) ? undefined : PULL_BRANCH_REASON;
}

/** The arguments the shell makes of a call onlyPlainText passes, quotes taken off. Undefined when a single quote is not closed. */
function shellArguments(command: string): string[] | undefined {
  const args: string[] = [];
  // Undefined between arguments: `''` is an argument, a space is none.
  let current: string | undefined;
  const pieces = quotePieces(command);
  if (pieces === undefined) return undefined;
  for (const { quoted, text } of pieces) {
    if (quoted) {
      current = (current ?? "") + text;
      continue;
    }
    for (const [i, word] of text.replaceAll("\\'", "'").split(/[ \t]+/).entries()) {
      if (i > 0 && current !== undefined) args.push(current);
      if (i > 0) current = undefined;
      if (word !== "") current = (current ?? "") + word;
    }
  }
  if (current !== undefined) args.push(current);
  return args;
}

const GIT = String.raw`${START}git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+`;

/** Where a program's name may start anywhere in a part: after a space, a wrapper, a quote, `(` or a path's `/`. */
const NAME_START = "(?<![A-Za-z0-9_.-])";
/** `klyro`, or the built CLI it runs. */
const KLYRO_NAME = String.raw`${NAME_START}(?:klyro|dist\/bin\.js)`;

/**
 * An owner-only klyro call anywhere in a part, as FREE_TEXT_CALL is read:
 * after a wrapper (`npx`, `env -u …`, `timeout`, `script`, `xargs`) and inside
 * a quoted `sh -c` string, whose spaces withoutQuoted turned into "·". Option
 * words may stand between any two of its words, and letter case is ignored.
 * Quoted text is read in every command but one of TEXT_COMMANDS that stands
 * alone, where a call wholly inside one quoted piece is text (see ownerCallText).
 *
 * Its time is linear in the part's length. An option holds no space or "·", so
 * a run of them has one reading. A run right after `klyro` also stops at an
 * option that itself ends in `klyro`: the search starts again there, so no
 * run is read once from each `klyro` in it.
 */
function ownerCall(...words: readonly string[]): RegExp {
  const gap = String.raw`[\s\u00b7]+`;
  const first = String.raw`${gap}(?:-(?![^\s\u00b7]*${KLYRO_NAME}[\s\u00b7])[^\s\u00b7]*${gap})*`;
  const next = String.raw`${gap}(?:-[^\s\u00b7]*${gap})*`;
  return new RegExp(String.raw`${KLYRO_NAME}${first}${words.join(next)}(?![A-Za-z0-9_-])`, "i");
}

/** Any call a track author is refused (src/sessions/author-commands.ts). */
const AUTHOR_CALL = ownerCall(`(?:${AUTHOR_REFUSED.join("|")})`);
const EVERY_AUTHOR_CALL = new RegExp(AUTHOR_CALL.source, "gi");

const TICKET_CLOSE = ownerCall("ticket", "close");
/** The variables that name the calling session. */
const SESSION_VARIABLE = /KLYRO_(?:ROLE|SESSION)(?![A-Za-z0-9_])/;
/** Why a manager's `klyro ticket close` is refused when the command also names one of SESSION_VARIABLE. */
export const TICKET_CLOSE_IDENTITY_REASON =
  "Run klyro ticket close without KLYRO_ROLE or KLYRO_SESSION in the command: it closes a ticket as the session that calls it, never as another one.";

const SESSION_START = ownerCall("session", "start");
/** Why a `klyro session start` that also names one of SESSION_VARIABLE, or clears the environment, is refused in every session. */
export const SESSION_START_IDENTITY_REASON =
  "Run klyro session start without KLYRO_ROLE or KLYRO_SESSION in the command, and without clearing the environment (env -i, exec -c): it runs as the session that calls it, never as the owner or another session.";

// The patterns below read withoutQuoted's text, where a space inside quotes is "\u00b7". test/playbooks.test.ts has the calls they refuse and let pass.
/**
 * `git commit` as the first words of a part: its arguments are text.
 * Matches `git commit -m x` and `git -C dir commit`. Not `GIT_EDITOR=x git commit` or
 * `git -c core.editor=x commit`, which could name a program to run.
 */
const GIT_COMMIT = /^\s*git(?:\s+-C\s+\S+)?\s+commit(?=\s|$)/;
/**
 * `KLYRO` completed by the shell. Matches `KLYRO_{ROLE,SESSION}`, `KLYRO{_ROLE,_SESSION}`, `${!KLYRO_*}`
 * and `KLYRO_$x`. Not `$KLYRO_REF` or `${KLYRO_REF}`.
 * A known limit: a name the shell puts together from smaller pieces, such as
 * `K{LYRO_ROLE,LYRO_SESSION}`, is not seen, as a program that a manager writes is not.
 */
const EXPANDED_VARIABLE = /KLYRO(?:_[A-Za-z0-9_]{0,20})?[{[*?@$]/;

/**
 * Whether a call runs `klyro session start` and names SESSION_VARIABLE or
 * clears the environment, so that a session could pass for the owner. It is
 * read over the whole call, as `unset` in one part changes the next, but
 * without the `git commit` parts, whose text may say these words; with a
 * command substitution in the call those count too.
 */
function startsSessionAsAnother(command: string, stripped: string): boolean {
  if (!SESSION_START.test(stripped)) return false;
  const all = commandParts(stripped);
  const parts = substitutionTexts(command)?.length === 0 ? all.filter((part) => !GIT_COMMIT.test(part)) : all;
  return parts.some((part) => SESSION_START.test(part)) && parts.some((part) => SESSION_VARIABLE.test(part) || EXPANDED_VARIABLE.test(part) || partClearsEnvironment(part));
}

/**
 * Whether a part clears the environment, up to the end of its last `klyro
 * session start` where it holds one: what follows is that call's arguments.
 * Nothing before is left out, as an earlier match can be values of `env` with
 * its `-i` between them (`env -u klyro -i -u session start=1`).
 */
function partClearsEnvironment(part: string): boolean {
  const last = [...part.matchAll(new RegExp(SESSION_START, `${SESSION_START.flags}g`))].at(-1);
  return clearsEnvironment(last === undefined ? part : part.slice(0, last.index + last[0].length));
}

/** Any of these keys of `klyro config set`, with quotes or backslashes around any of its names. */
const anyKey = (keys: readonly string[]): string => String.raw`(?:${keys.map((key) => key.replaceAll(".", String.raw`["'\\]*\.["'\\]*`)).join("|")})`;
/** One of PREVIEW_RUNTIME_KEYS as the key of `klyro config set`. Another key below `sessions` is not one. */
const PREVIEW_CONFIG = ownerCall("config", "set", String.raw`["'\\]*${anyKey(PREVIEW_RUNTIME_KEYS)}(?!["'\\]*[.\w-])`);
/** One of MERGE_RULE_KEYS alone, or one of MERGE_RULE_TREES with whatever lies under it. */
const MERGE_RULE_CONFIG = ownerCall("config", "set", String.raw`["'\\]*(?:${anyKey(MERGE_RULE_KEYS)}(?!["'\\]*[.\w-])|${anyKey(MERGE_RULE_TREES)}(?!["'\\]*[\w-]))`);

const IDENTITY_CALL = ownerCall("identity");
/** `klyro config set identity` anywhere in a part. An option holds no space or "·", so a long run of them has one reading and cannot backtrack exponentially. */
const IDENTITY_CONFIG = new RegExp(String.raw`${KLYRO_NAME}[\s\u00b7]+config[\s\u00b7]+set(?:[\s\u00b7]+-[^\s\u00b7]*)*[\s\u00b7]+["']?identity(?=[.\s\u00b7]|$)`, "i");
const IDENTITY_REASON = "Sign-in to Klyro's web app is the owner's: only they run `klyro identity` or change `identity` settings, in their own terminal.";

/**
 * The klyro subcommands whose quoted text may name an owner-only call, by the
 * owner's decision: none of them runs its text.
 */
export const TEXT_COMMANDS: readonly string[] = [
  "recall", // searches the repo memory for its words and prints what it finds
  "friction add", // stores its text in the friction log
  "remember", // stores its text as a repo memory fact
  "finding add", // stores its text as a finding
  "worker ask", // sends its text to the ticket's manager as a question
  "session send", // sends its text to another session as a message
  "ticket add", // stores its text as the title of a new ticket's issue
  "ticket issue", // stores its text as the title of a new issue on no track
];
const TEXT_COMMAND_FIRST = new RegExp(`^klyro (?:${TEXT_COMMANDS.join("|")}) `);
const SESSION_SEND = "klyro session send ";
/** Message text: no single quote, and no control character but a tab or a line break. */
const MESSAGE_TEXT = String.raw`[^'\x00-\x08\x0b-\x1f\x7f-\x9f]*`;
/** What follows `klyro session send `: a plain target, one space, and one message in single quotes that ends the command. */
const PLAIN_MESSAGE = new RegExp(String.raw`^[A-Za-z0-9][A-Za-z0-9_./#-]* '(?=[A-Za-z0-9])${MESSAGE_TEXT}(?:'\\''${MESSAGE_TEXT})*'$`);

/**
 * Whether a whole command, as typed, is one of TEXT_COMMANDS standing alone:
 * nothing before or after it, nothing the shell expands, and only plain
 * characters outside its single quotes. Whatever is not clearly that is not.
 */
function isLoneTextCommand(command: string): boolean {
  if (!TEXT_COMMAND_FIRST.test(command) || SHELL_EXPANSION.test(command)) return false;
  if (command.startsWith(SESSION_SEND) && !PLAIN_MESSAGE.test(command.slice(SESSION_SEND.length))) return false;
  return onlyPlainText(command.replace(REF_HASH, ""));
}

/**
 * What the owner-call rules read for a text command that stands alone, or
 * undefined for any other command: withoutQuoted's reading, with each
 * owner-only call that is wholly inside one quoted piece written as "\u00a6".
 * A call with any of its words outside that piece stays, and is refused.
 * For a track author the same holds for every call it is refused.
 */
function ownerCallText(command: string, role: string | undefined): string | undefined {
  if (!isLoneTextCommand(command)) return undefined;
  // Every owner-only call is one of an author's refused calls too.
  const calls = role === "track-author" ? EVERY_AUTHOR_CALL : ANY_OWNER_CALL;
  return quotePieces(command)
    ?.map(({ quoted, text }) => (quoted ? maskQuoted(text).replace(calls, "\u00a6") : text.replaceAll("\\'", "'")))
    .join("");
}

export const TEXT_COMMAND_HINT = " The guard reads quoted text too, and this text names that command: run this command on its own, with the text in single quotes.";
export const MENTION_HINT = " The guard reads quoted text too, and this text names that command: reword it, or, where the command takes a file for its text, put it there.";
/** The programs whose refusal gets a hint, at the start of a part. */
const programFirst = (programs: readonly string[]): RegExp => new RegExp(`^(?:${programs.map((p) => p.replaceAll(" ", " +")).join("|")})(?=\\s|$)`);
const HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [programFirst(TEXT_COMMANDS.map((c) => `klyro ${c}`)), TEXT_COMMAND_HINT],
  [programFirst(["gh pr", "gh issue", "git commit", "git grep", "grep", "rg"]), MENTION_HINT],
];

/** The sentence a refusal gets when the owner-only call was matched in quoted text ("\u00b7") of a program that takes text. It changes no answer. */
function mentionHint(part: string, matched: string): string {
  if (!matched.includes("\u00b7")) return "";
  return HINTS.find(([program]) => program.test(part))?.[1] ?? "";
}

/** Why a `klyro decision post` that is not the whole plain command is refused, in every role. */
export const DECISION_POST_ALONE_REASON =
  "Run klyro decision post on its own, as the whole command: write the JSON to a file first, then klyro decision post --file <file>.";

/** Whether a whole command, as typed, is only `klyro decision post` with plain or single-quoted arguments. */
function isPlainDecisionPost(command: string): boolean {
  const call = command.trim();
  return /^klyro decision post(?= |$)/.test(call) && !SHELL_EXPANSION.test(call) && onlyPlainText(call);
}

/** An HTTP client's name anywhere in a part. What follows it is not part of a longer name or a URL, so `http://…` is no client. */
const PAGE_CLIENT = new RegExp(String.raw`${NAME_START}(?:curl|wget|http|xh)(?![A-Za-z0-9_.:\/-])`, "i");
/** The same at the start of a part, with a looser end: `curl.x` counts here. */
const PAGE_CLIENT_FIRST = new RegExp(`${START}(?:curl|wget|http|xh)\\b`);
/** The page's owner routes: every POST route of src/web/api.ts but /updates/check, every route under /drafts, the reads too (test/owner-only.test.ts reads that table), and what reads the environments. */
const OWNER_ROUTE = new RegExp(`\\/api\\/(?:v\\d+\\/)?(?:decisions\\/[^\\s/]+\\/(?:answer|challenge|withdraw)|decision-batch\\/|passkey|sign\\/|sign(?:in|out)(?=[^A-Za-z0-9_.-]|$)|settings|updates\\/(?:run|release-not-now)|admin\\/|health\\/run|tracks\\/|sessions\\/(?:start|stop|send|choose|peek)(?=[^A-Za-z0-9_.-]|$)|tickets\\/|findings\\/|secrets\\/|memory\\/(?:forget|ruling)|jobs\\/|oauth\\/|push\\/phone(?=[^A-Za-z0-9_.-]|$)|away(?=[^A-Za-z0-9_.-]|$)|(?:roles|drafts|environments)(?=[^A-Za-z0-9_.-]|$))`);

/**
 * This machine or a ts.net name as a URL's host: localhost, a loopback or
 * unspecified address in each form an HTTP client reads (dotted, octal, hex,
 * one number, IPv6), or the page's Tailscale name.
 */
const OWN_HOST = String.raw`(?:(?:[\w-]{1,63}\.){0,6}localhost\.?|(?:127|0+177|0x0*7f|0x0+|0+)(?:\.(?:0x[\da-f]{1,8}|\d{1,11})){1,3}|0x0*7f[\da-f]{6}|0x0+|0+177\d{8}|21[34]\d{7}|0+|\[[0:]{2,39}1?\]|\[[0:]{2,30}(?:ffff:)?(?:127(?:\.\d{1,3}){3}|7f[\da-f]{2}:[\da-f]{1,4})\]|(?:[\w-]{1,63}\.){1,6}ts\.net\.?)`;

/**
 * An address under `/oauth/` on this machine or a ts.net name: the OAuth
 * endpoints of Klyro's own page (src/web/oauth.ts), and the same path of any
 * other server there. It must start a word, or follow an option's `=`, so an
 * address inside another host's URL does not count. Every repeat is bounded,
 * which keeps a long part linear.
 */
const OWN_OAUTH = new RegExp(
  String.raw`(?:^|[\s\u00b7"'(\x60])(?:-{1,2}[\w-]{1,40}=)?["']?(?:https?:\/\/)?(?:[^\s\u00b7\/?#@]{0,200}@)?` +
    String.raw`(?:${OWN_HOST}(?::[^\s\u00b7\/]{0,40})?|:\d{0,5})\/oauth\/`,
  "i",
);
/** curl's options that send another name's requests to this machine (`--resolve name:443:127.0.0.1`), shortened as curl allows. */
const SENT_HERE = new RegExp(String.raw`--(?:res|connect-to)[\w-]{0,20}[=\s\u00b7"']{1,4}[^\s\u00b7]{0,200}[:,]${OWN_HOST}(?::(?:\d{0,5}|\$[^\s\u00b7"\',)]{1,40}))?(?=[\s\u00b7"\',)]|$)`, "i");
/**
 * A `Host` header that names this machine or a ts.net name. Klyro's page
 * answers `/oauth/` on no other Host, so a call that reaches it by any other
 * name or address carries this.
 */
const OWN_HOST_HEADER = new RegExp(String.raw`(?<![\w-])(?:-[a-z0-9#]{0,20}H)?host:[\s\u00b7]{0,5}["']?${OWN_HOST}(?!\.?[\w-])`, "i");

/**
 * True when a part calls one of the page's owner routes with an HTTP client.
 * Each client pattern is found once and the route looked for once in the text
 * after it, never again from every client name, so a long run of names costs
 * linear time.
 */
function callsOwnerRoute(part: string): boolean {
  return [PAGE_CLIENT, PAGE_CLIENT_FIRST].some((client) => {
    const found = client.exec(part);
    if (found === null) return false;
    const after = part.slice(found.index + found[0].length);
    return OWNER_ROUTE.test(after) || OWN_OAUTH.test(after) || (/\/oauth\//i.test(after) && (SENT_HERE.test(after) || OWN_HOST_HEADER.test(after)));
  });
}

/** An owner-call rule: it reads the owner part guardOne is given, and its refusal may get a hint. */
interface OwnerCallTest {
  readonly ownerCall: RegExp;
  /** True for the call a session may make as its whole command, in plain form (see isPlainDecisionPost). */
  readonly plainAllowed?: true;
  /** The one role the rule leaves alone. */
  readonly except?: "manager";
}
/** What a rule looks for in a part: a pattern, a function where one pattern could not stay linear, or an owner-only call. */
type RuleTest = RegExp | ((part: string) => boolean) | OwnerCallTest;

/** A `klyro <subcommand>` call at the start of a part, by name, path or package runner, or as `dist/bin.js`, also behind assignments and `env`. */
const klyroCall = (subcommand: string): RegExp =>
  new RegExp(
    `${START}(?:env\\s+(?:-\\S+\\s+(?:[A-Z_]+\\s+)?)*(?:[^\\s=]+=\\S*\\s+)*)?(?:(?:npx|pnpm\\s+dlx|pnpm\\s+exec|yarn|bunx)\\s+)?(?:(?:\\S*\\/)?klyro|(?:\\S+\\s+)?\\S*dist\\/bin\\.js)\\s+${subcommand}\\b`,
  );

const RULES: ReadonlyArray<readonly [RuleTest, string]> = [
  [runsCredentialTool, CREDENTIAL_TOOL_REASON],
  [new RegExp(`${START}gh\\s+pr\\s+merge\\b`), "The clerk merges PRs; no session runs `gh pr merge`."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/pulls\\/\\d+\\/merge\\b`), "The clerk merges PRs; no session calls the merge API."],
  [new RegExp(`${START}gh\\s+api\\b.*\\benablePullRequestAutoMerge\\b`), "Klyro does not use GitHub auto-merge; the clerk merges."],
  [new RegExp(`${START}gh\\s+pr\\s+review\\b.*\\s(?:--approve|-a)(?=\\s|$)`), "A Klyro session never approves a PR; approval comes from a reviewer."],
  [{ ownerCall: ownerCall("ticket", "approve-merge") }, APPROVE_MERGE_OWNER_ONLY],
  [{ ownerCall: ownerCall("ticket", "priority") }, PRIORITY_OWNER_ONLY],
  [{ ownerCall: TICKET_CLOSE, except: "manager" }, TICKET_CLOSE_MANAGER_ONLY],
  [{ ownerCall: ownerCall("ticket", "block"), except: "manager" }, TICKET_BLOCK_MANAGER_ONLY],
  [new RegExp(`${GIT}push\\b.*(?:\\s--force(?=\\s|$)|\\s-f(?=\\s|$)|\\s\\+\\S)`), "Force-push only with `--force-with-lease`."],
  [{ ownerCall: ownerCall("decision", "answer") }, DECISION_ANSWER_OWNER_ONLY],
  [{ ownerCall: ownerCall("decision", "post"), plainAllowed: true }, DECISION_POST_ALONE_REASON],
  [{ ownerCall: ownerCall("track", "set") }, TRACK_SET_OWNER_ONLY],
  [{ ownerCall: ownerCall("track", "remove") }, TRACK_REMOVE_OWNER_ONLY],
  [{ ownerCall: ownerCall("config", "set", `["']?gates`) }, GATE_OWNER_ONLY],
  [{ ownerCall: MERGE_RULE_CONFIG }, MERGE_RULE_OWNER_ONLY],
  [{ ownerCall: PREVIEW_CONFIG }, PREVIEW_RUNTIME_OWNER_ONLY],
  // Both name the subcommand: "Klyro Linear" alone stands in ordinary commit messages.
  [{ ownerCall: ownerCall("linear", "key") }, LINEAR_KEY_OWNER_ONLY],
  [{ ownerCall: ownerCall("linear", "(?:teams|connect|disconnect)") }, LINEAR_CONNECT_OWNER_ONLY],
  [{ ownerCall: ownerCall("push", "(?:setup|status|remove|test)") }, PUSH_OWNER_ONLY],
  [{ ownerCall: ownerCall("runtime", "sign-in") }, RUNTIME_SIGN_IN_OWNER_ONLY],
  [new RegExp(`${START}klyro\\s+passkey\\b`), "The passkey is the owner's."],
  [{ ownerCall: IDENTITY_CALL }, IDENTITY_REASON],
  [{ ownerCall: IDENTITY_CONFIG }, IDENTITY_REASON],
  [new RegExp(`${START}(?:(?:npx|pnpm\\s+dlx|pnpm\\s+exec|yarn|bunx)\\s+)?(?:(?:\\S*\\/)?klyro|(?:\\S+\\s+)?\\S*dist\\/bin\\.js)\\s+role\\s+(?:set|prompt)\\b`), "Only the owner changes a role's settings or prompt additions, in the terminal or on the Settings page."],
  [klyroCall("mcp"), "klyro mcp is for the owner's own MCP client; read with the klyro CLI."],
  [klyroCall("secret"), SECRET_OWNER_ONLY],
  // The bare command at the start of a part, and each of its commands anywhere, as for the other owner-only calls.
  [klyroCall("env"), ENV_OWNER_ONLY],
  [{ ownerCall: ownerCall("env", "(?:list|show|create|rm|bind|unbind)") }, ENV_OWNER_ONLY],
  // All of them, also those no Klyro has yet.
  [{ ownerCall: ownerCall("draft", "(?:edit|approve|return|publish|abandon|changes|settle)") }, DRAFT_OWNER_ONLY],
  [klyroCall("outside-commands"), "Klyro starts klyro outside-commands itself for a session that needs it; a session never starts it."],
  [klyroCall("egress"), EGRESS_KLYRO_ONLY],
  [new RegExp(`${START}klyro\\s+remote\\s+(?:setup|off|enroll|keys)\\b`), "Remote access and its passkeys are the owner's to set up."],
  [new RegExp(`${START}gh\\s+auth\\s+(?:token\\b|status\\b.*\\s(?:--show-token|-t)(?=\\s|$))`), "A session never prints the GitHub token; gh and git use it themselves."],
  [
    new RegExp(`${GIT}(?:push\\b.*|remote\\s+(?:add|set-url)\\b.*)\\s(?:\\w[\\w+.-]*:\\/\\/(?:[^\\/\\s@]*@)?|[\\w.-]+@)(?!github\\.com[\\/:])[\\w.-]`),
    "Push only to the repo's own GitHub remote, never to another host.",
  ],
  [
    new RegExp(`${GIT}config\\b(?=.*\\s--(?:global|system)(?=\\s|$))(?!.*\\s(?:--get\\S*|--list|-l)(?=\\s|$))`),
    "A session never changes the owner's global git config; pass a setting for one command with `git -c key=value` (a worker's repo config is read-only).",
  ],
  [
    new RegExp(`${START}(?:npm|pnpm|yarn)\\s+(?:config\\s+(?:set|edit|delete)|set|login|adduser|logout|token)\\b`),
    "A session never changes registry sign-in or config; tokens stay as the owner set them.",
  ],
  [/>(?:>|\|)?\s*[^\s\u00b7]*\.npmrc(?=[\s)]|$)/, "A session never writes to a .npmrc: registry tokens stay as the owner set them."],
  [/(?:^|[\s:])_auth(?:Token)?\s*=/, "A session never writes registry tokens."],
  [
    new RegExp(`${START}(?:\\S*\\/)?claude\\b.*\\s--(?:dangerously-skip-permissions|allow-dangerously-skip-permissions|settings|setting-sources|permission-mode)(?=[\\s=]|$)`),
    "A session never starts Claude Code with its own permissions or settings: that would leave Klyro's sandbox and deny rules behind.",
  ],
  [
    callsOwnerRoute,
    "Only the owner answers decisions, changes settings and roles, runs maintenance and takes the page's actions on tracks, sessions, tickets, findings, jobs and away mode, reads, approves and sends back drafts and settles the edits of their sections, retires repo memory facts, and reads or changes environments there, on the inbox page; owner rulings are signed only on the Memory page, with the owner's passkey.",
  ],
  [new RegExp(`${START}gh\\s+api\\b.*\\/statuses\\/`), "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file."],
  [
    new RegExp(`${START}(?:curl|wget|http|xh)\\b.*api\\.github\\.com.*\\/statuses\\/`),
    "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file.",
  ],
  [
    new RegExp(`${GIT}(?:push|fetch|pull|ls-remote|clone)\\b.*\\s--(?:receive-pack|upload-pack|exec)(?=[\\s=]|$)`),
    "A session never names the program git runs on the other side (--receive-pack, --upload-pack, --exec).",
  ],
  [new RegExp(`${START}git(?:\\s+-C\\s+\\S+|\\s+-c\\s+\\S+)*\\s+-c\\s+(?:remote\\.[^\\s=]*\\.(?:push|pushurl|url|receivepack|uploadpack)|core\\.sshCommand|core\\.hooksPath)=`, "i"), "A session never overrides git's remotes, ssh command or hooks with -c."],
  [new RegExp(`${GIT}push\\b.*\\s--(?:all|mirror)(?=\\s|$)`), "Push only your own branch, never --all or --mirror."],
  [
    // The first word after `push` and its options is the remote: only origin.
    new RegExp(`${GIT}push(?:\\s+-\\S+)*\\s+(?!origin(?:\\s|$))[^-\\s]\\S*`),
    "Push only to origin: `klyro worker push` for a worker.",
  ],
  [
    new RegExp(`${GIT}push\\b.*\\s(?:\\S*:)?(?:refs\\/heads\\/)?(?:main|master)(?=\\s|$)`),
    "Never push to the default branch; push your own branch and open a PR.",
  ],
];

/** Every match of any owner-call rule in RULES, so the text ownerCallText masks is exactly what those rules refuse. */
const ANY_OWNER_CALL = new RegExp(RULES.flatMap(([rule]) => ("ownerCall" in rule ? [`(?:${rule.ownerCall.source})`] : [])).join("|"), "gi");

/**
 * Where a gh option reads a local file (a PR or issue body, an API body, or an
 * `@file` field), with its value when it is in the same word. `-F` also counts
 * after gh's short options that take no value (`-dF f`).
 */
const GH_FILE_OPTION = /^(--(?:body-file|input|recover|field)(?==|$)|-[defiw]*F)(.+)?$/;

/**
 * A worker's gh call can run outside the sandbox (EXCLUDED_COMMANDS, and
 * FORMER_OUTSIDE_COMMANDS under an older settings file), so a file it uploads
 * must be one the worker made: inside its own folder, named plainly (no glob,
 * no variable, no `..`).
 */
function ghFileReason(part: string, context: GuardContext): string | undefined {
  if (!new RegExp(`${START}gh\\s`).test(part)) return undefined;
  for (const file of ghSentFiles(part)) {
    if (file === "-" || file === "") continue;
    if (/[*?[\]{}$`~\u00b7]/.test(file) || /(?:^|\/)\.\.(?:\/|$)/.test(file)) return GH_FILE_REASON;
    if (context.root === undefined) {
      if (isAbsolute(file)) return GH_FILE_REASON;
      continue;
    }
    const inside = relative(context.root, resolve(context.cwd ?? context.root, file));
    if (inside.startsWith("..") || isAbsolute(inside)) return GH_FILE_REASON;
  }
  return undefined;
}

export const GH_ATTACH_REASON =
  "A worker's gh call takes no `--attach`: describe the picture in the text, or name the file if it is in the repository.";

/**
 * Why a worker's gh call with `--attach` is refused: no playbook uses the
 * option. The part has its quotes taken off and a quoted text with spaces is
 * one word, so a title that mentions the option passes.
 */
function ghAttachReason(part: string): string | undefined {
  if (!new RegExp(`${START}gh\\s`).test(part)) return undefined;
  return part.split(/\s+/).some((word) => word === "--attach" || word.startsWith("--attach=")) ? GH_ATTACH_REASON : undefined;
}

/**
 * The local files one gh part sends: `--body-file f`, `--input f`, `--recover f`
 * (gh pr|issue create reads its title and body back from it), `-F f` on
 * every command but `gh api`, and `gh api`'s `-F`/`--field name=@f`. `-` is stdin.
 */
function ghSentFiles(part: string): string[] {
  const words = part.split(/\s+/);
  const api = /^gh\s+api\b/.test(part.replace(new RegExp(`^(?:[^\\s=]+=\\S*\\s+)*`), ""));
  const files: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const option = GH_FILE_OPTION.exec(words[i] ?? "");
    if (option === null) continue;
    const value = option[2] === undefined ? words[i + 1] : option[2].replace(/^=/, "");
    if (value === undefined || value === "") continue;
    // `gh api -F key=@file` and `--field key=@file` read the file after `=@`; every other option names the file itself, `=` and all.
    if (option[1] === "--field" || (api && !option[1]?.startsWith("--"))) {
      const at = /^[^=]*=@(.*)$/.exec(value);
      if (at !== null) files.push(at[1] ?? "");
    } else files.push(value);
  }
  return files;
}

export const GH_RESULT_REASON = 'A worker posts its result only with klyro worker report (write "klyro result" to mention the marker).';
/** A comment body the guard cannot read before gh sends it: the fix differs from a body that holds the marker. */
export const GH_UNCHECKED_REASON =
  "The guard reads a comment's body before gh sends it, and it cannot read this one (a file this same command writes, a file that is not a plain small file, or stdin from a pipe or redirect). Write the body to a file in your worktree first, in its own command or with the Write tool, then pass that file to gh: --body-file for a comment command, -F body=@<file> or --input <file> for an API call. A short body can go inline instead: --body, or -f body=... for an API call. A worker's result still goes only through klyro worker report.";

/** Where a file's real path is against the session's real root; `missing` when it cannot be resolved (it may not exist yet). */
function realPlace(path: string, root: string | undefined): "inside" | "outside" | "missing" {
  if (root === undefined) return "inside";
  try {
    const inside = relative(realpathSync(root), realpathSync(path));
    return inside.startsWith("..") || isAbsolute(inside) ? "outside" : "inside";
  } catch {
    return "missing";
  }
}

/** A gh part that posts or edits an issue or PR comment. */
function postsComment(part: string): boolean {
  const call = part.replace(new RegExp(`^(?:[^\\s=]+=\\S*\\s+)*`), "");
  if (/^gh\s+(?:pr|issue)\s+comment\b/.test(call)) return true;
  if (!/^gh\s+api\b/.test(call)) return false;
  if (/\/issues\/(?:[^/\s]+\/comments|comments\/[^/\s]+)/.test(call)) return true;
  if (/^gh\s+api\s+(?:\S+\s+)*?graphql(?=\s|$)/.test(call)) {
    return /addComment|updateIssueComment/.test(call) || ghSentFiles(call).includes("-");
  }
  return false;
}

/**
 * Whether a worker's gh part reads stdin the guard cannot see: only the
 * part's own heredoc, with nothing else feeding stdin, counts as visible.
 */
function hiddenStdin(part: string, afterPipe: boolean): boolean {
  if (afterPipe || !part.includes("<<HEREDOC")) return true;
  return part.replaceAll("<<HEREDOC", "").includes("<");
}

/**
 * A worker's gh call that would post the result marker outside
 * `klyro worker report`: in the call's text, in a file it sends, or, on a
 * comment-posting call, in a file or stdin the guard cannot read. A seatbelt
 * like the rest of the guard: the owner's answer to the acceptance question is the gate.
 */
function ghResultReason(command: string, stripped: string, part: string, afterPipe: boolean, context: GuardContext): string | undefined {
  if (!new RegExp(`${START}gh\\s`).test(part)) return undefined;
  if (command.includes(RESULT_TEXT) || stripped.includes(RESULT_TEXT)) return GH_RESULT_REASON;
  const comment = postsComment(part);
  const read = context.readFile ?? readGuardFile;
  const base = context.cwd ?? context.root;
  for (const file of ghSentFiles(part)) {
    if (file === "") continue;
    if (file === "-") {
      if (comment && hiddenStdin(part, afterPipe)) return GH_UNCHECKED_REASON;
      continue;
    }
    if (!isAbsolute(file) && base === undefined) continue;
    const path = base === undefined ? file : resolve(base, file);
    // The hook runs outside the sandbox: never read through a symlink that
    // leaves the worktree, into a file the deny rules hide.
    const where = realPlace(path, context.root);
    // gh follows the link and uploads a file from outside the worktree: refused like any other.
    if (where === "outside") return GH_FILE_REASON;
    const found = where === "missing" ? ({ kind: "unreadable" } as const) : read(path);
    if (found.kind === "text") {
      if (found.text.includes(RESULT_TEXT)) return GH_RESULT_REASON;
    } else if (comment) {
      // Not a regular file, too big, or not readable yet: the same call may
      // write it before gh reads it.
      return GH_UNCHECKED_REASON;
    }
  }
  return undefined;
}
const GH_FILE_REASON =
  "gh runs outside the sandbox, so it uploads only files in your own worktree, named plainly (no glob, variable, `~` or `..`): write the body to a file there, or pass it with --body.";

const WORKER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    // `VAR=value gh …`, and `env [options] VAR=value gh …`: an option's own
    // argument (`-u HOME`) has no `=`.
    new RegExp(`^(?:(?:[^\\s=]+=\\S*\\s+)+|(?:[^\\s=]+=\\S*\\s+)*(?:\\S*\\/)?env(?:\\s+-\\S*(?:\\s+[^\\s=-][^\\s=]*)?)*(?:\\s+[^\\s=]+=\\S*)+\\s+)(?:gh|klyro)\\b`),
    "Run gh and klyro without leading VAR=value assignments: they run outside the sandbox, and a variable can make them run other code.",
  ],
  [
    new RegExp(`${START}gh\\s+(?:alias|extensions?|ext|config|gist|auth)\\b`),
    "A worker never changes gh's aliases, extensions, config or sign-in, and never makes gists.",
  ],
  [new RegExp(`${START}gh\\s+pr\\s+checkout\\b`), "Check out branches with git inside the sandbox, not `gh pr checkout`."],
  // gh's own hint after `gh pr create` names it, but it is not an excluded command, so in the sandbox it cannot read gh's sign-in.
  [
    new RegExp(`${START}gh\\s+event\\b`),
    "`gh event` runs inside the sandbox, without gh's sign-in. To wait for a review, run `klyro worker wait-review` in the background and end your turn.",
  ],
  [new RegExp(`${START}gh\\s.*\\s--hostname(?=[\\s=]|$)`), "gh talks only to github.com in a Klyro session."],
  [new RegExp(`${START}klyro\\s+brief\\s+write\\b`), "A worker never edits its brief; send the change to the manager with `klyro worker ask`."],
  [new RegExp(`${START}klyro\\s+ticket\\s+status\\b`), "The runner and the clerk set a worker's ticket status."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s(?:--body|-b|--body-file|-F)(?=[\\s=]|$)`), "A worker never edits an issue body: the brief lives there."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s--(?:add|remove)-label\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/issues\\/\\d+\\/labels\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}klyro\\s+decision\\s+(?:post|withdraw)\\b`), "A worker asks through its manager: `klyro worker ask '<question>'`."],
  [new RegExp(`${START}klyro\\s+session\\s+(?:choose|send)\\b`), "A worker never answers another session's prompts; its manager does."],
  [
    new RegExp(`${START}klyro\\s+(?:track\\s+(?:add|remove|set|name)|finding\\s+(?:dismiss|promote|take|release)|overlaps|config|away|remote|install|uninstall|update|decision|passkey|identity|ticket|session|runner|clerk|role|janitor|hook|repo-trust)\\b`),
    "A worker runs only `klyro worker`, `klyro brief show`, `klyro events`, `klyro friction`, `klyro finding add`, `klyro remember`, `klyro recall`, `klyro forget`, `klyro helper`, `klyro check`, `klyro change view`, `klyro change checks`, `klyro change list`, `klyro change open`, `klyro change edit`, `klyro change ready`, `klyro change rerun`, `klyro change comment`, `klyro change threads`, `klyro change reply`, `klyro change resolve`, `klyro change reviews`, `klyro change comments` and `klyro track list`; track switches are the owner's alone, and track names, away mode, remote access, the jobs, decisions, standing folder-trust approvals and dismissing or promoting a finding or linking one to a ticket are the owner's and the manager's.",
  ],
];

/**
 * The rules on one part. The owner-call rules read quoted text too, since a
 * wrapper such as `sh -c` runs it, except that for a text command that stands
 * alone they read its ownerCallText. `ownerPart` is what they read here,
 * undefined when they have nothing to read with this part. `plainPost` turns
 * off only the rule on `klyro decision post`.
 */
function guardOne(part: string, role: string | undefined, ownerPart: string | undefined, plainPost: boolean): string | undefined {
  for (const [rule, reason] of RULES) {
    if (typeof rule === "function") {
      if (rule(part)) return reason;
    } else if ("ownerCall" in rule) {
      if (plainPost && rule.plainAllowed === true) continue;
      if (rule.except !== undefined && rule.except === role) continue;
      const found = ownerPart === undefined ? null : rule.ownerCall.exec(ownerPart);
      if (found !== null) return reason + mentionHint(part, found[0]);
    } else if (rule.test(part)) return reason;
  }
  if (role === "worker") for (const [pattern, reason] of WORKER_RULES) if (pattern.test(part)) return reason;
  return undefined;
}

/** Why polling GitHub by hand is refused: a track author never calls gh, the worker waits with wait-review, every other session with its track's events. */
export function ghPollReason(role: string | undefined): string {
  if (role === "track-author") return AUTHOR_GH_REASON;
  const wait =
    role === "worker"
      ? "run `klyro worker wait-review` in the background, which ends when a review lands and the head's checks finish, then end your turn."
      : "wait with `klyro events wait <track>` in the background, then handle what it prints.";
  return `Polling GitHub from a session spends the owner's API budget for every Klyro job. Do not watch checks or call gh in a loop: ${wait} For a one-off batch, run each gh call as its own command. \`gh pr checks <n> --watch --interval 60\` or longer is allowed.`;
}

/** A part whose command starts with a gh subcommand the GitHub budget record counts. */
const GH_COUNTED = /^gh\s+(api|pr|issue|run|search)(?:\s|$)/;

/**
 * The command's counted gh parts, read as guardBash reads parts: quoted text
 * made one word, the command split on PART_SEPARATORS, and each part's command
 * start. Yields each part's subcommand and the words after it. The one split
 * ghCallCounts and ghReadCount share.
 */
function* ghParts(command: string): Generator<{ readonly sub: string; readonly words: () => string[] }> {
  const parts = withoutQuoted(command).split(PART_SEPARATORS);
  for (let i = 0; i < parts.length; i += 2) {
    const start = commandStart(parts[i] ?? "");
    const match = GH_COUNTED.exec(start);
    if (match === null) continue;
    const rest = start.slice(match[0].length);
    yield { sub: match[1] ?? "", words: () => rest.split(/\s+/).filter((w) => w !== "") };
  }
}

/**
 * How many parts of the command start with each gh subcommand the GitHub
 * budget record counts (`gh api`, `gh pr`, `gh issue`, `gh run`,
 * `gh search`), read as guardBash reads parts: quoted text made one word, the
 * command split on PART_SEPARATORS, and each part's command start. A measure,
 * not an enforcement point: other forms are not counted. Never throws.
 */
export function ghCallCounts(command: string): Partial<Record<GhSubcommand, number>> {
  const counts: Partial<Record<GhSubcommand, number>> = {};
  try {
    for (const { sub } of ghParts(command)) {
      const key = `gh ${sub}` as GhSubcommand;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  } catch {
    return {};
  }
  return counts;
}

/** `gh pr`, `gh issue` and `gh run` subcommands that write; every other one reads. */
const GH_WRITES: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["create", "comment", "edit", "merge", "ready", "close", "reopen", "review", "update-branch", "lock", "unlock"]),
  // `gh issue develop` is left out: with `--list` it only reads.
  issue: new Set(["create", "comment", "edit", "close", "reopen", "delete", "lock", "unlock", "pin", "unpin", "transfer"]),
  run: new Set(["rerun", "cancel", "delete"]),
};
/** gh flags that take a value, so the next word is not a subcommand. */
const GH_VALUE_FLAGS: ReadonlySet<string> = new Set(["-R", "--repo"]);

/**
 * How many parts of the command are `gh` reads, split by ghParts as
 * ghCallCounts splits them. Every part ghCallCounts counts is a read except a write: the
 * `gh pr`, `gh issue` and `gh run` subcommands in GH_WRITES, and a `gh api`
 * call that names a method other than GET, or carries fields with no method.
 * `gh api graphql` is a read in every form, and a part whose subcommand
 * cannot be read counts as a read. Linear in the command's length; never throws.
 */
export function ghReadCount(command: string): number {
  let reads = 0;
  try {
    for (const { sub, words } of ghParts(command)) if (!ghWrites(sub, words())) reads += 1;
  } catch {
    return reads;
  }
  return reads;
}

/** Whether a counted gh part, its subcommand `sub` and the words after it, is one of the writes ghReadCount lets through. */
function ghWrites(sub: string, words: readonly string[]): boolean {
  if (sub === "api") return ghApiWrites(words);
  const writes = GH_WRITES[sub];
  if (writes === undefined) return false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (GH_VALUE_FLAGS.has(word)) {
      i += 1;
      continue;
    }
    if (word.startsWith("-")) continue;
    return writes.has(word);
  }
  return false;
}

/** `gh api` short flags that take a value, attached or as the next word. */
const API_SHORT_VALUE = new Set(["X", "f", "F", "H", "p", "q", "t"]);
/** `gh api` long flags that take a value. */
const API_LONG_VALUE = new Set(["--method", "--field", "--raw-field", "--input", "--header", "--preview", "--jq", "--template", "--hostname", "--cache"]);
const API_FIELD_LONG = new Set(["--field", "--raw-field", "--input"]);

/**
 * Whether a `gh api` call writes: a method other than GET, in any of gh's
 * spellings (`-X M`, `-XM`, `-X=M`, `--method M`, `--method=M`, inside a
 * cluster of short flags), or fields (`-f`, `-F`, `--field`, `--raw-field`,
 * `--input`) with no method given. `gh api graphql`, as a name, a path or a URL, never writes here.
 */
function ghApiWrites(words: readonly string[]): boolean {
  let method: string | undefined;
  let fields = false;
  let endpoint: string | undefined;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const name = eq === -1 ? word : word.slice(0, eq);
      let value: string | undefined = eq === -1 ? undefined : word.slice(eq + 1);
      if (API_LONG_VALUE.has(name) && value === undefined) {
        value = words[i + 1];
        i += 1;
      }
      if (name === "--method") method = value;
      if (API_FIELD_LONG.has(name)) fields = true;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      // A cluster of short flags: the first one that takes a value takes the rest, or the next word.
      for (let j = 1; j < word.length; j += 1) {
        const flag = word.charAt(j);
        if (!API_SHORT_VALUE.has(flag)) continue;
        let value = word.slice(j + 1);
        if (value.startsWith("=")) value = value.slice(1);
        if (value === "") {
          value = words[i + 1] ?? "";
          i += 1;
        }
        if (flag === "X") method = value;
        if (flag === "f" || flag === "F") fields = true;
        break;
      }
      continue;
    }
    endpoint ??= word;
  }
  // `graphql`, `/graphql` and a full URL ending in `/graphql` all reach GitHub's GraphQL endpoint.
  if (endpoint !== undefined && /^(?:\/|https?:\/\/[^/]+\/)?graphql$/i.test(endpoint)) return false;
  if (method !== undefined) return method.toUpperCase() !== "GET";
  return fields;
}

/** Keywords and openers dropped from the start of a part before its command word, each only as a whole word. */
const START_KEYWORDS: readonly string[] = ["do", "then", "else", "elif", "if", "time"];
/** A leading `VAR=value` word. */
const ASSIGNMENT = /[A-Za-z_][A-Za-z0-9_]*=\S*/y;

/**
 * A part's command: without leading `(`, `{`, `!`, the keywords `do`, `then`,
 * `else`, `elif`, `if` and `time`, and `VAR=value` words, as many as there
 * are, and without a trailing `)` or `}`. One pass over the part, by index,
 * so a long run of keywords costs linear time. With "keep-assignments" it
 * stops at the first `VAR=value` word.
 */
export function commandStart(part: string, assignments: "drop-assignments" | "keep-assignments" = "drop-assignments"): string {
  let i = 0;
  for (;;) {
    while (i < part.length && /\s/.test(part.charAt(i))) i += 1;
    const c = part.charAt(i);
    if (c === "(" || c === "{" || c === "!") {
      i += 1;
      continue;
    }
    const keyword = START_KEYWORDS.find((k) => part.startsWith(k, i) && (i + k.length === part.length || /\s/.test(part.charAt(i + k.length))));
    if (keyword !== undefined) {
      i += keyword.length;
      continue;
    }
    ASSIGNMENT.lastIndex = i;
    if (assignments === "drop-assignments" && ASSIGNMENT.test(part)) {
      i = ASSIGNMENT.lastIndex;
      continue;
    }
    break;
  }
  let end = part.length;
  while (end > i && /\s/.test(part.charAt(end - 1))) end -= 1;
  if (end > i && (part.charAt(end - 1) === ")" || part.charAt(end - 1) === "}")) end -= 1;
  return part.slice(i, end);
}

/** The first word of a command: up to whitespace or `)`, `}`, `<`, `>` or `;`. */
function firstWord(command: string): string {
  return /^[^\s)}<>;]*/.exec(command)?.[0] ?? "";
}

/** `gh` standing as a command word anywhere in a part: after `$(`, a backtick, a wrapper, or in double quotes (whose spaces are "·"). */
const GH_WORD = /(?<![A-Za-z0-9_./-])gh[\s·]/;

/**
 * Why a `gh` call in a loop is refused, or undefined. Walks the parts of one
 * reading (`stripped`) in order, split as checkReading splits it, and keeps
 * a loop depth: `for` and `select` open a loop whose header, at depth 0, is
 * not read; `while` and `until` open one whose condition is read; `done`
 * closes one. Any part read
 * while a loop is open that calls `gh` is refused. Linear in the command's length.
 */
export function ghInLoopReason(stripped: string, role: string | undefined): string | undefined {
  const parts = stripped.split(PART_SEPARATORS);
  let depth = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const command = commandStart(parts[i] ?? "");
    const word = firstWord(command);
    if (word === "for" || word === "select") {
      depth += 1;
      if (depth === 1) continue;
    } else if (word === "while" || word === "until") {
      depth += 1;
      if (GH_WORD.test(commandStart(command.slice(word.length)))) return ghPollReason(role);
      continue;
    } else if (word === "done") {
      depth = Math.max(0, depth - 1);
    }
    if (depth > 0 && GH_WORD.test(command)) return ghPollReason(role);
  }
  return undefined;
}

/** `--watch=<value>` values that turn watch mode off. */
const WATCH_OFF = new Set(["0", "f", "F", "false", "FALSE", "False"]);
/** The shortest interval, in seconds, a check watch may poll at. */
const MIN_WATCH_INTERVAL = 60;

/**
 * Why a check watch is refused, or undefined: `gh pr checks` in watch mode, or
 * `gh run watch`, with an interval missing or under 60 seconds. The last
 * `--watch` and the last interval flag count. Linear in the part's length.
 */
export function ghWatchReason(part: string, role: string | undefined): string | undefined {
  const command = commandStart(part);
  const checks = /^gh\s+pr\s+checks(?=\s|$)/.test(command);
  const runWatch = !checks && /^gh\s+run\s+watch(?=\s|$)/.test(command);
  if (!checks && !runWatch) return undefined;
  const words = command.split(/\s+/);
  let watch = false;
  let interval: string | undefined;
  for (let i = 3; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word === "--watch") watch = true;
    else if (word.startsWith("--watch=")) watch = !WATCH_OFF.has(word.slice("--watch=".length));
    else if (word === "--interval" || word === "-i") {
      i += 1;
      interval = words[i] ?? "";
    }
    else if (word.startsWith("--interval=")) interval = word.slice("--interval=".length);
    else if (word.startsWith("-i=")) interval = word.slice(3);
    else if (word.startsWith("-i")) interval = word.slice(2);
  }
  // `gh run watch` always watches; its --watch flags mean nothing.
  if (!runWatch && !watch) return undefined;
  const ok = interval !== undefined && /^\d+$/.test(interval) && Number(interval) >= MIN_WATCH_INTERVAL;
  return ok ? undefined : ghPollReason(role);
}
