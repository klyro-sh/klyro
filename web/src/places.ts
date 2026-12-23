/** The places the navigation links to, in its order. `on` is where the link shows: on a wide screen, on a phone, or both. */
export const PLACES = [
  { path: "/inbox", label: "Inbox", on: "both" },
  { path: "/board", label: "Board", on: "both" },
  { path: "/sessions", label: "Sessions", on: "both" },
  { path: "/shipped", label: "Shipped", on: "wide" },
  { path: "/memory", label: "Memory", on: "wide" },
  { path: "/system?tab=health", label: "System", on: "wide" },
  { path: "/settings", label: "Settings", on: "wide" },
  { path: "/more", label: "More", on: "phone" },
] as const;
export type PlacePath = (typeof PLACES)[number]["path"];

/** The places a phone reaches through More: the bar has no room for them. */
export const MORE_PATHS: ReadonlySet<PlacePath> = new Set(PLACES.filter((p) => p.on === "wide").map((p) => p.path));

const REMOTE_PATHS: ReadonlySet<string> = new Set(["/inbox", "/sessions", "/more"]);
/** The places the Tailscale listener serves with `remote.full` off. */
export const REMOTE_PLACES = PLACES.filter((p) => REMOTE_PATHS.has(p.path));
