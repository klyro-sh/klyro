// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthCheck, HealthView } from "../../src/web/shared-admin";
import type { AwayView } from "../../src/web/shared-actions";
import { App, viewFor } from "./App";
import { at, type Call, fail, stubFetch } from "./test-fetch";
import { stubOs } from "./test-media";
import { flush, removePasskey, stubPasskey, stubStorage } from "./test-passkey";
import { setTheme } from "./theme";

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
/** The open event stream, once the page has asked for it. */
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let kept: Map<string, string>;

const HOURS = { start: "23:00", end: "07:00" };
const health = (...statuses: HealthCheck["status"][]): HealthView => ({
  at: "2026-12-23T10:00:00Z",
  passkey: false,
  checks: statuses.map((status, i) => ({ name: `check ${i}`, status, detail: "d" })),
  fixes: [],
  signals: [],
});

beforeEach(() => {
  calls = [];
  stream = undefined;
  routes = {
    "GET /api/decisions": { decisions: [], passkey: true },
    "GET /api/shipped": { days: [], timeZone: "UTC", total: 7 },
    "GET /api/health": health("ok"),
    "GET /api/away": { away: false, hours: null, timeZone: "UTC" } satisfies AwayView,
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  stubFetch(
    () => routes,
    () => calls,
  );
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    path === "/api/events"
      ? Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      : answer(path, init),
  );
  kept = stubStorage();
  stubOs(false);
});

afterEach(() => {
  cleanup();
  removePasskey();
  delete document.documentElement.dataset.theme;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const loads = (path: string) => calls.filter((c) => c.path === path).length;
const main = () => within(screen.getByRole("main"));
const rows = () => main().queryAllByRole("link").map((a) => [a.querySelector(".k-link-row-label")?.textContent, a.getAttribute("href"), a.querySelector(".k-link-row-value")?.textContent]);
const value = (label: string) => rows().find((r) => r[0] === label)?.[2];

async function show(remote = false): Promise<void> {
  at("/more");
  render(<App remote={remote} />);
  await flush();
  expect(main().getByRole("heading", { level: 1 }).textContent).toBe("More");
}

async function tick(ms: number): Promise<void> {
  await act(async () => vi.advanceTimersByTime(ms));
  await flush();
}

describe("the rows of /more", () => {
  it("shows for every device, with its own title and only its own link marked", async () => {
    expect([viewFor("/more"), viewFor("/more", true), viewFor("/more", true, true)]).toEqual(["/more", "/more", "/more"]);
    await show();
    expect(document.title).toBe("More · Klyro");
    expect([...document.querySelectorAll("[aria-current]")].map((a) => [a.textContent, a.getAttribute("aria-current")])).toEqual([["More", "page"]]);
  });

  it("lists the five places with their addresses and what was read", async () => {
    routes["GET /api/health"] = health("fail", "warn", "fail", "ok");
    await show();
    expect(rows()).toEqual([
      ["Shipped", "/shipped", "7 in the last 7 days"],
      ["Memory", "/memory", "Facts sessions saved, and your rulings"],
      ["Environments", "/environments", "Secrets workers may use, and where"],
      ["System", "/system?tab=health", "2 to fix"],
      ["Settings", "/settings", "Workers, roles, tracks and access"],
    ]);
  });

  it("says that no check failed when only warnings stand", async () => {
    routes["GET /api/health"] = health("ok", "warn");
    await show();
    expect(value("System")).toBe("No check failed");
  });

  it("says what a page holds until its first answer", async () => {
    routes["GET /api/shipped"] = () => new Promise(() => {});
    routes["GET /api/health"] = () => new Promise(() => {});
    await show();
    expect([value("Shipped"), value("System")]).toEqual(["Merged tickets", "Health, Updates, Improve, Activity and SBOMs"]);
  });

  it("says it after a first read that fails", async () => {
    routes["GET /api/shipped"] = fail(500, "x");
    routes["GET /api/health"] = fail(500, "x");
    await show();
    expect([value("Shipped"), value("System")]).toEqual(["Merged tickets", "Health, Updates, Improve, Activity and SBOMs"]);
  });

  it("says it after a good read followed by one that fails", async () => {
    await show();
    expect([value("Shipped"), value("System")]).toEqual(["7 in the last 7 days", "No check failed"]);
    routes["GET /api/shipped"] = fail(500, "x");
    routes["GET /api/health"] = fail(500, "x");
    await act(async () => stream?.enqueue(new TextEncoder().encode('id: 1\nevent: merged\ndata: {"type":"merged","at":"2026-12-23T10:00:00Z"}\n\n')));
    await flush();
    await tick(300);
    expect([value("Shipped"), value("System")]).toEqual(["Merged tickets", "No check failed"]);
    await tick(10 * 60_000);
    expect(value("System")).toBe("Health, Updates, Improve, Activity and SBOMs");
  });

  it("reads the checks again after 10 minutes, not after 9, and Shipped on no timer while the stream is open", async () => {
    await show();
    expect(loads("/api/health")).toBe(1);
    await tick(9 * 60_000);
    expect(loads("/api/health")).toBe(1);
    await tick(60_000);
    expect([loads("/api/health"), loads("/api/shipped")]).toEqual([2, 1]);
  });

  it("opens a place with one history entry and no page load", async () => {
    await show();
    const before = history.length;
    // fireEvent answers false when the page took the click over.
    let left = true;
    await act(async () => void (left = fireEvent.click(main().getByRole("link", { name: /^Shipped/ }))));
    await flush();
    expect([left, location.pathname, history.length]).toEqual([false, "/shipped", before + 1]);
    expect(main().getByRole("heading", { level: 1 }).textContent).toBe("Nothing merged in 7 days");
  });

  it("holds only Away and Dark theme over Tailscale with remote.full off, and reads nothing for the rows", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: false };
    await show(true);
    expect(rows()).toEqual([]);
    expect(main().getByText("Away is off")).toBeTruthy();
    expect(main().getByRole("switch", { name: "Dark theme" })).toBeTruthy();
    expect([loads("/api/health"), loads("/api/shipped")]).toEqual([0, 0]);
  });

  it("has the rows but Environments over Tailscale with remote.full on", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    await show(true);
    expect(rows().map((row) => row[0])).toEqual(["Shipped", "Memory", "System", "Settings"]);
  });
});

describe("away mode on /more", () => {
  const STATES: ReadonlyArray<{ view: AwayView; line: string; hours: string; label: string; title: string; on: boolean }> = [
    { view: { away: false, hours: null, timeZone: "UTC" }, line: "Away is off", hours: "no away hours", label: "Turn on", title: "Turn away mode on?", on: true },
    { view: { away: true, why: "flag", hours: HOURS, timeZone: "UTC" }, line: "Away is on", hours: "away hours 23:00–07:00 UTC", label: "Turn off", title: "Turn away mode off?", on: false },
    { view: { away: true, why: "hours", hours: HOURS, timeZone: "UTC" }, line: "Away is on (away hours)", hours: "away hours 23:00–07:00 UTC", label: "Keep on", title: "Keep away mode on after the away hours?", on: true },
  ];

  it.each(STATES)("says $line, asks, and sends the request", async ({ view, line, hours, label, title, on }) => {
    routes["GET /api/away"] = view;
    routes["POST /api/away"] = { command: "klyro away", away: { away: on, hours: null, timeZone: "UTC" } };
    await show();
    expect(main().getByText(line)).toBeTruthy();
    expect(main().getByText(hours)).toBeTruthy();
    // The navigation's line and this one share one read.
    expect(loads("/api/away")).toBe(1);
    await act(async () => fireEvent.click(main().getByRole("button", { name: label })));
    const dialog = screen.getByRole("dialog", { name: title });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: label })));
    await flush();
    expect(calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body])).toEqual([["/api/away", { on }]]);
  });

  it("signs the change first over Tailscale with remote.full off", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: false };
    routes["POST /api/sign/challenge"] = { challenge: "abc" };
    routes["POST /api/away"] = { command: "klyro away on", away: { away: true, why: "flag", hours: null, timeZone: "UTC" } };
    stubPasskey();
    await show(true);
    await act(async () => fireEvent.click(main().getByRole("button", { name: "Turn on" })));
    expect(screen.getByText(/^Sessions are told you are away, decide what they can and leave the rest in the decision inbox/)).toBeTruthy();
    await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Turn on" })));
    await flush();
    expect(calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body])).toEqual([
      ["/api/sign/challenge", { action: { kind: "away", on: true } }],
      ["/api/away", { on: true, assertion: { id: "fake-assertion" } }],
    ]);
  });

  it("shows no line and no button until the server answers", async () => {
    routes["GET /api/away"] = () => new Promise(() => {});
    await show();
    expect(main().queryByText(/^Away is/)).toBeNull();
    expect(main().queryAllByRole("button")).toEqual([]);
  });
});

describe("the dark theme on /more", () => {
  const toggle = () => main().getByRole("switch", { name: "Dark theme" }) as HTMLInputElement;
  const applied = () => [toggle().checked, document.documentElement.dataset.theme, kept.get("klyro.theme")];

  it("sets dark, then light, in this browser only", async () => {
    await show();
    expect(main().getByText("On this device only")).toBeTruthy();
    expect(applied()).toEqual([false, undefined, undefined]);
    const before = calls.length;
    await act(async () => fireEvent.click(toggle()));
    expect(applied()).toEqual([true, "dark", "dark"]);
    await act(async () => fireEvent.click(toggle()));
    expect(applied()).toEqual([false, "light", "light"]);
    expect(calls).toHaveLength(before);
  });

  it("follows a theme set elsewhere, and the device's on System", async () => {
    const os = stubOs(true);
    await show();
    expect(toggle().checked).toBe(true);
    act(() => setTheme("light"));
    expect(toggle().checked).toBe(false);
    act(() => setTheme("system"));
    expect(toggle().checked).toBe(true);
    act(() => os.set(false));
    expect(toggle().checked).toBe(false);
  });
});
