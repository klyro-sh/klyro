import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { ChangeRef, ProviderId, TicketRef } from "../refs.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

export function createCodeHosts(client: GitHubClient): CodeHosts {
  return { github: new GitHubCodeHost(client) };
}

/** The code host a ticket's or change's ref belongs to. */
export function codeHostFor(hosts: CodeHosts, ref: TicketRef | ChangeRef): CodeHost {
  return hosts[ref.provider];
}
