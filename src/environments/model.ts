import { z } from "zod";
import { repoAccess } from "../codehost/access.js";
import type { EnvironmentBindingContent, EnvironmentSecretContent } from "../decisions/passkey.js";
import { parseRepoName } from "../github/refs.js";
import { LINEAR_HOSTS } from "../linear/refs.js";
import { InvalidRequest } from "../refusal.js";
import { parseTicketRef, type ProviderId, type TicketRef, ticketIdentity, type TrackerId } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";

/**
 * What an environment may hold (SPEC "Environments"): the shape of
 * `environments.json`, and the rules on a secret's hosts, header, prefix and
 * variable. The rules hold when an entry is stored and again when it is used,
 * so the schema only checks types: an entry that breaks a rule gives nothing
 * and leaves the others alone.
 */

export const MAX_ENVIRONMENTS = 50;
/** In one environment. */
export const MAX_SECRETS = 50;
/** For one secret. */
const MAX_HOSTS = 20;

/** What an entry says when the owner names no other header or prefix. */
export const DEFAULT_HEADER = "Authorization";
export const DEFAULT_PREFIX = "Bearer";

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

export const fileSchema = z.strictObject({
  version: z.literal(1),
  environments: z.record(name, z.strictObject({ secrets: z.record(name, entrySchema).refine(atMost(MAX_SECRETS)) })).refine(atMost(MAX_ENVIRONMENTS)),
  tracks: z.record(z.string().refine(isTrackKey), z.union([noneSchema, bindingSchema])),
  repos: z.record(z.string().refine(isRepoKey), bindingSchema),
});
export type EnvironmentsFile = z.infer<typeof fileSchema>;

/** The hosts of each tracker that is no code host. A new tracker does not compile without its own. */
const TRACKER_HOSTS: Readonly<Record<Exclude<TrackerId, ProviderId>, readonly string[]>> = { linear: LINEAR_HOSTS };

const withoutWildcard = (host: string): string => host.replace(/^\*\./, "");

/** The names of every code host and tracker Klyro knows, whichever is configured: a worker writes there only through Klyro's own commands. */
const KLYRO_HOSTS: readonly string[] = [...Object.values(repoAccess).flatMap((access) => access.sandboxHosts), ...Object.values(TRACKER_HOSTS).flat()].map(withoutWildcard);

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A DNS name with a dot. Its last label starts with a letter: one that ends in a number, also as `0x7f`, is an address. */
export const DNS_NAME = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+(?=[a-z])${LABEL}$`);
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal)$/;

/** Hosts as an entry holds them: in lower case, sorted and without repeats. */
export function normalHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((host) => host.toLowerCase()))].sort();
}

function hostProblem(host: string): string | undefined {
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
  const named = hosts.some((host) => host.startsWith("*."));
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
    return "that variable changes how programs run or sign in, so it cannot hold a placeholder";
  }
  return undefined;
}

/** The first rule an entry breaks, or undefined. It repeats nothing of the entry. */
export function entryProblem(entry: Pick<EnvironmentSecretContent, "hosts" | "wildcard" | "header" | "prefix" | "variable">): string | undefined {
  return hostsProblem(entry.hosts, entry.wildcard) ?? headerProblem(entry.header) ?? prefixProblem(entry.prefix) ?? variableProblem(entry.variable);
}
