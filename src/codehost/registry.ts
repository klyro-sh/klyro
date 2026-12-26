import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { KlyroConfig } from "../config.js";
import type { ChangeRef, ProviderId, TicketRef, TrackerId } from "../refs.js";
import { type LinearSetup, NO_SETUP } from "../linear/config.js";
import { retryingOnce } from "../once.js";
import { type RepoAccess, repoAccess } from "./access.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

/** `linear` gives the mapping and key a Linear ticket's changes are found with, read when one is asked for; `plainFetch` reads what a host serves from another address, without the owner's token (the global fetch when unset). */
export function createCodeHosts(client: GitHubClient, linear: LinearSetup = NO_SETUP, plainFetch?: typeof fetch): CodeHosts {
  // Loaded on the first Linear ticket, so an install without one reads nothing more.
  const links = retryingOnce(async () => {
    const { LinearAttachments } = await import("../linear/attachments.js");
    return new LinearAttachments(linear.mapping(), linear.key());
  });
  return {
    github: new GitHubCodeHost(
      client,
      {
        attached: async (ticket) => (await links()).attached(ticket),
        closes: async (ticket, link, pull) => (await links()).closes(ticket, link, pull),
      },
      plainFetch,
    ),
  };
}

/** The code host that holds each tracker's changes. A new tracker does not compile without its own; a Linear team's repo is always on GitHub (`mappingSchema`). */
const CODE_HOST_OF: Readonly<Record<TrackerId, ProviderId>> = { github: "github", linear: "github" };

/** The code host a ticket's or change's ref belongs to. */
export function codeHostFor(hosts: CodeHosts, ref: TicketRef | ChangeRef): CodeHost {
  return hosts[CODE_HOST_OF[ref.provider]];
}

/** The code host that holds the repo `owner/repo`: its own in `providers.repoCodeHosts`, else `providers.codeHost`. */
export function codeHostForRepo(hosts: CodeHosts, settings: RepoHostSettings, repo: string): CodeHost {
  return hosts[providerOfRepo(settings, repo)];
}

/** The repo access of the code host that holds the repo `owner/repo`, by the same settings as `codeHostForRepo`; throws when the settings name a code host Klyro does not have. */
export function repoAccessForRepo(settings: RepoHostSettings, repo: string): RepoAccess {
  const access: RepoAccess | undefined = repoAccess[providerOfRepo(settings, repo)];
  if (access === undefined) throw new Error("the settings name a code host Klyro does not have; correct providers.codeHost or providers.repoCodeHosts");
  return access;
}

type RepoHostSettings = Pick<KlyroConfig["providers"], "codeHost" | "repoCodeHosts">;

function providerOfRepo({ codeHost, repoCodeHosts }: RepoHostSettings, repo: string): ProviderId {
  return repoCodeHosts[repo.trim().toLowerCase()] ?? codeHost;
}

/** The repo access of the code host a ticket's or change's ref belongs to; unlike `codeHostFor`, it needs no sign-in. */
export function repoAccessFor(ref: TicketRef | ChangeRef): RepoAccess {
  return repoAccess[CODE_HOST_OF[ref.provider]];
}
