// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsHistoryEntry, SettingsHistoryView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { configView, SETTINGS_VIEW } from "./test-defaults";

const PATH = "/api/admin/settings-history";
const MARKUP = '<img src="x">';
const TODAY = "2026-12-23T15:05:09.000Z";
let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2026-12-23T19:40:20Z") });
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
  calls = [];
  routes = {
    "GET /api/settings": { ...SETTINGS_VIEW, tracks: [{ ref: "o/r#1", switches: SETTINGS_VIEW.defaults.switches, looser: [] }] },
    "GET /api/roles": { roles: [], maxAdditions: 4000, passkey: false },
    "GET /api/admin/config": configView(),
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "Portal", set: true }, { ref: "o/r#2", name: MARKUP, set: true }] },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const line = (more: Partial<SettingsHistoryEntry>): SettingsHistoryEntry => ({ at: TODAY, by: "page", command: "klyro x", ...more });
const answers = (entries: readonly SettingsHistoryEntry[], more = false) => (routes[`GET ${PATH}`] = { entries, more } satisfies SettingsHistoryView);
async function open(path = "/settings?section=history") {
  at(path);
  render(<App />);
  await settle();
}
const rows = () => [...document.querySelectorAll<HTMLElement>(".setting-history > li")];
/** The lines of a row, above its More. */
const said = (row: HTMLElement | undefined) => [...(row?.querySelectorAll(".setting-text > p") ?? [])].map((p) => p.textContent);
const facts = (row: HTMLElement | undefined) => Object.fromEntries([...(row?.querySelectorAll(".k-fact") ?? [])].map((fact) => [...fact.children].map((part) => part.textContent)));
const asked = () => calls.filter((c) => c.path === PATH).length;
const WORKERS = line({ command: "klyro config set maxWorkingSessions 8", change: { setting: "maxWorkingSessions", before: 3, after: 8 } });

describe("Settings > History", () => {
  it("shows each change under its day, in the browser's time zone", async () => {
    // 03:00 UTC is still the day before in New York.
    answers([WORKERS, line({ at: "2026-12-23T03:00:00.000Z" }), line({ at: "2026-12-10T15:00:00.000Z" })]);
    await open();
    const days = [...document.querySelectorAll(".setting-history")].map((list) => [list.previousElementSibling?.textContent, list.children.length]);
    const earlier = new Date("2026-12-10T15:00:00.000Z").toLocaleDateString(undefined, { day: "numeric", month: "long" });
    expect(days).toEqual([["Today", 1], ["Yesterday", 1], [earlier, 1]]);
  });

  it("says the setting, what it was and is, when and from where, and marks what loosens a safety check", async () => {
    answers([
      WORKERS,
      line({ by: "remote", change: { setting: "track.autoMerge", track: "o/r#1", before: false, after: true } }),
      line({ by: "cli", command: "klyro track set o/r#1 readyFloor 5" }),
      line({ command: "klyro role prompt worker --file <file>", note: "+3/-0 characters" }),
      line({ command: "klyro some-new command" }),
      line({ command: "The page: revoking device 1" }),
    ]);
    await open();
    const time = new Date(TODAY).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(rows().map(said)).toEqual([
      ["Most workers at once", "3 to 8", `${time} · The page on Klyro's Mac`],
      ["Portal: Auto merge", "Off to On", "Loosens a safety check", `${time} · The page over Tailscale`],
      ["Portal: Ready floor", "Set to 5", "The log has no value from before this change.", `${time} · A terminal`],
      ["Worker: Prompt additions", "Changed", "+3/-0 characters", `${time} · The page on Klyro's Mac`],
      ["klyro some-new command", `${time} · The page on Klyro's Mac`],
      ["The page: revoking device 1", `${time} · The page on Klyro's Mac`],
    ]);
    expect(rows()[1]?.querySelector(".setting-looser")?.textContent).toBe("Loosens a safety check");
    expect(rows().map((row) => row.querySelector(".setting-text code")?.textContent)).toEqual([undefined, undefined, undefined, undefined, "klyro some-new command", undefined]);
  });

  it("leads from a name to its setting's row with no page load", async () => {
    answers([line({ change: { setting: "track.autoMerge", track: "o/r#1", before: false, after: true } })]);
    await open();
    const link = within(rows()[0]!).getByRole("link", { name: "Portal: Auto merge" });
    expect(fireEvent.click(link)).toBe(false);
    await settle();
    expect(location.pathname + location.search).toBe("/settings?setting=track.autoMerge&in=o%2Fr%231");
    expect(document.activeElement?.closest("[data-setting]")?.getAttribute("data-setting")).toBe("track.autoMerge");
  });

  it("keeps the command, both sides and the exact time under More, closed, on an element the keyboard opens", async () => {
    answers([{ ...WORKERS, note: "a note" }]);
    await open();
    const more = rows()[0]?.querySelector("details");
    expect(more?.open).toBe(false);
    // The browser opens a details by Enter or Space on its own summary; the page adds nothing to it.
    const summary = more?.querySelector<HTMLElement>(":scope > summary");
    expect(summary?.textContent).toBe("More about Most workers at once");
    act(() => summary?.focus());
    expect(document.activeElement).toBe(summary);
    fireEvent.click(summary!);
    expect(more?.open).toBe(true);
    const exact = new Date(TODAY).toLocaleString([], { dateStyle: "long", timeStyle: "medium" });
    expect(exact).toContain(":09");
    expect(facts(rows()[0])).toEqual({ Command: "klyro config set maxWorkingSessions 8", Before: "3", After: "8", Unit: "sessions", Note: "a note", Time: exact });
  });

  it("shows markup in a value, a track's name, a note and a command as text", async () => {
    answers([
      line({ command: MARKUP, note: MARKUP, change: { setting: "timeZone", before: "UTC", after: MARKUP } }),
      line({ command: `klyro ${MARKUP}`, change: { setting: "track.name", track: "o/r#2", before: MARKUP } }),
      line({ command: `klyro ${MARKUP}` }),
      line({ command: "klyro x", change: { setting: MARKUP, before: { a: 1 }, after: [MARKUP] } }),
    ]);
    await open();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(rows().map((row) => said(row).slice(0, 2))).toEqual([["Time zone", `UTC to ${MARKUP}`], [`${MARKUP}: Name`, `Removed, was ${MARKUP}`], [`klyro ${MARKUP}`, expect.any(String)], [MARKUP, "Changed"]]);
    expect(facts(rows()[0])).toMatchObject({ Command: MARKUP, Note: MARKUP, After: JSON.stringify(MARKUP) });
    expect(rows().flatMap((row) => [...row.querySelectorAll("a")]).map((a) => a.getAttribute("href"))).toEqual(["/settings?setting=timeZone"]);
  });

  it("asks for the history each time the section opens, not before, and every minute while it is open", async () => {
    answers([WORKERS]);
    await open("/settings");
    expect(asked()).toBe(0);
    const tab = async (name: string) => {
      fireEvent.click(screen.getByRole("tab", { name }));
      await settle();
    };
    await tab("History");
    expect(asked()).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(asked()).toBe(2);
    await tab("General");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(asked()).toBe(2);
    await tab("History");
    expect(asked()).toBe(3);
  });

  it("says when there is nothing, when older changes are only in the log, and when it could not load, and links to Activity", async () => {
    routes[`GET ${PATH}`] = fail(500, "the log is a folder");
    await open();
    const section = document.querySelector<HTMLElement>('section[aria-labelledby="changes"]')!;
    expect(within(section).getByRole("link", { name: "Activity" }).getAttribute("href")).toBe("/system?tab=activity");
    expect(section.textContent).toContain("the log is a folder");
    answers([]);
    fireEvent.click(within(section).getByRole("button"));
    await settle();
    expect(section.textContent).toContain("No changes yet.");
    answers([WORKERS], true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(section.textContent).toContain("Older ones are in settings.log");
  });
});
