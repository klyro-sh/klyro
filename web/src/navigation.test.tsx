// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionViewJson, NowView, SessionRow } from "../../src/web/shared";
import type { HealthCheck, HealthView, IdentityView } from "../../src/web/shared-admin";
import { App } from "./App";
import { read } from "./api";
import { at, type Call, fail, stubFetch } from "./test-fetch";
import { stubOs } from "./test-media";
import { flush, stubStorage } from "./test-passkey";
import { SETTINGS_VIEW } from "./views/settings/test-defaults";

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
/** How the event stream answers: open, refused, or not yet. */
let events: "open" | "refused" | "held";
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

const decision = (id: string, answered = false): DecisionViewJson => ({
  decision: {
    status: answered ? "answered" : "open",
    postedAt: "2026-12-10T10:00:00Z",
    digest: id,
    posted: { id, track: "o/r#1", session: "m", question: `${id}?`, why: "w", evidence: [], options: [{ id: "x", label: "X", effect: "e", example: "e" }], recommended: "x", recommendedBecause: "b", meanwhile: "m", important: false },
  },
  needsSignature: false,
  signOnPage: false,
  signature: { state: "unsigned" },
  settled: answered,
});
const session = (name: string, role: string, state: string): SessionRow => ({ name, role, ref: "o/r#2", state, startedAt: "2026-12-10T10:00:00Z", attach: "a" });
const health = (...statuses: HealthCheck["status"][]): HealthView => ({ at: "2026-12-23T10:00:00Z", passkey: false, checks: statuses.map((status, i) => ({ name: `check ${i}`, status, detail: "d" })), fixes: [], signals: [] });
const now = (waiting: number): NowView => ({ at: "2026-12-23T10:00:00Z", needsYou: Array.from({ length: waiting }, (_, i) => ({ kind: "session", text: `item ${i}` })), tracks: [], sessions: [], health: [] });

/** What GET /now/waiting answers. */
const waiting = (count: number) => ({ at: "2026-12-23T10:00:00Z", waiting: count });
const TWO_OPEN = { decisions: [decision("a"), decision("b"), decision("c", true)], passkey: true };
const THREE_RUNNING = {
  sessions: [session("w1", "worker", "running"), session("w2", "worker", "running"), session("w3", "worker", "running"), session("w4", "worker", "exited"), session("m", "manager", "running")],
};

beforeEach(() => {
  calls = [];
  stream = undefined;
  events = "open";
  routes = {
    "GET /api/decisions": { decisions: [], passkey: true },
    "GET /api/sessions": { sessions: [] },
    "GET /api/health": health("ok"),
    "GET /api/shipped": { days: [], timeZone: "UTC", total: 0 },
    "GET /api/memory": { repos: [], facts: [] },
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/now": now(0),
    "GET /api/now/waiting": waiting(0),
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  stubFetch(
    () => routes,
    () => calls,
  );
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path !== "/api/events") return answer(path, init);
    if (events === "held") return new Promise(() => {});
    if (events === "refused") return Promise.resolve(new Response("{}", { status: 404 }));
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } }));
  });
  stubStorage();
  stubOs(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function show(path: string, remote = false): Promise<void> {
  at(path);
  render(<App remote={remote} />);
  await flush();
}
async function tick(ms: number): Promise<void> {
  await act(async () => vi.advanceTimersByTime(ms));
  await flush();
}
async function send(type: string): Promise<void> {
  stream?.enqueue(new TextEncoder().encode(`id: 1\nevent: ${type}\ndata: ${JSON.stringify(type === "sessions" || type === "tracks" ? { type: "changed", what: type } : { type })}\n\n`));
  await flush();
  await tick(300);
}
const links = () => within(screen.getByRole("navigation", { name: "Views" })).getAllByRole("link");
/** Every link's text, with what a screen reader hears of a count. */
const texts = () => links().map((a) => a.textContent);
const marks = () => links().flatMap((a) => (a.hasAttribute("aria-current") ? [[a.querySelector("span")?.textContent, a.getAttribute("aria-current")]] : []));
const loads = (path: string) => calls.filter((c) => c.path === path).length;
const connection = () => within(screen.getByRole("banner")).getAllByRole("status").map((s) => s.textContent);

const LABELS = ["Inbox", "Board", "Sessions", "Shipped", "Memory", "Environments", "System", "Settings", "More"];
/** Over Tailscale with remote.full on: nothing links to the page only the localhost has. */
const FULL_LABELS = LABELS.filter((label) => label !== "Environments");

describe("the places", () => {
  it("lists the nine links in order on localhost, all but Environments with remote.full on, and three with it off", async () => {
    await show("/shipped");
    expect(texts()).toEqual(LABELS);
    cleanup();
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    await show("/shipped", true);
    expect(texts()).toEqual(FULL_LABELS);
    cleanup();
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: false };
    await show("/inbox", true);
    expect(links().map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Inbox", "/inbox"],
      ["Sessions", "/sessions"],
      ["More", "/more"],
    ]);
  });

  it("puts System and Settings at the foot of the sidebar", async () => {
    await show("/shipped");
    expect(links().filter((a) => a.classList.contains("side-foot")).map((a) => a.textContent)).toEqual(["System", "Settings"]);
  });

  it.each([
    ["/inbox", [["Inbox", "page"]]],
    ["/board", [["Board", "page"]]],
    ["/sessions", [["Sessions", "page"]]],
    ["/more", [["More", "page"]]],
    ["/design", []],
    ["/shipped", [["Shipped", "page"], ["More", "true"]]],
    ["/memory", [["Memory", "page"], ["More", "true"]]],
    ["/system", [["System", "page"], ["More", "true"]]],
    ["/system?tab=improve", [["System", "page"], ["More", "true"]]],
    ["/system?tab=activity", [["System", "page"], ["More", "true"]]],
    ["/system?tab=sboms", [["System", "page"], ["More", "true"]]],
    ["/settings", [["Settings", "page"], ["More", "true"]]],
  ])("marks the open place at %s, and More for a place a phone reaches through it", async (path, expected) => {
    await show(path);
    expect(marks()).toEqual(expected);
  });
});

describe("the counts", () => {
  const all = () => {
    routes["GET /api/now/waiting"] = waiting(2);
    routes["GET /api/sessions"] = THREE_RUNNING;
    routes["GET /api/health"] = health("fail", "warn", "fail", "ok");
  };

  it("counts what needs the owner, running workers and failed checks, with words for a screen reader", async () => {
    all();
    await show("/shipped");
    expect([texts()[0], texts()[2], texts()[6]]).toEqual(["Inbox 2 need you", "Sessions 3 workers running", "System 2 to fix"]);
    expect([...document.querySelectorAll("nav .side-count .sr-only")].map((s) => s.textContent)).toEqual([" need you", " workers running"]);
    expect(document.title).toBe("(2) Shipped · Klyro");
  });

  it.each<[string, () => void]>([
    ["zero", () => {}],
    ["a 500", () => void Object.assign(routes, { "GET /api/now/waiting": fail(500, "x"), "GET /api/sessions": fail(500, "x"), "GET /api/health": fail(500, "x") })],
    ["a sessions answer with an error", () => void Object.assign(routes, { "GET /api/sessions": { ...THREE_RUNNING, error: "tmux" } })],
    ["a success that is not Klyro's", () => void Object.assign(routes, { "GET /api/now/waiting": {}, "GET /api/sessions": {}, "GET /api/health": {} })],
    ["no answer yet", () => void Object.assign(routes, Object.fromEntries(["now/waiting", "sessions", "health"].map((r) => [`GET /api/${r}`, () => new Promise(() => {})])))],
  ])("shows the labels only for %s", async (_name, prepare) => {
    prepare();
    await show("/shipped");
    expect(texts()).toEqual(LABELS);
    expect(document.title).toBe("Shipped · Klyro");
  });

  it("drops each count, and the title's, after a good read followed by a 500", async () => {
    all();
    await show("/shipped");
    for (const r of ["now/waiting", "sessions", "health"]) routes[`GET /api/${r}`] = fail(500, "x");
    await send("decision");
    expect(texts()[0]).toBe("Inbox");
    expect(document.title).toBe("Shipped · Klyro");
    await tick(10 * 60_000);
    expect(texts()).toEqual(LABELS);
  });

  it("shows a check that starts to fail within 10 minutes, and drops a worker that ended without an event within 60 seconds, with the stream open", async () => {
    routes["GET /api/sessions"] = THREE_RUNNING;
    await show("/shipped");
    routes["GET /api/sessions"] = { sessions: THREE_RUNNING.sessions.slice(1) };
    routes["GET /api/health"] = health("fail");
    await tick(60_000);
    expect([texts()[2], texts()[6]]).toEqual(["Sessions 2 workers running", "System"]);
    await tick(9 * 60_000);
    expect(texts()[6]).toBe("System 1 to fix");
    // A ticket or a setup check that needs the owner sends no event either.
    expect([loads("/api/now/waiting"), loads("/api/health")]).toEqual([3, 2]);
  });

  it.each(["decision", "session", "sessions", "tracks", "drafts"])("reads what needs the owner again on a %s event, and not the decisions", async (what) => {
    await show("/shipped");
    routes["GET /api/now/waiting"] = waiting(3);
    await send(what);
    expect(texts()[0]).toBe("Inbox 3 need you");
    expect([loads("/api/now/waiting"), loads("/api/decisions")]).toEqual([2, 0]);
  });

  it("shares one request between the reads of one turn, and never joins one already sent", async () => {
    const [first, second] = await Promise.all([read("/api/health"), read("/api/health")]);
    expect(second).toBe(first);
    expect(loads("/api/health")).toBe(1);
    const sent = read("/api/health");
    await Promise.resolve();
    await Promise.all([sent, read("/api/health")]);
    expect(loads("/api/health")).toBe(3);
  });

  it("reads /api/now on the Inbox and the Board only", async () => {
    for (const path of ["/sessions", "/shipped", "/memory", "/system", "/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/settings", "/more", "/design"]) {
      await show(path);
      expect(loads("/api/now"), path).toBe(0);
      cleanup();
    }
    for (const [i, path] of ["/inbox", "/board"].entries()) {
      await show(path);
      expect(loads("/api/now"), path).toBe(i + 1);
      cleanup();
    }
  });

  it("never asks for the checks over Tailscale with remote.full off, on any page", async () => {
    routes["GET /api/decisions"] = { ...TWO_OPEN, remote: true, full: false };
    routes["GET /api/now/waiting"] = waiting(2);
    routes["GET /api/sessions"] = THREE_RUNNING;
    for (const path of ["/inbox", "/sessions", "/more"]) {
      await show(path, true);
      await tick(10 * 60_000);
      expect(texts(), path).toEqual(["Inbox 2 need you", "Sessions 3 workers running", "More"]);
      cleanup();
    }
    expect(loads("/api/health")).toBe(0);
  });

  it("reads nothing signed out, nor before it is known whether the page must sign in", async () => {
    const out: IdentityView = { signIn: true, passkey: true, signedIn: false, recovery: "r" };
    all();
    let answer: (view: IdentityView) => void = () => {};
    routes["GET /api/identity"] = () => new Promise((resolve) => (answer = resolve));
    await show("/shipped");
    expect(calls.map((c) => c.path)).toEqual(["/api/identity"]);
    await act(async () => answer(out));
    await tick(10 * 60_000);
    expect(screen.getByRole("heading", { name: "Sign in to Klyro" })).toBeTruthy();
    expect(calls.map((c) => c.path)).toEqual(["/api/identity"]);
    expect(document.title).toBe("Sign in · Klyro");
  });
});

describe("the tab title", () => {
  it.each([["/system", "Health"], ["/system?tab=updates", "Updates"], ["/system?tab=improve", "Improve"], ["/system?tab=activity", "Activity"], ["/system?tab=sboms", "SBOMs"], ["/design", "Design"], ["/inbox", "Inbox"], ["/more", "More"]])("at %s names %s", async (path, label) => {
    await show(path);
    expect(document.title).toBe(`${label} · Klyro`);
  });

  it("has the server's count on the Board too, whatever the Board read", async () => {
    routes["GET /api/now"] = now(4);
    routes["GET /api/now/waiting"] = waiting(2);
    await show("/board");
    expect([texts()[0], document.title]).toEqual(["Inbox 2 need you", "(2) Board · Klyro"]);
  });

  it("has the open Inbox's own number while the page knows one, and the server's again after it", async () => {
    routes["GET /api/now/waiting"] = waiting(3);
    routes["GET /api/decisions"] = TWO_OPEN;
    const click = async (name: RegExp) => {
      await act(async () => within(screen.getByRole("navigation", { name: "Views" })).getByRole("link", { name }).click());
      await flush();
    };
    const count = () => [texts()[0], document.title];
    await show("/shipped");
    expect(count()).toEqual(["Inbox 3 need you", "(3) Shipped · Klyro"]);
    await click(/^Inbox/);
    expect(count()).toEqual(["Inbox 2 need you", "(2) Inbox · Klyro"]);
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    await send("decision");
    expect(count()).toEqual(["Inbox", "Inbox · Klyro"]);
    await click(/^Shipped/);
    expect(count()).toEqual(["Inbox 3 need you", "(3) Shipped · Klyro"]);
    // A page that cannot say how many shows the server's count.
    routes["GET /api/now"] = fail(500, "x");
    await click(/^Inbox/);
    expect([screen.getByRole("heading", { level: 1 }).textContent, ...count()]).toEqual(["Inbox", "Inbox 3 need you", "(3) Inbox · Klyro"]);
  });
});

describe("the connection line", () => {
  it("is one element of the header, empty while connecting and live, and says when the stream is lost", async () => {
    events = "held";
    await show("/shipped");
    expect(connection()).toEqual([""]);
    cleanup();
    events = "open";
    await show("/shipped");
    expect(connection()).toEqual([""]);
    await act(async () => stream?.close());
    await flush();
    expect(connection()).toEqual(["Reconnecting…"]);
    expect(within(screen.getByRole("banner")).getByRole("status").parentElement).toBe(screen.getByRole("banner"));
    await tick(5_000);
    expect(connection()).toEqual([""]);
  });
});

describe("the foot", () => {
  it.each([
    [{ away: false, hours: null, timeZone: "UTC" }, "Away is off", "Turn on"],
    [{ away: true, why: "flag", hours: null, timeZone: "UTC" }, "Away is on", "Turn off"],
    [{ away: true, why: "hours", hours: { start: "23:00", end: "07:00" }, timeZone: "UTC" }, "Away is on (away hours)", "Keep on"],
  ])("shows %o as %s with its button", async (view, line, label) => {
    routes["GET /api/away"] = view;
    await show("/shipped");
    const header = within(screen.getByRole("banner"));
    expect(header.getByText(line).tagName).toBe("STRONG");
    expect(header.getAllByRole("button").map((b) => b.textContent)).toEqual([label]);
  });
});
