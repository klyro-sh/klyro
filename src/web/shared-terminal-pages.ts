/**
 * The pages that show a terminal. The server gives them the policy with inline styles (`pagePolicy` in src/web/server.ts),
 * and the web app loads each as a page and leaves it the same way (`go` in web/src/App.tsx). Both read this one list, so it imports nothing.
 */
export const TERMINAL_PAGES: ReadonlySet<string> = new Set(["/sessions", "/runtime-sign-in", "/code-host-sign-in"]);
