// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsHistoryEntry, SettingsHistoryView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { fill, optionsOf } from "../../test-select";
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

  it("names the track author's prompt additions without the hyphen", async () => {
    answers([line({ command: "klyro role prompt track-author --file <file>", note: "+3/-0 characters" })]);
    await open();
    expect(said(rows()[0])[0]).toBe("Track author: Prompt additions");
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

const ago = (minutes: number) => new Date(Date.parse(TODAY) - minutes * 60_000).toISOString();
const workers = (minutes: number, before: unknown, after: unknown, more: Partial<SettingsHistoryEntry> = {}) =>
  line({ at: ago(minutes), command: `klyro config set maxWorkingSessions ${String(after)}`, change: { setting: "maxWorkingSessions", before, after }, ...more });
const merge = (track: string, more: Partial<SettingsHistoryEntry> = {}) => line({ command: `klyro track set ${track} autoMerge true`, change: { setting: "track.autoMerge", track, before: false, after: true }, ...more });
const field = (label: string) => screen.getByLabelText<HTMLButtonElement | HTMLInputElement>(label);
const pick = (label: string, value: string) => fill(field(label), value);
const options = (label: string) => optionsOf(field(label)).map((option) => option.label);
const status = () => document.querySelector('section[aria-labelledby="changes"] [role="status"]')?.textContent;
const names = () => rows().map((row) => row.querySelector(".setting-text > p")?.textContent);
const read = () => act(async () => vi.advanceTimersByTimeAsync(60_000));
const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

describe("a folded row", () => {
  const top = (row: HTMLElement | undefined) => [...(row?.querySelectorAll(":scope > .setting-text > p") ?? [])].map((p) => p.textContent);
  const fold = () => rows()[0]?.querySelector<HTMLDetailsElement>(":scope > details");

  it("says the first and the last value and both times, and holds each change with its own More", async () => {
    answers([workers(0, 5, 8), workers(7, 3, 5)]);
    await open();
    expect(rows()).toHaveLength(1);
    expect(top(rows()[0])).toEqual(["Most workers at once", "3 to 8", `${clock(ago(7))} to ${clock(TODAY)} · The page on Klyro's Mac`]);
    expect(fold()?.open).toBe(false);
    expect(fold()?.querySelector("summary")?.textContent).toBe("2 changes of Most workers at once");
    const lines = [...(fold()?.querySelectorAll<HTMLElement>(".setting-fold-lines > li") ?? [])];
    expect(lines.map((one) => said(one).slice(0, 2))).toEqual([["Most workers at once", "5 to 8"], ["Most workers at once", "3 to 5"]]);
    expect(lines.map((one) => facts(one)["Command"])).toEqual(["klyro config set maxWorkingSessions 8", "klyro config set maxWorkingSessions 5"]);
  });

  it("says one time when both read the same", async () => {
    answers([workers(0, 5, 8), workers(0.1, 3, 5)]);
    await open();
    expect(top(rows()[0]).at(-1)).toBe(`${clock(TODAY)} · The page on Klyro's Mac`);
  });

  it("says when a safety check was loose in between, and when it is now", async () => {
    const gate = (minutes: number, before: boolean) => line({ at: ago(minutes), change: { setting: "gates.autoMerge", before, after: !before } });
    answers([gate(0, true), gate(1, false)]);
    await open();
    expect(rows()[0]?.querySelector(":scope > .setting-text > .setting-looser")?.textContent).toBe("Loosened a safety check in between");
    answers([gate(0, false), gate(1, true), gate(2, false)]);
    await read();
    expect(rows()[0]?.querySelector(":scope > .setting-text > .setting-looser")?.textContent).toBe("Loosens a safety check");
  });

  it("stays open when a newer change joins it", async () => {
    answers([workers(1, 5, 8), workers(2, 3, 5)]);
    await open();
    fireEvent.click(fold()!.querySelector("summary")!);
    expect(fold()?.open).toBe(true);
    answers([workers(0, 8, 9), workers(1, 5, 8), workers(2, 3, 5)]);
    await read();
    expect(top(rows()[0])[1]).toBe("3 to 9");
    expect(fold()?.open).toBe(true);
  });
});

describe("the filters", () => {
  const LINES = [
    WORKERS,
    merge("o/r#1", { by: "remote" }),
    merge("O/R#3", { by: "cli" }),
    line({ by: "cli", command: "klyro track set o/r#1 readyFloor 5" }),
  ];
  const [WORKERS_NAME, MERGE_1, MERGE_3, FLOOR] = ["Most workers at once", "Portal: Auto merge", "O/R#3: Auto merge", "Portal: Ready floor"];

  it.each<[string, Record<string, string>, string[]]>([
    ["the area", { Area: "general" }, [WORKERS_NAME]],
    ["the track", { Track: "o/r#1" }, [MERGE_1, FLOOR]],
    ["where it was made", { "Made from": "cli" }, [MERGE_3, FLOOR]],
    ["the search", { "Search the history": "auto MERGE" }, [MERGE_1, MERGE_3]],
    ["the track and where it was made", { Track: "o/r#1", "Made from": "cli" }, [FLOOR]],
    ["the area and the search", { Area: "tracks", "Search the history": "off portal" }, [MERGE_1]],
  ])("narrow the list by %s, and say how many rows match", async (_what, picked, expected) => {
    answers(LINES);
    await open();
    expect(status()).toBe("");
    for (const [label, value] of Object.entries(picked)) pick(label, value);
    expect(names()).toEqual(expected);
    expect(status()).toBe(`${expected.length} of 4 rows`);
  });

  it("offer what the lines have, and Other only when a line is", async () => {
    answers(LINES);
    await open();
    expect(options("Area")).toEqual(["All areas", "General", "Tracks"]);
    expect(options("Track")).toEqual(["All tracks", "O/R#3", "Portal"]);
    expect(options("Made from")).toEqual(["Anywhere", "The page on Klyro's Mac", "The page over Tailscale", "A terminal"]);
    answers([...LINES, line({ command: "klyro uninstall" })]);
    await read();
    expect(options("Area")).toEqual(["All areas", "General", "Tracks", "Other"]);
    // The choices do not follow the other filters.
    pick("Area", "general");
    expect(options("Track")).toEqual(["All tracks", "O/R#3", "Portal"]);
  });

  it("show a folded row whole when only its older change matches", async () => {
    answers([workers(0, 5, 8), workers(1, 3, 5, { note: "older" }), merge("o/r#1")]);
    await open();
    pick("Search the history", "older");
    expect(names()).toEqual([WORKERS_NAME]);
    expect(rows()[0]?.querySelectorAll(".setting-fold-lines > li")).toHaveLength(2);
    expect(status()).toBe("1 of 2 rows");
  });

  it("say the same count again for another filter, and only then", async () => {
    answers(LINES);
    await open();
    const spoken = () => document.querySelector('section[aria-labelledby="changes"] [role="status"] > span');
    pick("Area", "general");
    const before = spoken();
    pick("Search the history", " ");
    expect(spoken()).toBe(before);
    pick("Area", "");
    expect(status()).toBe("");
    pick("Search the history", "readyFloor");
    expect(spoken()?.textContent).toBe("1 of 4 rows");
    const typed = spoken();
    pick("Search the history", "maxWorking");
    expect(spoken()?.textContent).toBe("1 of 4 rows");
    expect(spoken()).not.toBe(typed);
  });

  it("are cleared by the button of an empty list, which moves the focus to the first", async () => {
    answers(LINES);
    await open();
    pick("Area", "general");
    pick("Track", "o/r#1");
    pick("Made from", "cli");
    pick("Search the history", "nowhere");
    expect(rows()).toEqual([]);
    expect(status()).toBe("0 of 4 rows");
    expect(document.body.textContent).toContain("Nothing matches these filters.");
    fireEvent.click(screen.getByRole("button", { name: "Clear the filters" }));
    expect(rows()).toHaveLength(4);
    expect(["Area", "Track", "Made from", "Search the history"].map((label) => field(label).value)).toEqual(["", "", "", ""]);
    expect(document.activeElement).toBe(field("Area"));
  });

  it("stay while the owner looks at another section", async () => {
    answers(LINES);
    await open();
    pick("Track", "o/r#1");
    pick("Search the history", "floor");
    for (const name of ["General", "History"]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      await settle();
    }
    expect([field("Track").value, field("Search the history").value]).toEqual(["o/r#1", "floor"]);
    expect(names()).toEqual([FLOOR]);
  });

  it("keep a picked track that a later read does not have", async () => {
    answers(LINES);
    await open();
    pick("Track", "o/r#1");
    answers([WORKERS]);
    await read();
    expect(field("Track").value).toBe("o/r#1");
    expect(options("Track")).toEqual(["All tracks", "Portal"]);
    expect(status()).toBe("0 of 1 rows");
  });

  it("are not there without a line", async () => {
    answers([]);
    await open();
    expect(screen.queryByLabelText("Search the history")).toBeNull();
  });

  it("show markup in a track's name, a value and the search as text", async () => {
    answers([merge("o/r#2"), line({ change: { setting: "timeZone", before: "UTC", after: MARKUP } })]);
    await open();
    expect(options("Track")).toEqual(["All tracks", MARKUP]);
    pick("Search the history", MARKUP);
    expect(names()).toEqual([`${MARKUP}: Auto merge`, "Time zone"]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("the limits of the list", () => {
  it("shows the newest 200 rows that match and says so", async () => {
    // Two places by turns, so that no two fold.
    answers(Array.from({ length: 201 }, (_, i) => workers(0, i, i + 1, { by: i % 2 === 0 ? "page" : "cli" })));
    await open();
    const section = document.querySelector('section[aria-labelledby="changes"]');
    expect(rows()).toHaveLength(200);
    expect(section?.textContent).toContain("Only the newest 200 rows are shown. A filter shows older ones.");
    pick("Search the history", "maxWorkingSessions");
    expect(status()).toBe("201 of 201 rows");
    pick("Made from", "local-browser");
    expect(rows()).toHaveLength(101);
    expect(section?.textContent).not.toContain("Only the newest");
  });

  it("says that the newest 1000 are searched when the log has more, however many came", async () => {
    answers([WORKERS], true);
    await open();
    expect(document.querySelector('section[aria-labelledby="changes"]')?.textContent).toContain("Only the newest 1000 changes are searched. Older ones are in settings.log");
  });
});
