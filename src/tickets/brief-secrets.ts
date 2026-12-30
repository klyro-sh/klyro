import type { EnvironmentStore } from "../environments/store.js";
import type { TicketRef } from "../refs.js";
import type { SecretStore } from "../secret-store/store.js";

/**
 * Whether a worker would get the secrets its ticket's brief names (SPEC
 * "Placeholders"). A manager reads the problems, so they hold only names the
 * brief has and the name of the environment: never another secret, a host, a
 * header, a variable, a value, or the text of an error.
 */

/** What the check reads. It lists the names in the secret store and never opens a value. */
export interface BriefSecretSources {
  readonly environments: Pick<EnvironmentStore, "forTicket">;
  readonly store: Pick<SecretStore, "list">;
}

/** Why a worker on `track`, with a ticket in `repo` (`owner/repo`), would not get the secrets in `names`; empty when it would. Never rejects. */
export type BriefSecretsCheck = (track: TicketRef, repo: string, names: readonly string[]) => Promise<readonly string[]>;

const cannotTell = (what: string): string => `Klyro cannot tell which secrets there are: ${what} cannot be read`;

export const NO_TRACK_PROBLEM = "the ticket is on no track here, so its worker gets no secrets";
export const TRACK_UNREAD_PROBLEM = cannotTell("the ticket's track");
/** For a service built without the check: a gate that is not wired in refuses. */
export const NO_CHECK_PROBLEM = "Klyro cannot tell which secrets there are: it has no check for them here";

/** The sentence before the problems. */
export const SECRETS_MISSING = "Its worker would not get these secrets:";

/** What a manager does about them. */
const WHAT_TO_DO =
  "Ask the owner with a decision (they add a secret on the Environments page and store its value with klyro secret set), or take the name out of the brief's secrets: line.";

/** The problems under their sentence, one per line. */
export const secretProblemsText = (problems: readonly string[]): string => [SECRETS_MISSING, ...problems.map((problem) => `- ${problem}`)].join("\n");

/** Why the ticket called `name` cannot be ready. */
export const secretsRefusal = (name: string, problems: readonly string[]): string => `${name} cannot be ready. ${secretProblemsText(problems)}\n${WHAT_TO_DO}`;

/** What `get` gives, or undefined when it fails. The error is dropped, since its text could hold anything. */
async function readOr<T>(get: () => Promise<T>): Promise<T | undefined> {
  try {
    return await get();
  } catch {
    return undefined;
  }
}

/** The check over the owner's environments, as a worker's start reads them, and the names in the secret store. */
export function briefSecretsCheck({ environments, store }: BriefSecretSources): BriefSecretsCheck {
  return async (track, repo, names) => {
    const found = await readOr(() => environments.forTicket(track, repo));
    if (found === undefined) return [cannotTell("the environments")];
    if (found.kind === "none") return ["no environment is bound to the ticket's track or repo"];
    if (found.kind === "refused") return ["the binding of the ticket's track or repo does not count; the Environments page says why"];
    const stored = await readOr(() => store.list());
    if (stored === undefined) return [cannotTell("the secret store")];
    const counting = new Set([...found.secrets.map(({ secret }) => secret), ...found.commands.flatMap(({ variables }) => variables.map(({ secret }) => secret))]);
    const refused = new Set(found.refused.map(({ secret }) => secret));
    return names.flatMap((name) => {
      if (counting.has(name)) return stored.includes(name) ? [] : [`${name} of ${found.name} has no value stored`];
      // The reason stays out: it can name another secret.
      return [refused.has(name) ? `${name} of ${found.name} does not count; the Environments page says why` : `${name} is not in the environment ${found.name}`];
    });
  };
}
