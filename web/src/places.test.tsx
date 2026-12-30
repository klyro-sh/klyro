// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthView } from "../../src/web/shared-admin";
import { App } from "./App";
import { at, stubFetch } from "./test-fetch";
import { SETTINGS_VIEW } from "./views/settings/test-defaults";

configure({ asyncUtilTimeout: 3_000 });

let routes: Record<string, unknown> = {};
const scrolled = vi.fn();

beforeEach(() => {
  scrolled.mockClear();
  routes = {
    "GET /api/decisions": { decisions: [], passkey: true },
    "GET /api/sessions": { sessions: [] },
    "GET /api/health": { at: new Date().toISOString(), passkey: false, checks: [], fixes: [], signals: [] } satisfies HealthView,
    "GET /api/settings": SETTINGS_VIEW,
  };
  stubFetch(
    () => routes,
    () => [],
  );
  vi.stubGlobal("scrollTo", scrolled);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const address = () => location.pathname + location.search + location.hash;
const headings = () => [...document.querySelectorAll("main h1")].map((h) => h.textContent);
/** The open tab's own heading, under the page's. */
const tabHeading = () => document.querySelector("main [role=tabpanel] h2")?.textContent;
const link = (name: string) => within(screen.getByRole("navigation", { name: "Views" })).getByRole("link", { name });
const tab = (name: string) => within(screen.getByRole("tablist", { name: "System" })).getByRole("tab", { name });
const selected = () => screen.getAllByRole("tab", { selected: true }).map((t) => t.textContent);

async function show(path: string, remote = false): Promise<void> {
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => expect(headings()).toHaveLength(1));
}

/** Clicks and says whether the page took the click over; the test stops the browser's own navigation either way. */
async function click(target: HTMLElement, init: MouseEventInit = {}): Promise<boolean> {
  let taken = false;
  const stop = (e: Event) => {
    taken = e.defaultPrevented;
    e.preventDefault();
  };
  document.addEventListener("click", stop);
  await act(async () => fireEvent.click(target, init));
  document.removeEventListener("click", stop);
  return taken;
}

describe("the System page", () => {
  it("shows the tab the address names, and that view alone", async () => {
    await show("/system?tab=updates");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Health", "Updates", "Improve", "Activity", "SBOMs"]);
    expect([selected(), headings(), tabHeading()]).toEqual([["Updates"], ["System"], "Updates"]);
  });

  it.each(["/system", "/system?tab=x"])("shows Health at %s", async (path) => {
    await show(path);
    await waitFor(() => expect(tabHeading()).toBe("No checks ran"));
    expect([selected(), headings()]).toEqual([["Health"], ["System"]]);
  });

  it("puts another tab in the address with one history entry, and follows popstate back", async () => {
    await show("/system?tab=updates&finding=N-1");
    const before = history.length;
    await act(async () => fireEvent.click(tab("Improve")));
    expect([address(), history.length, headings(), tabHeading()]).toEqual(["/system?tab=improve", before + 1, ["System"], "Improve"]);
    expect(document.title).toBe("Improve · Klyro");
    act(() => {
      at("/system?tab=updates");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect([selected(), headings(), tabHeading()]).toEqual([["Updates"], ["System"], "Updates"]);
  });

  it("opens Activity under its own title with one history entry", async () => {
    await show("/system?tab=health");
    const before = history.length;
    await act(async () => fireEvent.click(tab("Activity")));
    expect([address(), history.length, selected(), tabHeading()]).toEqual(["/system?tab=activity", before + 1, ["Activity"], "Activity"]);
    expect(document.title).toBe("Activity · Klyro");
  });

  it("opens SBOMs under its own title with one history entry, and follows popstate back", async () => {
    await show("/system?tab=activity");
    const before = history.length;
    await act(async () => fireEvent.click(tab("SBOMs")));
    expect([address(), history.length, selected(), tabHeading()]).toEqual(["/system?tab=sboms", before + 1, ["SBOMs"], "SBOMs"]);
    expect(document.title).toBe("SBOMs · Klyro");
    act(() => {
      at("/system?tab=activity");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect([selected(), tabHeading()]).toEqual([["Activity"], "Activity"]);
  });

  it("does nothing for the tab that is open", async () => {
    await show("/system");
    const before = history.length;
    await act(async () => fireEvent.click(tab("Health")));
    expect([address(), history.length]).toEqual(["/system", before]);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("selects and focuses Updates on the right arrow key from Health", async () => {
    await show("/system?tab=health");
    tab("Health").focus();
    await act(async () => fireEvent.keyDown(tab("Health"), { key: "ArrowRight" }));
    expect([address(), selected()]).toEqual(["/system?tab=updates", ["Updates"]]);
    expect(document.activeElement).toBe(tab("Updates"));
  });
});

describe("a click on the place that is open", () => {
  it("goes back to the link's own address with one entry, which the view follows, then only scrolls to the top", async () => {
    await show("/settings?section=roles");
    const section = async () => within(await screen.findByRole("tablist", { name: "Settings" })).getByRole("tab", { selected: true }).textContent;
    expect(await section()).toBe("Roles");
    const before = history.length;
    expect(await click(link("Settings"))).toBe(true);
    expect([address(), history.length, await section()]).toEqual(["/settings", before + 1, "General"]);
    expect(scrolled).not.toHaveBeenCalled();
    expect(await click(link("Settings"))).toBe(true);
    expect([address(), history.length]).toEqual(["/settings", before + 1]);
    expect(scrolled.mock.calls).toEqual([[0, 0]]);
  });

  it("does the same for the logo on Inbox", async () => {
    await show("/inbox?id=x");
    const before = history.length;
    await click(screen.getByRole("link", { name: "Klyro" }));
    expect([address(), history.length]).toEqual(["/inbox", before + 1]);
  });

  it.each(["/system", "/system?tab=x", "/system?tab=health"])("adds no entry for System at %s", async (path) => {
    await show(path);
    const before = history.length;
    await click(link("System"));
    expect([address(), history.length]).toEqual([path, before]);
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("drops what else the System page's address holds", async () => {
    await show("/system?tab=health&finding=N-1");
    const before = history.length;
    await click(link("System"));
    expect([address(), history.length]).toEqual(["/system?tab=health", before + 1]);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }])("leaves a click with %o to the browser", async (init) => {
    await show("/settings?section=roles");
    const before = history.length;
    expect(await click(link("Settings"), init)).toBe(false);
    expect([address(), history.length]).toEqual(["/settings?section=roles", before]);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("leaves Sessions to the browser on localhost and with remote.full on, and not with it off", async () => {
    await show("/sessions?session=x");
    expect(await click(link("Sessions"))).toBe(false);
    cleanup();
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    await show("/sessions?session=x", true);
    expect(await click(link("Sessions"))).toBe(false);
    expect(address()).toBe("/sessions?session=x");
    cleanup();
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: false };
    await show("/sessions?session=x", true);
    expect(await click(link("Sessions"))).toBe(true);
    expect(address()).toBe("/sessions");
  });
});
