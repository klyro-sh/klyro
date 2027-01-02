import type { KlyroConfig } from "../config.js";
import { MAX_EVIDENCE, MAX_FACT, SECRET_ADDED } from "../decisions/model.js";
import { quotedFact } from "../decisions/quoted-fact.js";
import { parseAllowlist } from "../egress/allowlist.js";
import { hostProblem } from "../environments/model.js";
import { describeTarget, type EnvironmentsSnapshot, type TicketEnvironment } from "../environments/store.js";
import { parseRepoName } from "../github/refs.js";
import { formatTicketRef, type TicketRef, ticketRepo } from "../refs.js";
import { cut } from "../text.js";
import type { SecretReadiness, SecretWanted } from "./need-secret.js";
import { DEFAULT_ALLOWED_DOMAINS } from "./sandbox.js";
import { reaches } from "./session-secrets.js";

/** The texts of a worker's request for a secret: its question, its evidence and what each answer does. All but the worker's reason are Klyro's own. */

const MAX_QUESTION = 300;
const MAX_EFFECT = 2000;
const MAX_SOURCE = 500;

/** The repo of a ticket, as a binding names it. */
export const repoOf = (ticket: TicketRef): string => parseRepoName(ticketRepo(ticket));
/** Whether an entry's hosts cover a host, by name or by a wildcard. */
export const covers = (hosts: readonly string[], host: string): boolean => reaches(parseAllowlist(hosts), host);

/** What the evidence is made from. */
export interface Evidence {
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

/** The decision with this id, as `Inbox.post` takes it. */
export function secretRequest(id: string, wanted: SecretWanted, why: string, session: string, evidence: Evidence): Record<string, unknown> {
  const { secret, host } = wanted;
  const { found } = evidence.readiness;
  const ticket = formatTicketRef(wanted.ticket);
  const byRepo = found.kind !== "none" && found.binding.kind === "repo";
  const question = (whose: string): string => `Give the workers of ${whose} the secret ${secret} for ${host}?`;
  const named = question(byRepo ? repoOf(wanted.ticket) : formatTicketRef(wanted.track));
  const source = (who: string): string => `the worker of ${who}; a text that it read may have written them`;
  return {
    id,
    track: formatTicketRef(wanted.track),
    ticket,
    session,
    question: named.length <= MAX_QUESTION ? named : question(byRepo ? "this repo" : "this track"),
    why: "A worker asks for this secret. Only you can give it: you store the value and sign the entry that names its hosts. An answer here gives nothing by itself. Never put a value in the note.",
    evidence: [
      ...evidenceFacts(wanted, evidence).slice(0, MAX_EVIDENCE - 1),
      { fact: quotedFact("The worker's words: ", why, why.length), source: source(ticket).length <= MAX_SOURCE ? source(ticket) : source("this ticket") },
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
