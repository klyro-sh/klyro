import { describe, expect, it } from "vitest";
import { APP_ROUTES, LOCAL_ONLY_PAGES } from "../src/web/server.js";
import { isLocalOnly, PLACES, RUNTIME_SIGN_IN_PATH } from "../web/src/places.js";

describe("the pages only the localhost page has", () => {
  // The server's set keeps the address off the Tailscale listener, and the app's flag keeps the link and the view off its page.
  it("are the same for the server and the app", () => {
    const marked = PLACES.map((place) => place.path).filter(isLocalOnly);
    expect(marked.length).toBeGreaterThan(0);
    // The sign-in to a runtime is no place of the navigation.
    expect(PLACES.map((place): string => place.path)).not.toContain(RUNTIME_SIGN_IN_PATH);
    expect([...marked, "/runtime-sign-in"].sort()).toEqual([...LOCAL_ONLY_PAGES].sort());
    expect(isLocalOnly("/runtime-sign-in")).toBe(true);
    for (const path of LOCAL_ONLY_PAGES) expect(APP_ROUTES.has(path), path).toBe(true);
  });
});
