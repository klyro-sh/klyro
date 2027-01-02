import { basename, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { repoAccess } from "../codehost/access.js";
import type { EnvironmentBindingContent, EnvironmentCommandArgument, EnvironmentCommandContent, EnvironmentSecretContent } from "../decisions/passkey.js";
import { parseRepoName } from "../github/refs.js";
import { LINEAR_HOSTS } from "../linear/refs.js";
import { InvalidRequest } from "../refusal.js";
import { parseTicketRef, type ProviderId, type TicketRef, ticketIdentity, type TrackerId } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { isWildcard, PLACE_KINDS, PLACE_WORDS, type PlaceKind } from "../web/shared-environments.js";

/**
 * What an environment may hold (SPEC "Environments"): the shape of
 * `environments.json`, and the rules on a secret's hosts, header, prefix and
 * variable, and on a broker command's program, arguments and variables. The rules hold when an entry is stored and again when it is used,
 * so the schema only checks types: an entry that breaks a rule gives nothing
 * and leaves the others alone.
 */

export const MAX_ENVIRONMENTS = 50;
/** In one environment. */
export const MAX_SECRETS = 50;
/** For one secret. */
const MAX_HOSTS = 20;
/** Broker commands in one environment. */
export const MAX_COMMANDS = 20;

const name = z.string().regex(SECRET_NAME);
/** Any shape: whether it is a signature, and of what, is checked for each entry, so a broken one costs only its own. */
const signature = z.unknown().optional();

const entrySchema = z.strictObject({
  hosts: z.array(z.string()),
  wildcard: z.boolean(),
  header: z.string(),
  prefix: z.string(),
  variable: z.string(),
  at: z.string(),
  signature,
});
/** The parts of a broker command, in one place for the file and for the routes' bodies and answers. `long` is a program or a fixed argument, `text` anything else; a body limits both. */
export const commandParts = (text = z.string(), long = z.string()) => ({
  program: long,
  args: z.array(z.union([long, z.strictObject({ prefix: text, kind: text })]).describe("A text, or a place the worker fills in, with the fixed text right before it")),
  variables: z.array(z.strictObject({ variable: text, secret: text })),
});
const commandSchema = z.strictObject({
  ...commandParts(),
  at: z.string(),
  signature,
});
const bindingSchema = z.strictObject({ environment: name, at: z.string(), signature });
/** A track bound to no environment on purpose. */
const noneSchema = z.strictObject({ environment: z.null() });

/** Whether `key` is written as `normal` writes it; false for text it refuses. */
const written = (normal: (text: string) => string) => (key: string) => {
  try {
    return normal(key) === key;
  } catch {
    return false;
  }
};
/** Whether this is a track's key in the file. */
export const isTrackKey = written((text) => ticketIdentity(parseTicketRef(text)));
/** Whether this is a repo's key in the file. */
export const isRepoKey = written(parseRepoName);

/** What an environment is bound to: a track by its `ticketIdentity`, or a repo as `parseRepoName` gives it. */
export type BindingTarget = Pick<EnvironmentBindingContent, "kind" | "target">;

/** A track as the page sent it. The parser's own error quotes the text, which may be a key pasted in the wrong field. */
export function trackOf(text: string): TicketRef {
  try {
    const track = parseTicketRef(text);
    if (isTrackKey(ticketIdentity(track))) return track;
  } catch {
    // Refused below.
  }
  throw new InvalidRequest("a track is its issue, such as owner/repo#123; what was given is not, and is not repeated here; nothing was changed");
}

/** A track or a repo as the page sent it, named as `environments.json` names it. */
export function targetOf(kind: BindingTarget["kind"], text: string): BindingTarget {
  if (kind === "track") return { kind, target: ticketIdentity(trackOf(text)) };
  try {
    const target = parseRepoName(text);
    if (isRepoKey(target)) return { kind, target };
  } catch {
    // Refused below.
  }
  throw new InvalidRequest("a repo is owner/repo; what was given is not, and is not repeated here; nothing was changed");
}

const atMost = (max: number) => (record: object) => Object.keys(record).length <= max;

const environmentSchema = z.strictObject({
  secrets: z.record(name, entrySchema).refine(atMost(MAX_SECRETS)),
  /** Left out when there are none, so that a file without broker commands keeps its form. */
  commands: z.record(name, commandSchema).refine(atMost(MAX_COMMANDS)).optional(),
});

export const fileSchema = z.strictObject({
  version: z.literal(1),
  environments: z.record(name, environmentSchema).refine(atMost(MAX_ENVIRONMENTS)),
  tracks: z.record(z.string().refine(isTrackKey), z.union([noneSchema, bindingSchema])),
  repos: z.record(z.string().refine(isRepoKey), bindingSchema),
});
export type EnvironmentsFile = z.infer<typeof fileSchema>;

/** The hosts of each tracker that is no code host. A new tracker does not compile without its own. */
const TRACKER_HOSTS: Readonly<Record<Exclude<TrackerId, ProviderId>, readonly string[]>> = { linear: LINEAR_HOSTS };

const withoutWildcard = (host: string): string => host.replace(/^\*\./, "");

/** The names of every code host and tracker Klyro knows, whichever is configured: a worker writes there only through Klyro's own commands. */
const KLYRO_HOSTS: readonly string[] = [...Object.values(repoAccess).flatMap((access) => access.sandboxHosts), ...Object.values(TRACKER_HOSTS).flat()].map(withoutWildcard);

/** The rule for an environment's name, the same as for a secret's. */
export const ENVIRONMENT_NAME = SECRET_NAME;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A DNS name with a dot. Its last label starts with a letter: one that ends in a number, also as `0x7f`, is an address. */
export const DNS_NAME = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+(?=[a-z])${LABEL}$`);
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal)$/;

/** Hosts as an entry holds them: in lower case, sorted and without repeats. */
export function normalHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((host) => host.toLowerCase()))].sort();
}

/** Why an entry may not hold this host, in lower case and with `*.` before a wildcard; undefined when it may. It repeats nothing of the host. */
export function hostProblem(host: string): string | undefined {
  const base = withoutWildcard(host);
  if (!DNS_NAME.test(base)) return "a host is an exact name such as api.example.com, or *. before one, with no port, address or dot at the end";
  if (LOCAL_NAME.test(base)) return "a host cannot be a local name";
  const below = (a: string, b: string) => a === b || a.endsWith(`.${b}`);
  if (KLYRO_HOSTS.some((own) => below(base, own) || (base !== host && below(own, base)))) {
    return "a host cannot be, or cover, one of a code host or tracker of Klyro's: a worker writes there only through Klyro's own commands";
  }
  return undefined;
}

function hostsProblem(hosts: readonly string[], wildcard: boolean): string | undefined {
  if (hosts.length === 0 || hosts.length > MAX_HOSTS) return `a secret names 1 to ${MAX_HOSTS} hosts`;
  if (JSON.stringify(normalHosts(hosts)) !== JSON.stringify(hosts)) return "hosts are in lower case, sorted and without repeats";
  for (const host of hosts) {
    const problem = hostProblem(host);
    if (problem !== undefined) return problem;
  }
  const named = hosts.some(isWildcard);
  if (named && !wildcard) return "a wildcard host needs `wildcard: true` in what is signed";
  if (!named && wildcard) return "`wildcard: true` goes only with a wildcard host";
  return undefined;
}

const HEADER = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
/** Headers that say how a request is sent, in lower case; every `Proxy-*` too. */
const REFUSED_HEADERS: ReadonlySet<string> = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "trailer", "upgrade", "expect"]);

function headerProblem(header: string): string | undefined {
  if (!HEADER.test(header)) return "a header is the name of an HTTP header, of at most 64 characters";
  const lower = header.toLowerCase();
  if (REFUSED_HEADERS.has(lower) || lower.startsWith("proxy-")) return "that header says how a request is sent, so it cannot hold a secret";
  return undefined;
}

const PREFIX = /^(?:[\x21-\x7e](?:[\x20-\x7e]{0,30}[\x21-\x7e])?)?$/;

function prefixProblem(prefix: string): string | undefined {
  return PREFIX.test(prefix) ? undefined : "a prefix is at most 32 printable ASCII characters, with no space at either end";
}

const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Variables that change how programs run or sign in. */
const REFUSED_VARIABLES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "ENV",
  "IFS",
  "TMPDIR",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "PS4",
  "MAKEFLAGS",
  "OPENSSL_CONF",
  "REQUESTS_CA_BUNDLE",
  "AWS_CA_BUNDLE",
  "DENO_CERT",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "BROWSER",
  "BASH_ENV",
  "SANDBOX_RUNTIME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "GRPC_PROXY",
  // Names a shell keeps for itself: an `export` of a text under one fails, and in zsh ends the whole command line, or a program sees another value.
  ..."UID EUID GID EGID PPID USERNAME SECONDS RANDOM SRANDOM LINENO SHLVL SHELLOPTS BASHOPTS BASHPID HISTCMD HISTSIZE SAVEHIST HISTCHARS OPTIND FUNCNAME GROUPS DIRSTACK PIPESTATUS COLUMNS LINES MAILCHECK".split(" "),
  ..."TTYIDLE KEYTIMEOUT LISTMAX ERRNO ARGC FUNCNEST TRY_BLOCK_ERROR TRY_BLOCK_INTERRUPT ZLE_RPROMPT_INDENT EPOCHSECONDS EPOCHREALTIME KEYBOARD_HACK ARGV0".split(" "),
  // Names that change how a shell runs commands.
  ..."TMOUT PWD OLDPWD CDPATH FPATH NULLCMD READNULLCMD".split(" "),
]);
/** The same by how a name starts. */
const REFUSED_VARIABLE_STARTS: readonly string[] = [
  "KLYRO_",
  "GIT_",
  "GH_",
  "GITHUB_",
  "LINEAR_",
  "CLAUDE_",
  "ANTHROPIC_",
  "CODEX_",
  "LD_",
  "DYLD_",
  "NODE_",
  "NPM_",
  "PYTHON",
  "RUBY",
  "PERL",
  "JAVA_",
  "BASH_",
  "ZSH_",
  "XDG_",
  "SSH_",
  "SSL_",
  "CURL_",
  "SOPS_",
  "DOCKER_",
  "CLOUDSDK_",
  "CARGO_",
  "RUSTC_",
  "PIP_",
  "UV_",
  "YARN_",
  "PNPM_",
  "NIX_",
];

function variableProblem(variable: string): string | undefined {
  if (!VARIABLE.test(variable)) return "a variable is 1 to 64 capital letters, digits and underscores, and starts with a letter";
  if (REFUSED_VARIABLES.has(variable) || REFUSED_VARIABLE_STARTS.some((start) => variable.startsWith(start))) {
    return "that variable changes how programs run or sign in, so no secret can use it";
  }
  return undefined;
}

/** The first rule an entry breaks, or undefined. It repeats nothing of the entry. */
export function entryProblem(entry: Pick<EnvironmentSecretContent, "hosts" | "wildcard" | "header" | "prefix" | "variable">): string | undefined {
  return hostsProblem(entry.hosts, entry.wildcard) ?? headerProblem(entry.header) ?? prefixProblem(entry.prefix) ?? variableProblem(entry.variable);
}

/** Shells, refused as a broker command's program also with any other text after a digit, `-` or `.`. */
const SHELLS = "sh bash rbash dash zsh ksh mksh yash fish csh tcsh ash busybox nu elvish xonsh pwsh powershell".split(" ");
/** Interpreters refused in the same way. */
const VERSIONED_INTERPRETERS = "node python pypy ruby perl php lua".split(" ");
const REFUSED_AS_START: readonly string[] = [...SHELLS, ...VERSIONED_INTERPRETERS];
/** The other programs refused by name, also with a version at the end. */
const REFUSED_PROGRAMS: readonly string[] = [
  // Interpreters.
  "nodejs deno bun tsx ts-node pythonw ipython irb jruby luajit osascript tclsh wish expect r rscript java jshell groovy scala julia ghci elixir iex erl escript awk gawk mawk nawk swift dotnet guile racket sbcl",
  // Programs that start others.
  "env command xargs find parallel nohup setsid nice ionice taskset flock time timeout stdbuf script watch caffeinate arch sudo doas su runuser pkexec chroot nsenter unshare systemd-run sandbox-exec launchctl open screen tmux strace gdb lldb vi vim nvim emacs docker podman nerdctl kubectl make gmake cmake ninja just rake mvn gradle brew nix npm npx pnpm pnpx yarn corepack bunx pip pipx uv uvx poetry gem bundle cargo go git gh",
  // Programs that send to any host.
  "curl wget ssh scp sftp rsync nc ncat netcat socat telnet openssl",
  // Klyro and the AI runtimes.
  "klyro claude codex opencode",
].flatMap((names) => names.split(" "));
const VERSION = /^[-.]?[0-9][0-9.]*$/;

/** Whether a program is one Klyro never runs with a secret, by the last part of its path alone. */
export function refusedProgram(program: string): boolean {
  const last = basename(program).toLowerCase();
  const after = (name: string) => (last.startsWith(name) ? last.slice(name.length) : undefined);
  return (
    REFUSED_AS_START.some((name) => /^(?:$|[-.0-9])/.test(after(name) ?? "x")) ||
    REFUSED_PROGRAMS.some((name) => {
      const rest = after(name);
      return rest === "" || (rest !== undefined && VERSION.test(rest));
    })
  );
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_TEXT = 1000;
const MAX_ARGS = 32;
const MAX_PLACES = 8;
const MAX_PLACE_PREFIX = 200;
const MAX_COMMAND_VARIABLES = 10;

function programProblem(program: string): string | undefined {
  if (program.length > MAX_TEXT || CONTROL.test(program) || !isAbsolute(program) || resolve(program) !== program || basename(program) === "") {
    return `a program is its full path, of at most ${MAX_TEXT} characters, with no \`.\`, \`..\`, repeated slash, slash at the end or control character`;
  }
  if (refusedProgram(program)) return "that program is a shell or an interpreter, or it starts other programs or sends to any host, so it cannot be a broker command";
  return undefined;
}

/** A day that exists: `Date` moves one that does not to another day, or refuses it. */
function isDay(text: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return false;
  const day = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

/** What a worker may give for each kind of place, over the whole text. None allows a dot, a slash, a colon, `=`, `@`, a space or a hyphen at the start. */
const PLACES: Readonly<Record<PlaceKind, { readonly fits: (text: string) => boolean; readonly rule: string }>> = {
  number: { fits: (text: string) => /^(?:0|[1-9][0-9]{0,17})$/.test(text), rule: `the place takes ${PLACE_WORDS.number}, with no 0 before others` },
  word: { fits: (text: string) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(text), rule: `the place takes ${PLACE_WORDS.word}` },
  date: { fits: isDay, rule: `the place takes ${PLACE_WORDS.date}, on a day that exists` },
  uuid: { fits: (text: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text), rule: `the place takes ${PLACE_WORDS.uuid}: 32 hexadecimal digits with hyphens after the 8th, 12th, 16th and 20th` },
};
export { PLACE_KINDS };

export const isPlaceKind = (kind: string): kind is PlaceKind => Object.hasOwn(PLACES, kind);
const NO_KIND = `a place is one of the kinds ${PLACE_KINDS.join(", ")}`;

/** Why a worker's text does not fit a place of this kind, or undefined. It repeats nothing of either. */
export function placeProblem(kind: string, text: string): string | undefined {
  if (!isPlaceKind(kind)) return NO_KIND;
  return PLACES[kind].fits(text) ? undefined : PLACES[kind].rule;
}

function argsProblem(args: readonly EnvironmentCommandArgument[]): string | undefined {
  if (args.length > MAX_ARGS) return `a command has at most ${MAX_ARGS} arguments`;
  if (args.filter((arg) => typeof arg !== "string").length > MAX_PLACES) return `a command has at most ${MAX_PLACES} places the worker fills in`;
  for (const arg of args) {
    if (typeof arg === "string") {
      if (arg.length > MAX_TEXT || CONTROL.test(arg)) return `a fixed argument is at most ${MAX_TEXT} characters, with no control character`;
    } else {
      if (arg.prefix.length > MAX_PLACE_PREFIX || CONTROL.test(arg.prefix)) return `the text before a place is at most ${MAX_PLACE_PREFIX} characters, with no control character`;
      if (!isPlaceKind(arg.kind)) return NO_KIND;
    }
  }
  return undefined;
}

type CommandVariables = EnvironmentCommandContent["variables"];

/** Variables as a command holds them: sorted by variable, in code unit order. */
export function normalVariables(variables: CommandVariables): CommandVariables[number][] {
  return [...variables].sort((a, b) => (a.variable < b.variable ? -1 : a.variable > b.variable ? 1 : 0));
}

function variablesProblem(variables: CommandVariables): string | undefined {
  if (variables.length === 0 || variables.length > MAX_COMMAND_VARIABLES) return `a command has 1 to ${MAX_COMMAND_VARIABLES} variables with a secret`;
  for (const { variable, secret } of variables) {
    const problem = variableProblem(variable);
    if (problem !== undefined) return problem;
    if (!SECRET_NAME.test(secret)) return "a secret's name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter";
  }
  if (new Set(variables.map(({ variable }) => variable)).size < variables.length) return "a command names each variable once";
  if (normalVariables(variables).some(({ variable }, i) => variable !== variables[i]?.variable)) return "a command's variables are sorted";
  return undefined;
}

/** The first rule a broker command breaks, or undefined. It repeats nothing of the command. */
export function commandProblem(command: Pick<EnvironmentCommandContent, "program" | "args" | "variables">): string | undefined {
  return programProblem(command.program) ?? argsProblem(command.args) ?? variablesProblem(command.variables);
}
