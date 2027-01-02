import { githubRefs, parseRepoName, TicketRefError } from "../github/refs.js";
import type { RefCodec, TicketRef } from "../refs.js";

/** Linear's own hosts, each with every name below it. */
export const LINEAR_HOSTS: readonly string[] = ["linear.app"];

/** A workspace's URL name. Not only digits: a folder of digits below a repo's is a GitHub ticket's (`ticketAtPath`). */
export const WORKSPACE = /^(?!\d+$)[a-z0-9-]+$/;

/** An issue's own address, with or without its title and whatever else follows its id. */
const ISSUE_URL = /^https:\/\/linear\.app\/([a-z0-9-]+)\/issue\/([a-z][a-z0-9]*-[1-9]\d*)(?:[/?#].*)?$/i;

/** The workspace and the id of the issue whose address this is, in the case a key has them. */
export function linearAddressed(text: string): { workspace: string; id: string } | undefined {
  const [, workspace = "", id = ""] = ISSUE_URL.exec(text) ?? [];
  const name = workspace.toLowerCase();
  return WORKSPACE.test(name) ? { workspace: name, id: id.toUpperCase() } : undefined;
}

/** What a Linear ticket's key holds. */
interface LinearRefParts {
  readonly workspace: string;
  readonly repo: string;
  readonly id: string;
  readonly number: number;
}

/**
 * The parts of a key. It holds the workspace and the repo beside the issue's
 * id, so a ref is read without Linear credentials or configuration.
 */
export function linearParts(key: string): LinearRefParts {
  const match = /^linear:([^:]+):([^:]+):([A-Z][A-Z0-9]*-([1-9]\d*))$/i.exec(key);
  const [, workspace, repo, id, digits] = match ?? [];
  const number = Number(digits);
  if (workspace === undefined || repo === undefined || id === undefined || !Number.isSafeInteger(number)) throw new TicketRefError(key);
  // State files keep keys in lower case; Linear writes ids in capitals.
  const name = workspace.toLowerCase();
  if (!WORKSPACE.test(name)) throw new TicketRefError(key);
  return { workspace: name, repo: parseRepoName(repo), id: id.toUpperCase(), number };
}

/** The ref of the issue `id` of the mapped team; throws for an id with another prefix. */
export function linearRef(mapping: { workspace: string; prefix: string; repo: string }, id: string): TicketRef {
  if (!id.startsWith(mapping.prefix + "-")) throw new TicketRefError(id);
  const key = linearRefs.parseTicket(`linear:${mapping.workspace}:${mapping.repo}:${id}`);
  return { kind: "ticket", provider: "linear", key };
}

function noChange(): never {
  throw new Error("Linear does not host pull requests");
}

export const linearRefs: RefCodec = {
  parseTicket(key) {
    const { workspace, repo, id } = linearParts(key);
    return `linear:${workspace}:${repo}:${id}`;
  },
  parseChange: noChange,
  identity: (key) => key.toLowerCase(),
  repo: (key) => linearParts(key).repo,
  repoKey: (key) => linearParts(key).repo,
  shortId: (key) => linearParts(key).id,
  compare: (a, b) => linearParts(a).number - linearParts(b).number || a.localeCompare(b),
  pathSegments(key) {
    const { repo, workspace, id } = linearParts(key);
    return [...repo.split("/"), workspace, id];
  },
  fromPathSegments(segments) {
    if (segments.length !== 4 || segments.some((s) => s.includes("/") || s.includes(":"))) return undefined;
    const [owner, repo, workspace, id] = segments;
    try {
      const key = linearRefs.parseTicket(`linear:${workspace}:${owner}/${repo}:${id}`);
      // Only a folder named exactly as Klyro names it is a ticket's.
      return linearRefs.pathSegments(key).every((name, i) => name === segments[i]) ? key : undefined;
    } catch {
      return undefined;
    }
  },
  closingLine: (key) => `Fixes ${linearParts(key).id}`,
  ticketUrl(key) {
    const { workspace, id } = linearParts(key);
    return `https://linear.app/${workspace}/issue/${id}`;
  },
  changeUrl: noChange,
  runUrl: () => undefined,
  hostRunUrl: githubRefs.hostRunUrl,
};
