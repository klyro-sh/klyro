/** The places the navigation links to, in its order. `on` is where the link shows: on a wide screen, on a phone, or both. `foot` marks those at the foot of the sidebar, and `localOnly` those that only the localhost page has: over Tailscale nothing links to one, with `remote.full` on too. */
export const PLACES = [
  { path: "/inbox", label: "Inbox", on: "both" },
  { path: "/board", label: "Board", on: "both" },
  { path: "/sessions", label: "Sessions", on: "both" },
  { path: "/shipped", label: "Shipped", on: "wide" },
  { path: "/memory", label: "Memory", on: "wide" },
  { path: "/environments", label: "Environments", on: "wide", localOnly: true },
  { path: "/system?tab=health", label: "System", on: "wide", foot: true },
  { path: "/settings", label: "Settings", on: "wide", foot: true },
  { path: "/more", label: "More", on: "phone" },
] as const;
export type PlacePath = (typeof PLACES)[number]["path"];

/** The places a phone reaches through More: the bar has no room for them. */
export const MORE_PATHS: ReadonlySet<PlacePath> = new Set(PLACES.filter((p) => p.on === "wide").map((p) => p.path));

/** Where the owner signs in to an AI runtime, named by its query's `runtime`. No place of the navigation: a runtime's card in Settings links to it. */
export const RUNTIME_SIGN_IN_PATH = "/runtime-sign-in";

/** The address that signs in one runtime: the owner's own sign-in, or the one of Klyro's `sessions` on it. */
export const runtimeSignInHref = (id: string, sessions: boolean): string => `${RUNTIME_SIGN_IN_PATH}?runtime=${encodeURIComponent(id)}${sessions ? "&sessions=1" : ""}`;

/** Whether the server serves the page at `path` with the policy a terminal needs, which a page gets only when it is loaded. test/page-policy.test.ts holds it to `pagePolicy` in src/web/server.ts. */
export const hasTerminalPolicy = (path: string): boolean => path === "/sessions" || path === RUNTIME_SIGN_IN_PATH;

/** Whether only the localhost page has the page at `path`. */
export const isLocalOnly = (path: string): boolean => path === RUNTIME_SIGN_IN_PATH || PLACES.some((p) => p.path === path && "localOnly" in p);

/** The places the Tailscale page has with `remote.full` on. */
export const FULL_PLACES = PLACES.filter((p) => !isLocalOnly(p.path));

const REMOTE_PATHS: ReadonlySet<string> = new Set(["/inbox", "/sessions", "/more"]);
/** The places the Tailscale listener serves with `remote.full` off. */
export const REMOTE_PLACES = PLACES.filter((p) => REMOTE_PATHS.has(p.path));

/** Every address with a view of its own, and what the tab's title calls it: the places, the System page's tabs, the design tokens reference, the approval of a draft, and the sign-in to a runtime. */
export const TITLES = {
  "/inbox": "Inbox",
  "/board": "Board",
  "/sessions": "Sessions",
  "/shipped": "Shipped",
  "/memory": "Memory",
  "/environments": "Environments",
  "/system?tab=health": "Health",
  "/system?tab=updates": "Updates",
  "/system?tab=improve": "Improve",
  "/system?tab=activity": "Activity",
  "/settings": "Settings",
  "/more": "More",
  "/design": "Design",
  "/studio": "Studio",
  "/runtime-sign-in": "Sign in to a runtime",
} as const;
export type ViewPath = keyof typeof TITLES;

/** Where the owner approves or denies an OAuth client. No view: it has no navigation and no count, and its title holds nothing of the client's. */
export const AUTHORIZE_PATH = "/oauth/authorize";
export const AUTHORIZE_TITLE = "Access request · Klyro";

/** The browser tab's title at `path`, with the count of what waits before it; none and zero show no count. */
export function tabTitle(path: ViewPath, waiting = 0): string {
  return `${waiting > 0 ? `(${waiting}) ` : ""}${TITLES[path]} · Klyro`;
}
