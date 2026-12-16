import type { RefCodec, TicketRef } from "../refs.js";
import { parseRepoName } from "../github/refs.js";

export interface Mapping { workspace: string; prefix: string; team: string; repo: string }
export let mapping: Mapping | undefined;
export function configureLinear(value: Mapping) {
  if (!/^[a-z0-9-]+$/.test(value.workspace) || !/^[A-Z][A-Z0-9]*$/.test(value.prefix) ||
      !/^[\da-f-]{36}$/i.test(value.team)) throw new Error("Invalid linear.json mapping");
  mapping = { ...value, repo: parseRepoName(value.repo) };
}
export function binding() {
  if (!mapping) throw new Error("Configure linear.json before using Linear");
  return mapping;
}
function prefix() { return "https://linear.app/" + binding().workspace + "/issue/"; }

export function linearRef(text: string): TicketRef {
  const value = text.trim();
  const id = (value.startsWith(prefix()) ? value.slice(prefix().length).split(/[/?#]/)[0] : value)?.toUpperCase();
  if (!id || !/^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(id) || !id.startsWith(binding().prefix + "-") ||
      !Number.isSafeInteger(Number(id.split("-")[1]))) throw new Error("Expected an issue from the configured Linear team");
  return { kind: "ticket", provider: "linear", key: id };
}

export function isLinear(text: string): boolean {
  return !!mapping && (text.trim().startsWith(prefix()) || (text.trim().toUpperCase().startsWith(mapping.prefix + "-") && !text.includes("/")));
}

function noChange(): never { throw new Error("Linear does not host pull requests"); }

export const linearRefs: RefCodec = {
  parseTicket: text => linearRef(text).key,
  parseChange: noChange,
  identity: key => key.toLowerCase(),
  repo: () => binding().repo,
  repoKey: () => binding().repo,
  shortId: key => key,
  compare: (a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]),
  pathSegments: key => [...binding().repo.split("/"), key],
  fromPathSegments(parts) {
    if (!mapping || parts.length !== 3 || parts.slice(0, 2).join("/") !== mapping.repo) return undefined;
    try { return linearRef(parts[2] ?? "").key; } catch { return undefined; }
  },
  ticketUrl: key => prefix() + key,
  changeUrl: noChange,
  changesUrl: (_, branch) => "https://github.com/" + binding().repo + "/pulls?q=" + encodeURIComponent("head:" + branch),
};
