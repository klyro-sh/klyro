import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { Inbox, SecretRequestGate } from "../decisions/inbox.js";
import { type Decision, MAX_EVIDENCE, MAX_FACT, MAX_REQUEST_HOST, SECRET_ADDED, SECRET_REQUEST_PREFIX } from "../decisions/model.js";
import { parseAllowlist } from "../egress/allowlist.js";
import { readEgressFile } from "../egress/session-file.js";
import { hostProblem } from "../environments/model.js";
import { describeTarget, type EnvironmentsSnapshot, type EnvironmentStore, type TicketEnvironment } from "../environments/store.js";
import type { EventBus } from "../events/bus.js";
import { parseRepoName } from "../github/refs.js";
import { withLock } from "../lock.js";
import { quotedFact } from "../pipeline/held-findings.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { formatTicketRef, parseTicketRef, type TicketRef, ticketIdentity, ticketRepo } from "../refs.js";
import { type OutgoingCheckDeps, SHORTEST_VALUE, type StoredSecretCheck } from "../secret-store/outgoing.js";
import { checkSecretName } from "../secret-store/store.js";
import { cut, LINE_END } from "../text.js";
import { DEFAULT_ALLOWED_DOMAINS } from "./sandbox.js";
import { reaches } from "./session-secrets.js";

/**
 * `klyro worker need-secret` (SPEC.md "Asking for a secret"): a worker asks the
 * owner for a secret, by name, host and reason, as a decision in the inbox. A
 * request gives nothing: only the value the owner stores and the entry they
 * sign do. This file reads names and hosts alone, never a value.
 */

/** The most requests of one ticket, whatever became of them. */
const MAX_REQUESTS = 5;
const MAX_WHY = 300;
/** Klyro keeps the owner's push keys under these names. */
const PUSH_PREFIX = "klyro-push-";
const MAX_QUESTION = 300;
const MAX_EFFECT = 2000;
const MAX_SOURCE = 500;

/** A secret at a host, for the workers of a ticket on a track. */
export interface SecretWanted {
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  readonly secret: string;
  readonly host: string;
}

interface ReadySources {
  readonly environments: Pick<EnvironmentStore, "forTicket">;
  readonly store: Pick<OutgoingCheckDeps["store"], "list">;
}

/** Whether the workers of a ticket get a secret at a host. */
export interface SecretReadiness {
  /** What is missing, in Klyro's words; empty when the secret is ready. */
  readonly missing: readonly string[];
  readonly found: TicketEnvironment;
  /** Whether the secret store has a value under the name. */
  readonly stored: boolean;
}

/** Looks whether a secret is ready, for the command and for the owner's answer alike. Rejects when the environments or the store cannot be read. */
export async function secretReadiness({ environments, store }: ReadySources, { track, ticket, secret, host }: SecretWanted): Promise<SecretReadiness> {
  const found = await environments.forTicket(track, repoOf(ticket));
  const stored = (await store.list()).includes(secret);
  const missing = [...environmentMissing(found, secret, host), ...(stored ? [] : [`the secret store has no value for ${secret}; \`klyro secret set ${secret}\` stores one`])];
  return { missing, found, stored };
}

function environmentMissing(found: TicketEnvironment, secret: string, host: string): string[] {
  if (found.kind === "none") return [found.binding === undefined ? "no environment is bound to the ticket's track or repo" : `${describeTarget(found.binding)} is bound to no environment on purpose`];
  if (found.kind === "refused") return [found.why];
  const entry = found.secrets.find((e) => e.secret === secret);
  if (entry !== undefined) return covers(entry.hosts, host) ? [] : [`the entry of ${secret} in ${found.name} does not have the host ${host}`];
  const refused = found.refused.find((e) => e.secret === secret);
  return [refused === undefined ? `${found.name} has no entry for ${secret}` : `the entry of ${secret} in ${found.name} does not count: ${refused.why}`];
}

/** What `Inbox.answer` checks an answer to a request with. */
export function secretRequestGate({ look, ...sources }: ReadySources & { readonly look: StoredSecretCheck["look"] }): SecretRequestGate {
  return {
    missing: async (wanted) => (await secretReadiness(sources, wanted)).missing,
    note: async (text) => {
      // `look` reads no store for a text that is too short for a value, and a note is taken only once the store was read.
      const looked = await look(text.padEnd(SHORTEST_VALUE));
      if ("unread" in looked) return "unread";
      return looked.found.size > 0 ? "secret" : "clean";
    },
  };
}

export interface NeedSecretDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly session: string;
  readonly ticket: TicketRef;
  /** The track of the ticket; rejects when there is none. */
  readonly track: () => Promise<TicketRef>;
  readonly environments: Pick<EnvironmentStore, "forTicket" | "snapshot">;
  readonly store: ReadySources["store"];
  readonly inbox: () => Promise<Pick<Inbox, "store" | "post">>;
  readonly events: Pick<EventBus, "append" | "read">;
  readonly network: () => Promise<Pick<KlyroConfig["sessions"]["network"], "allow" | "egressProxy">>;
}

interface Asked {
  readonly secret: string;
  readonly host: string;
  readonly why: string;
}

/** Runs the command, and gives the lines it prints. */
export async function needSecret(deps: NeedSecretDeps, typed: Asked): Promise<readonly string[]> {
  const asked = checkAsked(typed);
  const { secret, host } = asked;
  const wanted: SecretWanted = { track: await deps.track(), ticket: deps.ticket, secret, host };
  const readiness = await secretReadiness(deps, wanted);
  if (readiness.missing.length === 0) return [await readyLine(deps, readiness.found, wanted)];

  const id = requestId(wanted);
  const inbox = await deps.inbox();
  const lock = join(deps.stateDir, `secret-request-${hash16(ticketIdentity(deps.ticket))}.lock`);
  return withLock(lock, { clock: deps.clock, waitMs: 60_000, retryMs: 100 }, async () => {
    const before = await inbox.store.latest(id);
    if (before !== undefined && before.status !== "open") throw new Refusal(`this ticket asked for ${secret} at ${host} before, and that is settled; ask your manager`);
    if (before !== undefined) {
      await tellManager(deps, before, asked);
      return [id, "You asked for it already, and the owner has not answered yet; nothing was posted.", ...whatNext(id)];
    }
    const ticket = ticketIdentity(deps.ticket);
    const requests = (await inbox.store.list()).filter(({ posted }) => posted.secretRequest !== undefined && posted.ticket === ticket);
    if (requests.length >= MAX_REQUESTS) throw new Refusal(`this ticket asked for ${MAX_REQUESTS} secrets already, the most it may; ask your manager`);
    const evidence = { readiness, environments: await deps.environments.snapshot(), network: await deps.network() };
    const { decision } = await inbox.post(secretRequest(wanted, asked.why, deps.session, evidence), { secretRequest: true });
    await tellManager(deps, decision, asked);
    return [id, "Posted for the owner. Your manager acts on the answer.", ...whatNext(id)];
  });
}

const whatNext = (id: string): string[] => [
  "Nobody ever sends you the value: do not ask for it, and look for no other way to it.",
  `Go on with what does not need the secret, or run \`klyro worker waiting decision ${id}\` and end your turn.`,
];

/** What was typed, by the rules. A refusal names the rule and repeats nothing. */
function checkAsked({ secret, host: typedHost, why }: Asked): Asked {
  checkSecretName(secret);
  if (secret.startsWith(PUSH_PREFIX)) throw new InvalidRequest(`a name that starts with ${PUSH_PREFIX} is one of Klyro's own, which no worker gets`);
  const host = typedHost.toLowerCase();
  if (host.length > MAX_REQUEST_HOST) throw new InvalidRequest(`a host is at most ${MAX_REQUEST_HOST} characters here`);
  if (host.includes("*")) throw new InvalidRequest("a request names one exact host, not a wildcard");
  const problem = hostProblem(host);
  if (problem !== undefined) throw new InvalidRequest(problem);
  if (LINE_END.test(why) || /\p{Cc}/u.test(why)) throw new InvalidRequest("the reason is one line with no control character");
  if (why.includes("`")) throw new InvalidRequest("the reason holds no backtick");
  if (why.trim() === "" || why.length > MAX_WHY) throw new InvalidRequest(`the reason is 1 to ${MAX_WHY} characters`);
  return { secret, host, why: why.trim() };
}

/** What a worker is told of a secret that is ready. */
async function readyLine({ stateDir, session }: NeedSecretDeps, found: TicketEnvironment, { secret, host }: SecretWanted): Promise<string> {
  const file = await readEgressFile(stateDir, session);
  const own = file.kind === "ok" ? file.secrets : undefined;
  const has = own !== undefined && found.kind === "environment" && own.environment === found.name && own.names.includes(secret) && covers(own.hosts, host);
  return has
    ? `${secret} is ready for ${host}; klyro worker secrets says how to use it.`
    : `${secret} is ready for ${host}. This session gets it when it is started again; ask your manager with klyro worker ask.`;
}

/** Appends the event of a request once, also when an earlier append failed. */
async function tellManager({ events, session }: NeedSecretDeps, { posted }: Decision, { secret, host }: Asked): Promise<void> {
  const track = parseTicketRef(posted.track);
  const { id, ticket = "" } = posted;
  try {
    if ((await events.read(track)).some((e) => e.type === "secret-requested" && e.detail.includes(id))) return;
    await events.append(track, [
      {
        type: "secret-requested",
        ticket,
        session,
        detail: `${session} asked the owner for the secret ${secret} at ${host} for ${ticket}, in the decision ${id}. Check in the brief and the repo that the ticket needs it there; when it does not, withdraw the decision and tell the worker.`,
      },
    ]);
  } catch {
    throw new Refusal(`${id} is posted, but your manager could not be told of it; run the same command again`);
  }
}

const hash16 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const requestId = ({ ticket, secret, host }: SecretWanted): string => `${SECRET_REQUEST_PREFIX}${hash16([ticketIdentity(ticket), secret, host].join("\n"))}`;
const repoOf = (ticket: TicketRef): string => parseRepoName(ticketRepo(ticket));
const covers = (hosts: readonly string[], host: string): boolean => reaches(parseAllowlist(hosts), host);

/** What the evidence is made from. */
interface Evidence {
  readonly readiness: SecretReadiness;
  readonly environments: EnvironmentsSnapshot;
  readonly network: Pick<KlyroConfig["sessions"]["network"], "allow" | "egressProxy">;
}

/** As many items as fit in `max`, at least one, and how many are left out. No item is cut. */
function listed(items: readonly string[], max: number): string {
  const text = (shown: number): string => `${items.slice(0, shown).join(", ")}${shown < items.length ? ` and ${items.length - shown} more; the Environments page shows them` : ""}`;
  let shown = items.length;
  while (shown > 1 && text(shown).length > max) shown -= 1;
  return text(shown);
}

/** `make` with a list in what it leaves of `max`. */
const withList = (items: readonly string[], max: number, make: (list: string) => string): string => make(listed(items, max - make("").length));

/** The entry of the secret in the environment that the ticket's binding names, if any. Hosts that no entry may hold, which only a change by hand puts there, are left out. */
function entryIn({ readiness: { found }, environments }: Evidence, secret: string): { environment: string | undefined; exists: boolean; hosts: readonly string[]; why?: string | undefined; entry: boolean } {
  const environment = found.kind === "environment" ? found.name : found.kind === "refused" ? found.environment : undefined;
  const there = environments.environments.find(({ name }) => name === environment);
  const entry = there?.entries.find((e) => e.secret === secret);
  return { environment, exists: there !== undefined, entry: entry !== undefined, hosts: entry?.hosts.filter((host) => hostProblem(host) === undefined) ?? [], why: entry?.why };
}

/** The decision, as `Inbox.post` takes it. */
function secretRequest(wanted: SecretWanted, why: string, session: string, evidence: Evidence): Record<string, unknown> {
  const { secret, host } = wanted;
  const { found } = evidence.readiness;
  const ticket = formatTicketRef(wanted.ticket);
  const byRepo = found.kind !== "none" && found.binding.kind === "repo";
  const question = (whose: string): string => `Give the workers of ${whose} the secret ${secret} for ${host}?`;
  const named = question(byRepo ? repoOf(wanted.ticket) : formatTicketRef(wanted.track));
  const source = (who: string): string => `the worker of ${who}; a text that it read may have written them`;
  return {
    id: requestId(wanted),
    track: formatTicketRef(wanted.track),
    ticket,
    session,
    question: named.length <= MAX_QUESTION ? named : question(byRepo ? "this repo" : "this track"),
    why: "A worker asks for this secret. Only you can give it: you store the value and sign the entry that names its hosts. An answer here gives nothing by itself. Never put a value in the note.",
    evidence: [
      ...evidenceFacts(wanted, evidence).slice(0, MAX_EVIDENCE - 1),
      { fact: quotedFact("The worker's words: ", why, MAX_WHY), source: source(ticket).length <= MAX_SOURCE ? source(ticket) : source("this ticket") },
    ],
    options: [
      {
        id: SECRET_ADDED,
        label: "I added it",
        effect: addedEffect(wanted, evidence),
        example: `The worker is started again, and its requests to ${host} can use ${secret}. It never sees the value.`,
      },
      {
        id: "decline",
        label: "Do not give it",
        effect: "The ticket is held and the worker is told. Nothing that you stored or signed changes.",
        example: "The track's manager holds the ticket and tells the worker to look for no other way to the key.",
      },
    ],
    recommended: "decline",
    recommendedBecause: "Klyro cannot tell whether the ticket needs this secret, and declining gives nobody anything.",
    meanwhile: "The worker goes on with what does not need the secret, or waits for your answer.",
    secretRequest: { secret, host },
  };
}

function evidenceFacts({ track, ticket, secret, host }: SecretWanted, evidence: Evidence): { fact: string; source: string }[] {
  const { readiness, environments, network } = evidence;
  const facts = [
    { fact: cut(environmentFact(readiness.found, track, ticket), MAX_FACT), source: "your environments, read now" },
    { fact: entryFact(evidence, secret), source: "your environments, read now" },
    {
      fact: readiness.stored ? storedFact(environments, secret) : `The secret store has no value for ${secret}.`,
      source: readiness.stored ? "the names in the secret store, and your environments" : "the names in the secret store",
    },
  ];
  const source = "Klyro's config, read now";
  if (!reaches(parseAllowlist([...DEFAULT_ALLOWED_DOMAINS, ...network.allow]), host)) facts.push({ fact: `${host} is not in sessions.network.allow, so no worker can use the secret there yet.`, source });
  if (!network.egressProxy) facts.push({ fact: "sessions.network.egressProxy is off, so no worker can use a secret yet.", source });
  return facts;
}

function environmentFact(found: TicketEnvironment, track: TicketRef, ticket: TicketRef): string {
  if (found.kind === "environment") return `The ticket's workers get the environment ${found.name}: ${describeTarget(found.binding)} is bound to it.`;
  if (found.kind === "refused") return `The ticket's workers get no environment: ${found.why}.`;
  if (found.binding !== undefined) return `The ticket's workers get no environment: ${describeTarget(found.binding)} is bound to none on purpose.`;
  return `The ticket's workers get no environment: none is bound to track ${formatTicketRef(track)} or to repo ${repoOf(ticket)}.`;
}

function entryFact(evidence: Evidence, secret: string): string {
  const { environment, entry, hosts, why } = entryIn(evidence, secret);
  if (environment === undefined) return `There is no environment for the ticket, so no entry for ${secret} either.`;
  if (!entry) return `${environment} has no entry for ${secret}.`;
  const state = why === undefined ? "" : ` It does not count: ${why}.`;
  if (hosts.length === 0) return `${environment} has an entry for ${secret}.${state}`;
  return withList(hosts, MAX_FACT, (list) => `${environment} has an entry for ${secret}.${state} Its hosts: ${list}`);
}

/** Whose key a stored value is, and who else can use it: the entries and the broker commands that count. */
function storedFact({ environments }: EnvironmentsSnapshot, secret: string): string {
  const lead = `The secret store has a value for ${secret}: this is a key that you stored before.`;
  const users = environments.flatMap(({ name, entries, commands }) => {
    const hosts = entries.find((e) => e.secret === secret && e.why === undefined)?.hosts ?? [];
    const run = commands.filter((c) => c.why === undefined && c.variables.some((v) => v.secret === secret)).map(({ command }) => `the command ${command}`);
    const uses = [...hosts, ...run];
    return uses.length === 0 ? [] : [`${name} (${listed(uses, 350)})`];
  });
  return users.length === 0 ? `${lead} No environment uses it.` : withList(users, MAX_FACT, (list) => `${lead} It is used by ${list}`);
}

/** What the owner does before they choose "added": only what is missing. */
function addedEffect({ track, secret, host }: SecretWanted, evidence: Evidence): string {
  const { found, stored } = evidence.readiness;
  const { environment, exists, entry, hosts, why } = entryIn(evidence, secret);
  const trackText = formatTicketRef(track);
  const trackName = trackText.length <= MAX_SOURCE ? `the track ${trackText}` : "this track";
  const steps: string[] = [];
  if (!stored) steps.push(`Store the value in a terminal on Klyro's machine:\n\`klyro secret set ${secret}\``);
  if (found.kind === "none") {
    const ends = found.binding === undefined ? "" : " The track is bound to none on purpose, and a new binding ends that.";
    steps.push(`On the Environments page, make an environment or choose one, and sign its binding to ${trackName}, whose workers then get every secret in it.${ends}`);
  } else if (found.kind === "refused") {
    steps.push(exists ? `On the Environments page, sign the binding to ${found.environment} again: it does not count now.` : `On the Environments page, make the environment ${found.environment}, which the binding names.`);
  }
  const place = environment ?? "that environment";
  const has = covers(hosts, host);
  if (!entry) steps.push(`On the Environments page, add an entry for ${secret} with the host ${host} to ${place}, and sign it.`);
  else if (!has) steps.push(`On the Environments page, add the host ${host} to the entry for ${secret} in ${place}, and sign it${why === undefined ? "" : ": it does not count now"}.`);
  else if (why !== undefined) steps.push(`On the Environments page, sign the entry for ${secret} in ${place} again, with the host ${host}: it does not count now.`);
  const staying = entry && hosts.length > 0 && (!has || why !== undefined);
  const make = (list: string): string =>
    [
      "Do this first:",
      ...steps.map((step, i) => `${i + 1}. ${step}`),
      "",
      ...(staying ? [`These hosts of the entry stay: ${list}`, ""] : []),
      ...(stored ? [`A value is stored already: signing gives this same key to ${host}.`, ""] : []),
      "Then choose this answer: the worker waits for it.",
    ].join("\n");
  return staying ? withList(hosts, MAX_EFFECT, make) : make("");
}
