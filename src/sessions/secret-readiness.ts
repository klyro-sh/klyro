import { parseAllowlist } from "../egress/allowlist.js";
import { readEgressFile } from "../egress/session-file.js";
import { describeTarget, type EnvironmentStore, type TicketEnvironment } from "../environments/store.js";
import { parseRepoName } from "../github/refs.js";
import { type TicketRef, ticketRepo } from "../refs.js";
import type { OutgoingCheckDeps } from "../secret-store/outgoing.js";
import { reaches } from "./session-secrets.js";

// When a secret is ready for the workers of a ticket (SPEC.md "Asking for a secret").

/** The repo of a ticket, as a binding names it. */
export const repoOf = (ticket: TicketRef): string => parseRepoName(ticketRepo(ticket));
/** Whether an entry's hosts cover a host, by name or by a wildcard. */
export const covers = (hosts: readonly string[], host: string): boolean => reaches(parseAllowlist(hosts), host);

/** A secret at a host, for the workers of a ticket on a track. */
export interface SecretWanted {
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  readonly secret: string;
  readonly host: string;
}

/** Where readiness is read from: names and signed entries, never a value. */
export interface ReadySources {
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

/** Whether the egress file of a session names the secret and its host, in the environment that `found` gives its ticket. The file says what the session's next start gets: a restart writes it before it stops the old process. */
export async function egressFileHas(stateDir: string, session: string, found: TicketEnvironment, { secret, host }: Pick<SecretWanted, "secret" | "host">): Promise<boolean> {
  const file = await readEgressFile(stateDir, session);
  const own = file.kind === "ok" ? file.secrets : undefined;
  return own !== undefined && found.kind === "environment" && own.environment === found.name && own.names.includes(secret) && covers(own.hosts, host);
}

function environmentMissing(found: TicketEnvironment, secret: string, host: string): string[] {
  if (found.kind === "none") return [found.binding === undefined ? "no environment is bound to the ticket's track or repo" : `${describeTarget(found.binding)} is bound to no environment on purpose`];
  if (found.kind === "refused") return [found.why];
  const entry = found.secrets.find((e) => e.secret === secret);
  if (entry !== undefined) return covers(entry.hosts, host) ? [] : [`the entry of ${secret} in ${found.name} does not have the host ${host}`];
  const refused = found.refused.find((e) => e.secret === secret);
  return [refused === undefined ? `${found.name} has no entry for ${secret}` : `the entry of ${secret} in ${found.name} does not count: ${refused.why}`];
}
