// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityRow, ActivityView } from "../../../src/web/shared-admin";
import { type Call, fail, stubFetch } from "../test-fetch";
import { choose, chosen, optionsOf } from "../test-select";
import { Activity } from "./Activity";

configure({ asyncUtilTimeout: 3_000 });

const PATH = "/api/admin/activity";
const MAC = "aaaaaaaa-1111";
const PHONE = "bbbbbbbb-2222";
const EARLIER_FILTER = "This list still shows the earlier filter.";
let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2026-12-23T19:40:20Z") });
  calls = [];
  routes = {};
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
});

const row = (extra: Partial<ActivityRow> = {}): ActivityRow => ({ at: "2026-12-23T15:05:00.000Z", client: "local-browser", signed: false, action: "postAway", ok: true, ...extra });
const view = (entries: readonly ActivityRow[], extra: Partial<ActivityView> = {}): ActivityView => ({
  entries,
  more: false,
  clients: ["local-browser", "remote-browser", "cli"],
  devices: [{ id: PHONE, label: "Phone" }, { id: MAC, label: "Office Mac" }],
  ...extra,
});
/** What the server answers for a query. */
const answers = (query: string, answer: unknown) => (routes[`GET ${PATH}${query}`] = answer);

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
async function show(answer: unknown): Promise<void> {
  answers("", answer);
  render(<Activity />);
  await settle();
}
const items = () => [...document.querySelectorAll(".activity-list > li")].map((li) => li.textContent);
const select = (name: string) => screen.getByRole("combobox", { name });
const options = (name: string) => optionsOf(select(name)).map((o) => o.label);
const picked = (name: string) => optionsOf(select(name)).find((o) => o.value === chosen(select(name)))?.label;
const pick = async (name: string, value: string) => {
  choose(select(name), value);
  await settle();
};
const asked = () => calls.filter((c) => c.path.startsWith(PATH)).map((c) => c.path.slice(PATH.length));
const busy = () => document.querySelector('[aria-busy="true"]') !== null;

describe("the Activity tab's lines", () => {
  it("says for each client what was done, where, on which device and how it went", async () => {
    await show(
      view([
        row({ client: "cli", action: "track set", subject: "o/r#1 autoMerge" }),
        row({ client: "remote-browser", device: PHONE, action: "postSessionStop", subject: "klyro-worker-x", signed: true }),
        row({ device: MAC, action: "postConfig", ok: false }),
      ]),
    );
    const time = new Date("2026-12-23T15:05:00.000Z").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(items()).toEqual([
      `klyro track set o/r#1 autoMerge${time} · A terminal`,
      `Stopped a session klyro-worker-x${time} · The page over Tailscale · Phone Signed`,
      `Changed a config key${time} · The page on Klyro's Mac · Office Mac Failed or incomplete`,
    ]);
    expect([...document.querySelectorAll("li code")].map((c) => c.textContent)).toEqual(["klyro track set", "o/r#1 autoMerge", "klyro-worker-x"]);
    expect([...document.querySelectorAll("section a, section button:not(.k-select)")].map((el) => el.getAttribute("href"))).toEqual(["/settings?section=history"]);
  });

  it("shows an action it does not know by its name", async () => {
    await show(view([row({ action: "constructor" }), row({ action: "someNewRoute" })]));
    expect(items().map((text) => text?.match(/^[A-Za-z]+/)?.[0])).toEqual(["constructor", "someNewRoute"]);
  });

  it("shows markup in a subject, an action and a label as text", async () => {
    const markup = "<img src=x onerror=alert(1)>";
    await show(view([row({ device: MAC, subject: markup, action: markup })], { devices: [{ id: MAC, label: markup }] }));
    expect(items()[0]?.split(markup)).toHaveLength(4);
    expect(document.querySelector("img")).toBeNull();
  });

  it("puts each side of the browser's midnight under its own day", async () => {
    // Midnight in New York is 05:00 UTC.
    await show(view([row({ at: "2026-12-23T05:01:00.000Z", subject: "after" }), row({ at: "2026-12-23T04:59:00.000Z", subject: "before" }), row({ at: "2026-12-20T12:00:00.000Z" })]));
    const days = screen.getAllByRole("heading", { level: 3 });
    expect(days.slice(0, 2).map((h) => [h.textContent, h.closest("section")?.querySelector("li code")?.textContent])).toEqual([["Today", "after"], ["Yesterday", "before"]]);
    expect(days).toHaveLength(3);
  });

  it("says that older lines are left out only when they are", async () => {
    const text = "Only the newest 200 are shown. A filter shows older ones.";
    await show(view([row()], { more: true }));
    expect(screen.getByText(text)).toBeTruthy();
    cleanup();
    await show(view([row()]));
    expect(screen.queryByText(text)).toBeNull();
  });
});

describe("the Activity tab's filter", () => {
  it("asks for the client and the device picked, and shows that answer", async () => {
    answers("?client=remote-browser", view([row({ subject: "one" })]));
    answers(`?client=remote-browser&device=${PHONE}`, view([row({ subject: "two" })]));
    await show(view([row({ subject: "all" })]));
    expect(options("Made from")).toEqual(["Anywhere", "The page on Klyro's Mac", "The page over Tailscale", "A terminal"]);
    expect(options("Device")).toEqual(["Any device", "Phone", "Office Mac", "No device recorded"]);
    await pick("Made from", "remote-browser");
    await pick("Device", PHONE);
    expect(asked()).toEqual(["", "?client=remote-browser", `?client=remote-browser&device=${PHONE}`]);
    expect(document.querySelector("li code")?.textContent).toBe("two");
    expect([busy(), screen.getByRole("status").textContent]).toEqual([false, "One change"]);
  });

  it("asks for device=none, and again after a minute with the same filter", async () => {
    answers("?device=none", view([row()]));
    await show(view([row()]));
    await pick("Device", "none");
    expect(picked("Device")).toBe("No device recorded");
    await act(async () => void vi.advanceTimersByTime(60_000));
    await settle();
    expect(asked()).toEqual(["", "?device=none", "?device=none"]);
  });

  it("drops a late answer to an earlier filter, and marks the old list until the new answer", async () => {
    let first: (answer: ActivityView) => void = () => {};
    let second: (answer: ActivityView) => void = () => {};
    answers("?client=local-browser", () => new Promise((resolve) => (first = resolve)));
    answers("?client=cli", () => new Promise((resolve) => (second = resolve)));
    await show(view([row({ subject: "all" })]));
    await pick("Made from", "local-browser");
    await pick("Made from", "cli");
    expect([busy(), screen.getByRole("status").textContent]).toEqual([true, EARLIER_FILTER]);
    first(view([row({ subject: "late" })]));
    await settle();
    expect([document.querySelector("li code")?.textContent, busy()]).toEqual(["all", true]);
    second(view([row({ subject: "new" })]));
    await settle();
    expect([document.querySelector("li code")?.textContent, busy()]).toEqual(["new", false]);
  });

  it("keeps the old list, marked as the earlier filter's, after a failed read, and tries again", async () => {
    answers("?client=cli", fail(500, "boom"));
    await show(view([row({ subject: "all" })]));
    await pick("Made from", "cli");
    expect(screen.getByRole("alert").textContent).toContain("boom");
    expect([items().length, busy(), screen.getByRole("status").textContent]).toEqual([1, true, EARLIER_FILTER]);
    answers("?client=cli", view([]));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect([items().length, busy()]).toEqual([0, false]);
  });

  it("keeps a picked client and device that a later answer does not list", async () => {
    const without = view([], { clients: ["local-browser"], devices: [{ id: MAC, label: "Office Mac" }] });
    answers("?client=cli", view([]));
    answers(`?client=cli&device=${PHONE}`, without);
    await show(view([row()]));
    await pick("Made from", "cli");
    await pick("Device", PHONE);
    expect([picked("Made from"), picked("Device")]).toEqual(["A terminal", "Phone"]);
    expect(options("Device")).toEqual(["Any device", "Office Mac", "Phone", "No device recorded"]);
  });
});

describe("the Activity tab's device names", () => {
  it("tells two devices of one label apart, and says which is no longer registered", async () => {
    await show(view([row({ device: "cccccccc-3333" })], { devices: [{ id: MAC, label: "Mac" }, { id: PHONE, label: "Mac" }, { id: "cccccccc-3333" }] }));
    expect(options("Device").slice(1, -1)).toEqual(["Mac (aaaaaaaa)", "Mac (bbbbbbbb)", "Device cccccccc, no longer registered here"]);
    expect(items()[0]).toContain("Device cccccccc, no longer registered here");
  });

  it("says that the names could not be read, and calls no device unregistered", async () => {
    await show(view([row({ device: MAC })], { devices: [{ id: MAC }], devicesUnread: true }));
    expect(screen.getByText("The devices' names could not be read.")).toBeTruthy();
    expect(options("Device")).toEqual(["Any device", "Device aaaaaaaa", "No device recorded"]);
    expect(document.body.textContent).not.toContain("no longer registered");
  });
});

describe("the Activity tab with nothing to list", () => {
  it("says that nothing is recorded yet, or that the filter matches nothing", async () => {
    await show(view([], { clients: [], devices: [] }));
    expect(screen.getByText("Nothing is recorded yet.")).toBeTruthy();
    cleanup();
    answers("?client=cli", view([]));
    await show(view([row()]));
    await pick("Made from", "cli");
    expect(document.querySelector(".k-empty")?.textContent).toBe("Nothing matches this filter.");
  });

  it("shows the error of a first read, with Try again", async () => {
    await show(fail(500, "boom"));
    expect(screen.getByRole("alert").textContent).toContain("boom");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});
