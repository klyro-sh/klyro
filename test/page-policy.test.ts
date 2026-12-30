import { describe, expect, it } from "vitest";
import { FULL_ROUTES } from "../src/web/remote.js";
import { APP_ROUTES, LOCAL_PAGE_CSP, pagePolicy, SECURITY_HEADERS } from "../src/web/server.js";
import { hasTerminalPolicy } from "../web/src/places.js";

// Whole policies on purpose: a directive that is added, dropped or widened has to be changed here
// too. It binds no port, so it also runs where test/terminal.test.ts cannot.
describe("the page policies", () => {
  it("allow every page only what Klyro serves itself", () => {
    expect(SECURITY_HEADERS["Content-Security-Policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it("allow the local page inline styles besides, and nothing else", () => {
    expect(LOCAL_PAGE_CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it("give the looser one to the three pages with a terminal, and to no other page", () => {
    expect([...APP_ROUTES].filter((path) => pagePolicy(path) !== undefined)).toEqual(["/sessions", "/runtime-sign-in", "/code-host-sign-in"]);
    for (const path of ["/sessions", "/runtime-sign-in", "/code-host-sign-in"]) expect(pagePolicy(path), path).toBe(LOCAL_PAGE_CSP);
    for (const path of ["/runtime-sign-in/", "/runtime-sign-in?runtime=x", "/code-host-sign-in/", "/sessions/x", "/constructor", ""]) expect(pagePolicy(path), path).toBeUndefined();
  });

  it("are the ones the app loads a page for", () => {
    for (const path of APP_ROUTES) expect(hasTerminalPolicy(path), path).toBe(pagePolicy(path) !== undefined);
  });
});

describe("the pages over Tailscale with remote.full on", () => {
  it("are every page but the Environments page and the two sign-in pages", () => {
    expect([...APP_ROUTES].filter((path) => !FULL_ROUTES.has(path)).sort()).toEqual(["/code-host-sign-in", "/environments", "/runtime-sign-in"]);
    expect([...FULL_ROUTES].filter((path) => !APP_ROUTES.has(path))).toEqual([]);
  });
});
