import { describe, expect, it } from "vitest";
import { LOCAL_PAGE_CSP, SECURITY_HEADERS } from "../src/web/server.js";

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
});
