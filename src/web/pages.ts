/**
 * The page addresses the portal used before its redesign, and where each one leads now. The localhost
 * server, the Tailscale listener and the web app all read this one table, so it imports nothing.
 */
const MOVED: ReadonlyMap<string, { readonly path: "/inbox" | "/board" } | { readonly tab: "health" | "updates" | "improve" }> = new Map([
  ["/", { path: "/inbox" }],
  ["/decisions", { path: "/inbox" }],
  ["/now", { path: "/board" }],
  ["/health", { tab: "health" }],
  ["/updates", { tab: "updates" }],
  ["/improve", { tab: "improve" }],
] as const);

/**
 * The new address of an old one, or undefined when `pathname` is not exactly an old address. `search` is the parsed
 * query, "" or with its "?". The query is kept; for /system, `tab` comes first and one the old address carried is dropped.
 */
export function movedPage(pathname: string, search: string): string | undefined {
  const to = MOVED.get(pathname);
  if (to === undefined) return undefined;
  if ("path" in to) return `${to.path}${search}`;
  const query = new URLSearchParams({ tab: to.tab });
  for (const [name, value] of new URLSearchParams(search)) if (name !== "tab") query.append(name, value);
  return `/system?${query.toString()}`;
}
