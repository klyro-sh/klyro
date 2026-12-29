import { describe, expect, it } from "vitest";
import { APP_ROUTES, LOCAL_ONLY_PAGES } from "../src/web/server.js";
import { PLACES } from "../web/src/places.js";

describe("the pages only the localhost page has", () => {
  // The server's set keeps the address off the Tailscale listener, and the app's flag keeps the link and the view off its page.
  it("are the same for the server and the app", () => {
    const marked = PLACES.filter((place) => "localOnly" in place).map((place) => place.path);
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.sort()).toEqual([...LOCAL_ONLY_PAGES].sort());
    for (const path of LOCAL_ONLY_PAGES) expect(APP_ROUTES.has(path), path).toBe(true);
  });
});
