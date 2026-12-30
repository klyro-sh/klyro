import { parseAllowlist } from "../egress/allowlist.js";
import { placeholderOf } from "../egress/injection.js";
import { countingSecrets } from "../egress/serve-secrets.js";
import { readEgressFile } from "../egress/session-file.js";
import type { EnvironmentStore } from "../environments/store.js";
import { Refusal } from "../refusal.js";
import { reaches } from "./session-secrets.js";

/**
 * What `klyro worker secrets` tells a worker of its secrets (SPEC.md
 * "Placeholders"): how to use each, from the session's own egress file and the
 * owner's environments. It never opens the secret store, so it knows no value.
 */

export interface WorkerSecret {
  readonly name: string;
  readonly variable: string;
  readonly placeholder: string;
  readonly header: string;
  readonly prefix: string;
  readonly hosts: readonly string[];
  /** Those of `hosts` that the session's own list does not allow. */
  readonly closedHosts: readonly string[];
}

export interface WorkerSecrets {
  readonly secrets: readonly WorkerSecret[];
  /** The names the session started with whose entries do not count now. */
  readonly notUsable: readonly string[];
}

/** The secrets of `session`. Throws when its file is bad or the environments cannot be read, so that neither looks like a session without secrets. */
export async function workerSecrets(stateDir: string, session: string, environments: Pick<EnvironmentStore, "forTicket">): Promise<WorkerSecrets> {
  const file = await readEgressFile(stateDir, session);
  if (file.kind === "bad") throw new Refusal(`this session's egress file is bad (${file.reason}), so Klyro cannot tell which secrets it has; ask your manager with \`klyro worker ask\``);
  if (file.kind === "missing" || file.secrets === undefined) return { secrets: [], notUsable: [] };
  const counting = await countingSecrets(file.secrets, environments);
  const allowed = parseAllowlist(file.hosts);
  return {
    secrets: counting.map(({ secret, variable, header, prefix, hosts }) => ({
      name: secret,
      variable,
      placeholder: placeholderOf(secret),
      header,
      prefix,
      hosts,
      closedHosts: hosts.filter((host) => !reaches(allowed, host)),
    })),
    notUsable: file.secrets.names.filter((name) => !counting.some(({ secret }) => secret === name)),
  };
}

function secretLines({ name, variable, placeholder, header, prefix, hosts, closedHosts }: WorkerSecret): string[] {
  const shown = hosts.map((host) => (closedHosts.includes(host) ? `${host} (closed for this session; ask your manager)` : host));
  return [`${name}: ${variable}=${placeholder}`, `  send it as ${header}: ${prefix === "" ? "" : `${prefix} `}$${variable}`, `  to ${shown.join(", ")}`];
}

/** The same as the plain listing has it. */
export function workerSecretsLines({ secrets, notUsable }: WorkerSecrets): string[] {
  if (secrets.length === 0 && notUsable.length === 0) return ["This session has no secrets."];
  return [...secrets.flatMap(secretLines), ...notUsable.map((name) => `${name}: not usable now; ask your manager with \`klyro worker ask\``)];
}
