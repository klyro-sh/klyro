import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { Inbox, SecretRequestGate } from "../decisions/inbox.js";
import { type Decision, MAX_REQUEST_HOST, SECRET_REQUEST_PREFIX } from "../decisions/model.js";
import { readEgressFile } from "../egress/session-file.js";
import { hostProblem } from "../environments/model.js";
import { describeTarget, type EnvironmentStore, type TicketEnvironment } from "../environments/store.js";
import type { EventBus } from "../events/bus.js";
import { withLock } from "../lock.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { parseTicketRef, sameTicket, type TicketRef, ticketIdentity } from "../refs.js";
import { type OutgoingCheckDeps, SHORTEST_VALUE, type StoredSecretCheck } from "../secret-store/outgoing.js";
import { checkSecretName } from "../secret-store/store.js";
import { LINE_END } from "../text.js";
import { covers, repoOf, secretRequest } from "./need-secret-text.js";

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
    const requests = (await inbox.store.list()).filter(({ posted }) => posted.secretRequest !== undefined && posted.ticket !== undefined && sameTicket(parseTicketRef(posted.ticket), deps.ticket));
    if (requests.length >= MAX_REQUESTS) throw new Refusal(`this ticket asked for ${MAX_REQUESTS} secrets already, the most it may; ask your manager`);
    const evidence = { readiness, environments: await deps.environments.snapshot(), network: await deps.network() };
    const { decision } = await inbox.post(secretRequest(id, wanted, asked.why, deps.session, evidence), { secretRequest: true });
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
