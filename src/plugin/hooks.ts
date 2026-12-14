import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Env } from "../paths.js";

/** Klyro's Claude Code plugin, shipped beside dist/ in the package. */
export function pluginDir(): string {
  return fileURLToPath(new URL("../../plugin", import.meta.url));
}

/** Claude Code caps the context a SessionStart hook may add. */
const CONTEXT_LIMIT = 10_000;

export interface SessionStartInput {
  /** startup, resume, clear or compact. */
  readonly source?: string;
}

/**
 * What a Klyro session learns when it starts or resumes: the rules, its role,
 * its issue, and which playbook skill to load. It reads only the environment
 * Klyro set and the rules file, so it is fast and needs no network.
 */
export async function sessionStartContext(
  env: Env,
  input: SessionStartInput,
  rulesFile = join(pluginDir(), "rules", "KLYRO-RULES.md"),
  away = false,
): Promise<string> {
  const rules = await readFile(rulesFile, "utf8");
  const role = env.KLYRO_ROLE === "manager" ? "manager" : env.KLYRO_ROLE === "triage" ? "triage" : "worker";
  const ref = env.KLYRO_REF ?? "(unknown)";
  const lines = [
    rules.trim(),
    "",
    "## This session",
    "",
    `- Role: ${role}. Session: ${env.KLYRO_SESSION ?? "(unknown)"}.`,
    role === "manager" ? `- Track: ${ref}.` : role === "triage" ? "- You triage the friction log." : `- Ticket: ${ref}.`,
    `- Before anything else, load the \`klyro:${role}\` skill and follow it.`,
  ];
  if (away) lines.push("- The owner is away now: never ask in chat. Decide where the evidence decides it, and post anything else to the decision inbox.");
  if (input.source === "compact") {
    lines.push(
      role === "manager"
        ? "- You were just compacted: re-read `current-state.md`, and make sure exactly one `klyro events wait` watcher is running."
        : "- You were just compacted: re-read the brief (`klyro brief show`) and your PR's state before going on.",
    );
  }
  const text = lines.join("\n");
  return text.length > CONTEXT_LIMIT ? `${text.slice(0, CONTEXT_LIMIT - 40)}\n\n(rules cut short at the size limit)` : text;
}

export interface GuardInput {
  readonly tool_name?: string;
  readonly tool_input?: {
    readonly command?: unknown;
    readonly dangerouslyDisableSandbox?: unknown;
    readonly file_path?: unknown;
    readonly notebook_path?: unknown;
  };
  /** The session's current folder, as Claude Code sends it to every hook. */
  readonly cwd?: unknown;
}

/** Where the guard resolves paths: the owner's home, Klyro's state, and the folder the session started in. */
export interface GuardContext {
  readonly home?: string;
  readonly stateDir?: string;
  /** The session's own folder (a worker's worktree); a `.env` file outside it is refused. */
  readonly root?: string;
  /** The folder relative paths start from; the root when unset. */
  readonly cwd?: string;
}

/**
 * Why a Bash command is refused for this role, or undefined when it may run.
 * A seatbelt for cooperative sessions, not a security boundary: it catches
 * the plain forms of commands the rules forbid. The OS-level limits are the
 * worker's Bash sandbox and deny rules (src/sessions/sandbox.ts).
 */
export function guardBash(command: string, role: string | undefined, context: GuardContext = {}): string | undefined {
  // Two readings of the command: the heredoc reader's, and main's older one
  // with its heredoc regex. A command passes only when neither finds a
  // reason, so the reader can only add refusals, never remove one.
  return checkReading(command, withoutQuoted(command), role, context) ?? checkReading(command, legacyWithoutQuoted(command), role, context);
}

/** The checks guardBash runs on one reading (`stripped`) of the command. */
function checkReading(command: string, stripped: string, role: string | undefined, context: GuardContext): string | undefined {
  // Free text in a call that runs outside the worker's sandbox: checked first,
  // so its reason is the one returned.
  if (role === "worker" && FREE_TEXT_CALL.test(stripped) && (SHELL_EXPANSION.test(command) || !onlyPlainText(command))) return FREE_TEXT_REASON;
  // A download piped or substituted into a shell runs code nobody read. Checked
  // before the split, which would cut the pipe in two.
  if (DOWNLOAD_TO_SHELL.some((pattern) => pattern.test(stripped))) return DOWNLOAD_REASON;
  // Each part of a chain, pipe or background `&` is checked on its own, after
  // heredoc bodies are removed and quoted text is made one word (see withoutQuoted).
  // An `&` in a redirection (`2>&1`, `>&2`, `&>file`) is not a separator, and
  // neither is the `|` of a clobber redirect (`>|file`): every `>` left after
  // withoutQuoted is a real redirect.
  for (const part of stripped.split(/&&|\|\||;|(?<!>)\||\n|(?<![<>])&(?!>)/)) {
    const reason = guardOne(part.trim(), role) ?? guardPaths(part, context) ?? (role === "worker" ? ghFileReason(part.trim(), context) : undefined);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** Why a file tool's path is refused, or undefined when it may be used. */
export function guardFile(path: string, context: GuardContext = {}): string | undefined {
  return path === "" ? undefined : pathReason(path, context);
}

const SHELLS = String.raw`(?:sudo(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+)?(?:env\s+(?:\S+=\S*\s+)*)?(?:\S*/)?(?:sh|bash|zsh|dash|ksh|fish|python[\d.]*|node|perl|ruby|deno|bun|php)\b`;
const FETCH = String.raw`(?:\S*/)?(?:curl|wget)\b`;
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
  new RegExp(String.raw`(?:^|[\s;&(])${FETCH}(?:[^;&\n]|(?<=\\);|&(?<=[\\<>]&)|&(?=>)(?<![\\<>]&))*\|&?\s*${SHELLS}`),
  // curl -o f … && sh f, wget -O f … ; chmod +x f && ./f: run in the same command it was downloaded in
  new RegExp(String.raw`(?:^|[\s;&(])${FETCH}\s(?:[^;&|\n]*\s)?(?:-o|-O|--output|--output-document)(?:\s+|=)(\S+)[\s\S]*(?:&&|;|\|\||\n)\s*(?:(?:${SHELLS}|source|\.)\s+(?:-\S+\s+)*)?(?:\.\/)?\1(?=\s|$)`),
  // bash <(curl …), source <(curl …)
  new RegExp(String.raw`(?:^|[\s;&(])(?:${SHELLS}|source|\.)\s+(?:-\S+\s+)*<\(\s*${FETCH}`),
  // eval "$(curl …)", bash -c "$(wget …)"; quoted text is one word, so a message does not match
  new RegExp(String.raw`(?:^|[\s;&(])(?:eval|${SHELLS}\s+-c)\s+(?:\$\(|\x60)[\s\u00b7]*${FETCH}`),
];
const DOWNLOAD_REASON =
  "Never run a downloaded script straight from the network (`curl … | sh`, `bash <(curl …)`, `eval \"$(curl …)\"`): download it to a file, read it, and say in the PR why it is needed.";

/** Credential locations, by the path segment that names them anywhere in a path. */
const CREDENTIAL_SEGMENT =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.config\/gh|\.config\/gcloud|\.docker\/config\.json|\.netrc|\.git-credentials|\.config\/git\/credentials|\.pypirc|\.vault-token|\.terraform\.d\/credentials\.tfrc\.json|\.claude\/\.credentials\.json)(?:\/|$)/;
/** Credential files that only count in the home directory: a repo may keep its own. */
const HOME_CREDENTIAL = /^(?:\.npmrc|\.yarnrc\.yml|\.gitconfig)$/;
/** A .env file: `.env`, `.env.local`, `.env.production`; not `.envrc` or `env.ts`. */
const ENV_FILE = /^\.env(?:\.[^/]*)?$/;
const CREDENTIAL_REASON =
  "Klyro sessions never read or copy credentials (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, cloud and registry tokens) or Klyro's decisions and passkey; gh and git read their own sign-in.";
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
  if (CREDENTIAL_SEGMENT.test(path)) return CREDENTIAL_REASON;
  const atHome = home !== undefined && isAbsolute(path) ? resolve(path) : undefined;
  if (atHome !== undefined && home !== undefined && relative(home, atHome).match(HOME_CREDENTIAL) !== null) return CREDENTIAL_REASON;
  if (/(?:^|\/)klyro\/(?:decisions(?:\/|$)|passkey\.json$|remote-(?:keys|enroll)\.json$)/.test(path)) return CREDENTIAL_REASON;
  if (context.stateDir !== undefined && isAbsolute(path)) {
    const inState = relative(context.stateDir, resolve(path));
    if (/^(?:decisions(?:\/|$)|passkey\.json$|remote-(?:keys|enroll)\.json$)/.test(inState)) return CREDENTIAL_REASON;
  }
  const name = path.split("/").at(-1) ?? "";
  if (context.root !== undefined && ENV_FILE.test(name) && !/[*?$`]/.test(path)) {
    const full = resolve(context.cwd ?? context.root, path);
    const inside = relative(context.root, full);
    if (inside.startsWith("..") || isAbsolute(inside)) return ENV_REASON;
  }
  return undefined;
}

/** `~/x`, `$HOME/x` and `${HOME}/x` as an absolute path, when the home is known. */
function expandHome(path: string, home: string | undefined): string {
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

/** The quote and backslash pass both readings share. */
function unquoted(noHeredocs: string): string {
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
    return text.replace(/[\s;&|]/g, "\u00b7").replace(/</g, "\u2039").replace(/>/g, "\u203a");
  });
}

/** One heredoc body the reader removed: its raw lines, and whether the shell expands it (an unquoted delimiter). */
export interface HeredocBody {
  readonly text: string;
  readonly expands: boolean;
}

type FrameKind = "$(" | "<(" | ">(" | "(" | "((" | "$((" | "$[" | "${" | "ext";
interface Frame {
  readonly kind: FrameKind;
  /** Inside `((`, `$((`, `$[` or `${`: no comment and no heredoc opener starts here. */
  readonly arith: boolean;
  /** The `$(` was opened inside double quotes, which resume when it closes. */
  readonly outerDouble: boolean;
}
interface Opener {
  readonly delim: string;
  readonly expands: boolean;
  /** The stack depth at the opener: a context that closes below it ends its line early. */
  readonly depth: number;
  readonly rawStart: number;
  readonly outStart: number;
}

const ARITH_KINDS: ReadonlySet<FrameKind> = new Set(["((", "$((", "$[", "${"]);
const CONTEXT_KINDS: ReadonlySet<FrameKind> = new Set(["$(", "<(", ">("]);
const DELIMITER_END = " \t\n;&|<>()";
const EXTGLOB = "?*+@!";

/**
 * Finds the heredocs the shell would read in a command, in one left-to-right
 * pass, and returns the command with each `<<WORD` turned into `<<HEREDOC`
 * and each body (with its closing line) removed. The rest of an opening line
 * stays, so a command after the opener is still checked. Comment text stays
 * too, with its quotes (and a backslash that ends it) turned into "\u00b7", so the
 * quote pass opens no quote there.
 *
 * It models only what it must. When it meets syntax it does not model (a
 * backtick, `$'\u2026'`, a `case` inside a subshell or substitution, a `${`, `$[`
 * or `$((` inside double quotes, an odd delimiter word, an unclosed `${`) it
 * gives up on the whole command: it returns the input unchanged with no
 * bodies. An opener with no closing line keeps its text, and from it on the
 * input is copied unchanged.
 */
export function readHeredocs(command: string): { command: string; bodies: readonly HeredocBody[] } {
  const unsure = { command, bodies: [] };
  const n = command.length;
  const bodies: HeredocBody[] = [];
  const stack: Frame[] = [];
  let pending: Opener[] = [];
  let out = "";
  let inDouble = false;
  let wordStart = true;
  let arithOpen = 0;
  let lastExt = false;
  let i = 0;

  const push = (kind: FrameKind): void => {
    const parent = stack.at(-1);
    const arith = ARITH_KINDS.has(kind) || (parent?.arith === true && (kind === "(" || kind === "ext"));
    stack.push({ kind, arith, outerDouble: inDouble });
    if (ARITH_KINDS.has(kind)) arithOpen += 1;
  };
  const pop = (): void => {
    const frame = stack.pop();
    if (frame === undefined) return;
    if (ARITH_KINDS.has(frame.kind)) arithOpen -= 1;
    inDouble = frame.outerDouble;
  };
  /** From an opener with no closing line on, the input as it was, without the bodies already removed (`cut`). */
  const copyRest = (opener: Opener, cut?: readonly [number, number]) => ({
    command: out.slice(0, opener.outStart) + (cut === undefined ? command.slice(opener.rawStart) : command.slice(opener.rawStart, cut[0]) + command.slice(cut[1])),
    bodies,
  });
  /** After a context closes: an opener inside it has no closing line. */
  const closedEarly = (): Opener | undefined => pending.find((opener) => opener.depth > stack.length);

  while (i < n) {
    const c = command.charAt(i);
    const ext = lastExt;
    lastExt = false;

    if (inDouble) {
      const top = stack.at(-1);
      if (c === '"') {
        inDouble = false;
        out += c;
        i += 1;
      } else if (c === "\\") {
        out += command.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        return unsure;
      } else if (c === "$" && (command.charAt(i + 1) === "{" || command.charAt(i + 1) === "[")) {
        return unsure;
      } else if (c === "$" && command.charAt(i + 1) === "(") {
        if (command.charAt(i + 2) === "(" || top?.kind === "${" || top?.kind === "$[") return unsure;
        push("$(");
        inDouble = false;
        out += "$(";
        i += 2;
        wordStart = true;
      } else {
        out += c;
        i += 1;
      }
      continue;
    }

    const top = stack.at(-1);
    const brace = top?.kind === "${" || top?.kind === "$[";

    if (c === "\n") {
      out += c;
      i += 1;
      wordStart = true;
      const first = pending[0];
      if (first === undefined) continue;
      if (arithOpen > 0) return unsure;
      for (let k = first.depth; k < stack.length; k++) {
        const frame = stack[k];
        if (frame !== undefined && CONTEXT_KINDS.has(frame.kind)) return unsure;
      }
      const bodyStart = i;
      for (const opener of pending) {
        const body = readBody(command, i, opener);
        if (body === undefined) return copyRest(opener, [bodyStart, i]);
        bodies.push({ text: body.text, expands: opener.expands });
        i = body.end;
      }
      pending = [];
      continue;
    }
    if (c === "\\") {
      // A backslash and the character after it; a line continuation keeps the word state.
      out += command.slice(i, i + 2);
      if (command.charAt(i + 1) !== "\n") wordStart = false;
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      const end = close === -1 ? n : close + 1;
      out += command.slice(i, end);
      i = end;
      wordStart = false;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      out += c;
      i += 1;
      wordStart = false;
      continue;
    }
    if (c === "`") return unsure;
    if (c === "$") {
      const next = command.charAt(i + 1);
      if (next === "'") return unsure;
      if (next === "(") {
        if (brace) return unsure;
        if (command.charAt(i + 2) === "(") {
          push("$((");
          out += "$((";
          i += 3;
          wordStart = false;
        } else {
          push("$(");
          out += "$(";
          i += 2;
          wordStart = true;
        }
        continue;
      }
      if (next === "{" || next === "[") {
        push(next === "{" ? "${" : "$[");
        out += c + next;
        i += 2;
        wordStart = false;
        continue;
      }
      out += c;
      i += 1;
      wordStart = false;
      continue;
    }
    if (brace) {
      // Inside `${\u2026}` and `$[\u2026]` parens are text, and only the matching closer acts.
      if ((c === "<" || c === ">") && command.charAt(i + 1) === "(") return unsure;
      if ((c === "}" && top?.kind === "${") || (c === "]" && top?.kind === "$[")) pop();
      out += c;
      i += 1;
      wordStart = c === " " || c === "\t";
      continue;
    }
    if (c === "#" && wordStart && top?.arith !== true) {
      let j = i;
      while (j < n && command.charAt(j) !== "\n") {
        const ch = command.charAt(j);
        out += ch === "'" || ch === '"' || (ch === "\\" && command.charAt(j + 1) === "\n") ? "\u00b7" : ch;
        j += 1;
      }
      i = j;
      continue;
    }
    if (wordStart && stack.length > 0 && command.startsWith("case", i) && (i + 4 === n || /[\s;&|()<>]/.test(command.charAt(i + 4)))) {
      // A `case` pattern's `)` closes nothing, and the reader does not model it.
      return unsure;
    }
    if (c === "<" && top?.arith !== true) {
      const next = command.charAt(i + 1);
      if (next === "<" && command.charAt(i + 2) === "<") {
        out += "<<<";
        i += 3;
        wordStart = true;
        continue;
      }
      if (next === "<") {
        let j = i + 2;
        if (command.charAt(j) === "-") j += 1;
        while (command.charAt(j) === " " || command.charAt(j) === "\t") j += 1;
        const word = readDelimiter(command, j);
        if (word === "unsure") return unsure;
        if (word === undefined) {
          out += "<<";
          i += 2;
          wordStart = true;
          continue;
        }
        pending.push({ delim: word.delim, expands: word.expands, depth: stack.length, rawStart: i, outStart: out.length });
        out += "<<HEREDOC";
        i = word.end;
        wordStart = false;
        continue;
      }
      if (next === "(") {
        push("<(");
        out += "<(";
        i += 2;
        wordStart = true;
        continue;
      }
    }
    if (c === ">" && top?.arith !== true && command.charAt(i + 1) === "(") {
      push(">(");
      out += ">(";
      i += 2;
      wordStart = true;
      continue;
    }
    if (c === "(") {
      if (ext) {
        push("ext");
      } else if (command.charAt(i + 1) === "(") {
        push("((");
        out += "((";
        i += 2;
        wordStart = false;
        continue;
      } else {
        push("(");
      }
      out += c;
      i += 1;
      wordStart = true;
      continue;
    }
    if (c === ")") {
      if (top === undefined) {
        out += c;
        i += 1;
        wordStart = true;
        continue;
      }
      if (top.kind === "((" || top.kind === "$((") {
        if (command.charAt(i + 1) !== ")") return unsure;
        pop();
        out += "))";
        i += 2;
        wordStart = top.kind === "((";
      } else {
        pop();
        out += c;
        i += 1;
        wordStart = top.kind === "(";
      }
      const early = closedEarly();
      if (early !== undefined) return copyRest(early);
      continue;
    }
    out += c;
    i += 1;
    wordStart = c === " " || c === "\t" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">";
    lastExt = EXTGLOB.includes(c);
  }

  if (arithOpen > 0) return unsure;
  const first = pending[0];
  if (first !== undefined) return copyRest(first);
  return { command: out, bodies };
}

/**
 * The delimiter word of a heredoc opener at `start`: undefined when there is
 * none, "unsure" for a word the reader does not model.
 */
function readDelimiter(command: string, start: number): { delim: string; expands: boolean; end: number } | "unsure" | undefined {
  let k = start;
  let delim = "";
  let quoted = false;
  while (k < command.length) {
    const ch = command.charAt(k);
    if (DELIMITER_END.includes(ch)) break;
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, k + 1);
      if (close === -1) return "unsure";
      const inner = command.slice(k + 1, close);
      // Bash keeps a backslash inside the quotes of a delimiter word.
      if (inner.includes("\\")) return "unsure";
      delim += inner;
      quoted = true;
      k = close + 1;
    } else if (ch === "\\") {
      const next = command.charAt(k + 1);
      if (next === "" || next === "\n") return "unsure";
      delim += next;
      quoted = true;
      k += 2;
    } else if (ch === "`") {
      return "unsure";
    } else {
      delim += ch;
      k += 1;
    }
  }
  if (k === start) return undefined;
  if (/\$['"(\[{]/.test(command.slice(start, k))) return "unsure";
  return { delim, expands: !quoted, end: k };
}

/**
 * The body of one heredoc from `start`: its raw lines without the closing
 * line, and where the input goes on after the closing line and its newline.
 * Undefined when no line closes it.
 */
function readBody(command: string, start: number, opener: Opener): { text: string; end: number } | undefined {
  const n = command.length;
  let k = start;
  while (k < n) {
    const groupStart = k;
    // One line, or for an unquoted delimiter the lines a trailing odd run of
    // backslashes joins, as the shell joins them.
    const segments: string[] = [];
    let trailing = 0;
    for (;;) {
      const newline = command.indexOf("\n", k);
      const eol = newline === -1 ? n : newline;
      const segment = command.slice(k, eol);
      const run = trailingBackslashes(segment);
      trailing = run === segment.length && segments.length > 0 ? trailing + run : run;
      k = eol;
      if (opener.expands && trailing % 2 === 1 && eol < n) {
        segments.push(segment.slice(0, -1));
        trailing -= 1;
        k = eol + 1;
        continue;
      }
      segments.push(segment);
      break;
    }
    const line = trimSpacesAndTabs(segments.join(""));
    if (line === opener.delim) {
      return { text: groupStart === start ? "" : command.slice(start, groupStart - 1), end: k < n ? k + 1 : n };
    }
    k += 1;
  }
  return undefined;
}

/** Trims spaces and tabs only, never a carriage return, without a regex that could backtrack on a long run. */
function trimSpacesAndTabs(text: string): string {
  let from = 0;
  let to = text.length;
  while (from < to && (text.charAt(from) === " " || text.charAt(from) === "\t")) from += 1;
  while (to > from && (text.charAt(to - 1) === " " || text.charAt(to - 1) === "\t")) to -= 1;
  return text.slice(from, to);
}

function trailingBackslashes(text: string): number {
  let count = 0;
  while (count < text.length && text.charAt(text.length - 1 - count) === "\\") count += 1;
  return count;
}

/** Leading `VAR=value` assignments, then the program. */
const START = String.raw`^(?:\S+=\S*\s+)*`;
/**
 * The klyro subcommands that take free text from a worker and run outside its
 * sandbox. A new one is added here, and the guard checks it like the others.
 */
export const FREE_TEXT_COMMANDS: readonly string[] = ["finding add", "friction", "worker ask"];
/** One of them anywhere in the call (after `&`, `|`, `(` or `!` too), read from withoutQuoted's output. */
const FREE_TEXT_CALL = new RegExp(
  String.raw`(?<![A-Za-z0-9_\-./\u00b7])klyro\s+(?:${FREE_TEXT_COMMANDS.map((c) => c.split(" ").join(String.raw`\s+`)).join("|")})(?![A-Za-z0-9_-])`,
);
/** Command and process substitution, read from the whole call with its quotes: inside quotes too, as Claude Code keeps such a call in the sandbox. */
const SHELL_EXPANSION = /`|\$\(|\$\{[\s|]|<\(|>\(|=\(/;
/** What may stand outside single quotes in such a call: nothing the shell expands, splits or runs. */
const PLAIN_CHAR = /^[A-Za-z0-9 \t_.\/:,=@+%-]$/;
const FREE_TEXT_NAMES = FREE_TEXT_COMMANDS.map((c) => `klyro ${c}`);
const FREE_TEXT_REASON =
  `Put each text value of ${FREE_TEXT_NAMES.slice(0, -1).join(", ")} and ${FREE_TEXT_NAMES.at(-1) ?? ""} in single quotes, write a ' inside as '\\'', leave backticks, $(, \${, <(, >( and =( out even in quotes, and run the command on its own: it runs outside the sandbox, so the shell must find nothing to run.`;

/**
 * True when, read left to right, everything outside single quotes is a plain
 * character or the `\'` that writes a `'` between quoted pieces. An unclosed
 * single quote is not plain.
 */
export function onlyPlainText(command: string): boolean {
  let i = 0;
  while (i < command.length) {
    const c = command.charAt(i);
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return false;
      i = close + 1;
    } else if (c === "\\" && command.charAt(i + 1) === "'") {
      i += 2;
    } else if (PLAIN_CHAR.test(c)) {
      i += 1;
    } else {
      return false;
    }
  }
  return true;
}

const GIT = String.raw`${START}git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+`;

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`${START}gh\\s+pr\\s+merge\\b`), "The clerk merges PRs; no session runs `gh pr merge`."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/pulls\\/\\d+\\/merge\\b`), "The clerk merges PRs; no session calls the merge API."],
  [new RegExp(`${START}gh\\s+api\\b.*\\benablePullRequestAutoMerge\\b`), "Klyro does not use GitHub auto-merge; the clerk merges."],
  [new RegExp(`${START}gh\\s+pr\\s+review\\b.*\\s(?:--approve|-a)(?=\\s|$)`), "A Klyro session never approves a PR; approval comes from a reviewer."],
  [new RegExp(`${START}klyro\\s+ticket\\s+approve-merge\\b`), "Only the owner approves a merge."],
  [new RegExp(`${GIT}push\\b.*(?:\\s--force(?=\\s|$)|\\s-f(?=\\s|$)|\\s\\+\\S)`), "Force-push only with `--force-with-lease`."],
  [new RegExp(`${START}klyro\\s+decision\\s+answer\\b`), "Only the owner answers decisions."],
  [new RegExp(`${START}klyro\\s+passkey\\b`), "The passkey is the owner's."],
  [new RegExp(`${START}(?:(?:npx|pnpm\\s+dlx|pnpm\\s+exec|yarn|bunx)\\s+)?(?:\\S*\\/)?(?:klyro|(?:\\S+\\s+)?\\S*dist\\/bin\\.js)\\s+role\\s+(?:set|prompt)\\b`), "Only the owner changes a role's settings or prompt additions, in the terminal or on the Settings page."],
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
    new RegExp(`${START}(?:curl|wget|http|xh)\\b.*\\/api\\/(?:v\\d+\\/)?(?:decisions\\/[^\\s/]+\\/(?:answer|challenge|withdraw)|passkey|sign\\/|settings|updates\\/run|admin\\/|health\\/run|tracks\\/|sessions\\/(?:start|stop|send|choose|peek)(?=[^A-Za-z0-9_.-]|$)|tickets\\/|findings\\/|jobs\\/|away(?=[^A-Za-z0-9_.-]|$)|roles(?=[^A-Za-z0-9_.-]|$))`),
    "Only the owner answers decisions, changes settings and roles, runs maintenance and takes the page's actions on tracks, sessions, tickets, findings, jobs and away mode, on the inbox page.",
  ],
  [new RegExp(`${START}gh\\s+api\\b.*\\/statuses\\/`), "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file."],
  [
    new RegExp(`${START}(?:curl|wget|http|xh)\\b.*api\\.github\\.com.*\\/statuses\\/`),
    "Klyro's quality gate statuses are set only by `klyro check report`, from a checked findings file.",
  ],
  [new RegExp(`${START}(?:curl|wget|http|xh)\\b.*\\/api\\/settings\\b`), "Only the owner changes settings on the web page; ask the owner, or use `klyro` if your playbook allows it."],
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

/** Where a gh option reads a local file: a PR or issue body, an API body, or an `@file` field. */
const GH_FILE_OPTION = /^(?:--body-file|--input|-F|--field)$/;

/**
 * A worker's gh call runs outside the sandbox, so a file it uploads must be
 * one the worker made: inside its own folder, named plainly (no glob, no
 * variable, no `..`).
 */
function ghFileReason(part: string, context: GuardContext): string | undefined {
  if (!new RegExp(`${START}gh\\s`).test(part)) return undefined;
  const words = part.split(/\s+/);
  const files: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const inline = /^(?:--body-file|--input|--field|-F)=?(.+)$/.exec(word);
    const value = GH_FILE_OPTION.test(word) ? words[i + 1] : word.startsWith("-F") || word.startsWith("--") ? inline?.[1] : undefined;
    if (value === undefined) continue;
    // `-F key=@file` and `--field key=@file` read the file; `--body-file f` and `--input f` read it whole.
    const at = /^[^=]*=@(.*)$/.exec(value);
    if (at !== null) files.push(at[1] ?? "");
    else if (/^(?:--body-file|--input)/.test(word) || (word === "-F" && !/^gh\s+api\b/.test(part.replace(new RegExp(`^(?:\\S+=\\S*\\s+)*`), "")))) {
      if (!value.includes("=")) files.push(value);
    }
  }
  for (const file of files) {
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
const GH_FILE_REASON =
  "gh runs outside the sandbox, so it uploads only files in your own worktree, named plainly (no glob, variable, `~` or `..`): write the body to a file there, or pass it with --body.";

const WORKER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    new RegExp(`^(?:\\S+=\\S*\\s+)+(?:gh|klyro)\\b`),
    "Run gh and klyro without leading VAR=value assignments: they run outside the sandbox, and a variable can make them run other code.",
  ],
  [
    new RegExp(`${START}gh\\s+(?:alias|extensions?|ext|config|gist|auth)\\b`),
    "A worker never changes gh's aliases, extensions, config or sign-in, and never makes gists.",
  ],
  [new RegExp(`${START}gh\\s+pr\\s+checkout\\b`), "Check out branches with git inside the sandbox, not `gh pr checkout`."],
  [new RegExp(`${START}gh\\s.*\\s--hostname(?=[\\s=]|$)`), "gh talks only to github.com in a Klyro session."],
  [new RegExp(`${START}klyro\\s+brief\\s+write\\b`), "A worker never edits its brief; send the change to the manager with `klyro worker ask`."],
  [new RegExp(`${START}klyro\\s+ticket\\s+status\\b`), "The runner and the clerk set a worker's ticket status."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s(?:--body|-b|--body-file|-F)(?=[\\s=]|$)`), "A worker never edits an issue body: the brief lives there."],
  [new RegExp(`${START}gh\\s+issue\\s+edit\\b.*\\s--(?:add|remove)-label\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}gh\\s+api\\b.*\\/issues\\/\\d+\\/labels\\b`), "The runner and the clerk own a ticket's labels."],
  [new RegExp(`${START}klyro\\s+decision\\s+(?:post|withdraw)\\b`), "A worker asks through its manager: `klyro worker ask '<question>'`."],
  [new RegExp(`${START}klyro\\s+session\\s+(?:choose|send)\\b`), "A worker never answers another session's prompts; its manager does."],
  [
    new RegExp(`${START}klyro\\s+(?:track\\s+(?:add|remove|set)|finding\\s+(?:dismiss|promote)|overlaps|config|away|remote|install|uninstall|update|decision|passkey|ticket|session|runner|clerk|role|janitor|hook)\\b`),
    "A worker runs only `klyro worker`, `klyro brief show`, `klyro events`, `klyro friction`, `klyro finding add`, `klyro check` and `klyro track list`; switches, away mode, remote access, the jobs, decisions and dismissing or promoting a finding are the owner's and the manager's.",
  ],
];

function guardOne(part: string, role: string | undefined): string | undefined {
  for (const [pattern, reason] of RULES) if (pattern.test(part)) return reason;
  if (role === "worker") for (const [pattern, reason] of WORKER_RULES) if (pattern.test(part)) return reason;
  return undefined;
}
