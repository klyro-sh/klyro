import { LOCAL_ONLY_PAGES } from "../../src/web/shared-local-pages.js";
import { TERMINAL_PAGES } from "../../src/web/shared-terminal-pages.js";

/** The places the navigation links to, in its order. `on` is where the link shows: on a wide screen, on a phone, or both. `foot` marks those at the foot of the sidebar. Over Tailscale nothing links to one that `isLocalOnly`, with `remote.full` on too. */
export const PLACES = [
  { path: "/inbox", label: "Inbox", on: "both" },
  { path: "/board", label: "Board", on: "both" },
  { path: "/sessions", label: "Sessions", on: "both" },
  { path: "/shipped", label: "Shipped", on: "wide" },
  { path: "/memory", label: "Memory", on: "wide" },
  { path: "/environments", label: "Environments", on: "wide" },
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

/** Where the owner signs in to GitHub. No place of the navigation: the row of the sign-in in Settings links to it. */
export const CODE_HOST_SIGN_IN_PATH = "/code-host-sign-in";

/** Whether the server serves the page at `path` with the policy a terminal needs, which a page gets only when it is loaded. */
export const hasTerminalPolicy = (path: string): boolean => TERMINAL_PAGES.has(path);

/** Whether only the localhost page has the page at `path`. */
export const isLocalOnly = (path: string): boolean => LOCAL_ONLY_PAGES.has(path);

/** The places the Tailscale page has with `remote.full` on. */
export const FULL_PLACES = PLACES.filter((p) => !isLocalOnly(p.path));

const REMOTE_PATHS: ReadonlySet<string> = new Set(["/inbox", "/sessions", "/more"]);
/** The places the Tailscale listener serves with `remote.full` off. */
export const REMOTE_PLACES = PLACES.filter((p) => REMOTE_PATHS.has(p.path));

/** Every address with a view of its own, and what the tab's title calls it: the places, the System page's tabs, the design tokens reference, the approval of a draft, and the sign-ins to a runtime and to GitHub. */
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
  "/system?tab=sboms": "SBOMs",
  "/settings": "Settings",
  "/more": "More",
  "/design": "Design",
  "/studio": "Studio",
  "/runtime-sign-in": "Sign in to a runtime",
  "/code-host-sign-in": "Sign in to GitHub",
} as const;
export type ViewPath = keyof typeof TITLES;

/** Where the owner approves or denies an OAuth client. No view: it has no navigation and no count, and its title holds nothing of the client's. */
export const AUTHORIZE_PATH = "/oauth/authorize";
export const AUTHORIZE_TITLE = "Access request · Klyro";

/** The browser tab's title at `path`, with the count of what waits before it; none and zero show no count. */
export function tabTitle(path: ViewPath, waiting = 0): string {
  return `${waiting > 0 ? `(${waiting}) ` : ""}${TITLES[path]} · Klyro`;
}
