/**
 * The pages that only the localhost page has, with `remote.full` on too: over Tailscale their API routes are not served.
 * The Tailscale listener serves none of them (`FULL_ROUTES` in src/web/remote.ts), and the web app links to none and shows none there
 * (`isLocalOnly` in web/src/places.ts). Both read this one list, so it imports nothing.
 */
export const LOCAL_ONLY_PAGES: ReadonlySet<string> = new Set(["/environments", "/runtime-sign-in", "/code-host-sign-in"]);
