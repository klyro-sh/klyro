import { describe, expect, it } from "vitest";
import { FULL_ROUTES } from "../src/web/remote.js";
import { APP_ROUTES } from "../src/web/server.js";
import { LOCAL_ONLY_PAGES } from "../src/web/shared-local-pages.js";
import { FULL_PLACES, isLocalOnly, PLACES } from "../web/src/places.js";

describe("the pages only the localhost page has", () => {
  // The paths are written out, so a page leaves or joins the list only with a change here.
  it("are the environments and the sign-in to a runtime", () => {
    expect([...LOCAL_ONLY_PAGES].sort()).toEqual(["/environments", "/runtime-sign-in"]);
    for (const path of LOCAL_ONLY_PAGES) expect(APP_ROUTES.has(path), path).toBe(true);
  });

  // The server keeps the address off the Tailscale listener, and the app keeps the link and the view off its page.
  it("are the same for the server and the app", () => {
    for (const path of APP_ROUTES) expect(isLocalOnly(path), path).toBe(!FULL_ROUTES.has(path));
    const kept: readonly string[] = FULL_PLACES.map((place) => place.path);
    expect(PLACES.map((place): string => place.path).filter((path) => !kept.includes(path))).toEqual(["/environments"]);
  });
});
