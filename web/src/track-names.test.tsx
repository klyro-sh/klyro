// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionsResponse, NowView, RelatedLink, SessionsResponse, SettingsView, ShippedView, TrackNamesView } from "../../src/web/shared";
import { App } from "./App";
import { type Call, fail, stubFetch } from "./test-fetch";
import { SETTINGS_DEFAULTS } from "./views/settings/test-defaults";

/** The ref as the views get it; the names answer writes it in another case. */
const REF = "Acme/Web#1";
const NAME = "portal redesign";
const TITLE = "Track: portal redesign, a calm app";
const URL_1 = "https://github.com/Acme/Web/issues/1";
const NAMES = "/api/tracks/names";
const AT = "2026-12-14T10:00:00Z";

const named = (name: string, set = false): TrackNamesView => ({ names: [{ ref: "acme/web#1", name, set }] });
const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
const link: RelatedLink = { kind: "track", label: REF, href: URL_1 };
const missing: RelatedLink = { kind: "track", label: REF, missing: "no link" };

const now = (paused = false, related: readonly RelatedLink[] = []): NowView => ({
  at: AT,
  needsYou: [{ kind: "session", id: "session:s", text: "a session waits", related }],
  tracks: [{ ref: REF, title: TITLE, url: URL_1, paused, requireSignature: true, fresh: true, columns: empty }],
  sessions: [],
  health: [],
});
const shipped: ShippedView = { days: [{ date: "2026-12-14", items: [{ track: REF, title: "Cache reads", at: AT, detail: "merged" }] }], timeZone: "UTC", total: 1 };
const sessions: SessionsResponse = { sessions: [{ name: "w-2", role: "worker", ref: "Acme/Web#2", track: REF, state: "running", startedAt: AT, attach: "a" }] };
const decisions: DecisionsResponse = {
  decisions: [
    {
      decision: {
        status: "open",
        postedAt: AT,
        digest: "digest-cache",
        posted: {
          id: "cache",
          track: REF,
          session: "m-1",
          question: "Where should the cache live?",
          why: "The brief does not say.",
          evidence: [],
          options: [
            { id: "none", label: "No cache", effect: "Always fresh.", example: "Fails offline." },
            { id: "disk", label: "On disk", effect: "Works offline.", example: "Works on a plane." },
          ],
          recommended: "disk",
          recommendedBecause: "Offline use was asked for.",
          meanwhile: "I build the parser.",
          important: false,
        },
      },
      needsSignature: false,
      signOnPage: false,
      signature: { state: "unsigned" },
      settled: false,
    },
  ],
  passkey: true,
};
const CHOICES = { runtime: "claude-code", models: ["opus"], acceptsOtherModels: true, effortLevels: ["high"], autoCompact: true, remoteControl: true };
const ROLE = { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES } as const;
const settings: SettingsView = {
  settings: { maxWorkingSessions: 3, timeZone: "UTC", awayHours: null, manager: ROLE, worker: { ...ROLE, small: { model: null, effort: null }, allowPreviewRuntime: false }, triage: ROLE, "track-author": ROLE, runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], roleIds: { manager: ["claude-code"], worker: ["claude-code"], triage: ["claude-code"], "track-author": ["claude-code"] }, helperIds: ["claude-code"], default: "claude-code", blindPick: null } },
  tracks: [{ ref: REF, switches: SETTINGS_DEFAULTS.switches, looser: [] }],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

beforeEach(() => {
  calls = [];
  stream = undefined;
  routes = {
    [`GET ${NAMES}`]: named(NAME),
    "GET /api/now": now(),
    "GET /api/shipped": shipped,
    "GET /api/sessions": sessions,
    "GET /api/decisions": decisions,
    "GET /api/settings": settings,
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  stubFetch(() => routes, () => calls);
  const answer = fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path !== "/api/events") return answer(path, init);
    calls.push({ path, headers: {} });
    return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

async function show(view: string, remote = false): Promise<void> {
  history.replaceState(null, "", view);
  render(<App remote={remote} />);
  await flush();
}

/** Events, and the page's own changes, reload the views after 300 ms. */
async function settle(): Promise<void> {
  await act(async () => vi.advanceTimersByTime(300));
  await flush();
}

async function changed(what: string): Promise<void> {
  stream?.enqueue(new TextEncoder().encode(`event: changed\ndata: ${JSON.stringify({ type: "changed", what, at: AT })}\n\n`));
  await flush();
  await settle();
}

const loads = (path: string) => calls.filter((c) => c.path === path).length;
const lane = () => screen.getByRole("article");
/** An item of the track's options, which it opens first. */
const option = (name: string): HTMLElement => {
  if (screen.queryByRole("menu") === null) fireEvent.click(within(lane()).getByRole("button", { name: /^Options for / }));
  return screen.getByRole("menuitem", { name });
};
const isOff = (item: HTMLElement) => item.getAttribute("aria-disabled") === "true";
const related = () => screen.getByRole("list", { name: "Related" });

interface Place {
  readonly place: string;
  readonly view: string;
  readonly routes?: Record<string, unknown>;
  /** The element that names the track. */
  readonly at: () => Element | null;
  readonly title?: string;
}

const places: readonly Place[] = [
  { place: "the Board's track heading", view: "/board", at: () => lane().querySelector("header a"), title: `${REF} ${TITLE}` },
  { place: "Sessions' group heading", view: "/sessions", at: () => screen.getByRole("heading", { level: 2 }) },
  { place: "Shipped's track", view: "/shipped", at: () => document.querySelector(".shipped-track") },
  { place: "a decision's line", view: "/inbox", at: () => document.querySelector(".inbox-track") },
  { place: "Settings' track card", view: "/settings?section=tracks", at: () => screen.getByRole("region", { name: `Track ${REF}` }).querySelector("summary strong") },
  { place: "a Related bar's track link", view: "/inbox?id=session:s", routes: { "GET /api/now": now(false, [link]) }, at: () => within(related()).getByRole("link") },
];

describe("a track's short name", () => {
  for (const p of places) {
    describe(`on ${p.place}`, () => {
      beforeEach(() => {
        routes = { ...routes, ...p.routes };
      });

      it("shows as text with the ref in the title, though the ref is in another case", async () => {
        await show(p.view);
        expect(p.at()?.textContent).toBe(NAME);
        expect(p.at()?.getAttribute("title")).toBe(p.title ?? REF);
      });

      it("is the ref until the names come", async () => {
        let give: (v: TrackNamesView) => void = () => {};
        routes[`GET ${NAMES}`] = () => new Promise<TrackNamesView>((done) => void (give = done));
        await show(p.view);
        expect(p.at()?.textContent).toBe(REF);
        give(named(NAME));
        await flush();
        expect(p.at()?.textContent).toBe(NAME);
      });

      it.each([
        ["when the read fails", fail(500, "names broke")],
        ["for a track the answer does not hold", { names: [{ ref: "Acme/Web#9", name: "other", set: true }] }],
        ["when the answer is not Klyro's", {}],
        ["when the answer's entries are not names", { names: [null, { ref: 1, name: "x" }, { ref: REF }] }],
      ])("is the ref %s, with no error", async (_, answer) => {
        routes[`GET ${NAMES}`] = answer;
        await show(p.view);
        expect(p.at()?.textContent).toBe(REF);
        expect(screen.queryByText(/names broke/)).toBeNull();
      });

      it("shows HTML as text", async () => {
        routes[`GET ${NAMES}`] = named("<img src=x>");
        await show(p.view);
        expect(p.at()?.textContent).toBe("<img src=x>");
        expect(document.querySelector('img[src="x"]')).toBeNull();
      });
    });
  }

  it("has no ref beside it in Settings when the name is the ref in another case", async () => {
    routes[`GET ${NAMES}`] = named("acme/web#1");
    await show("/settings?section=tracks");
    expect(screen.getByRole("region", { name: `Track ${REF}` }).querySelector("summary .muted")).toBeNull();
  });

  it("has the ref beside it in Settings only while a name shows", async () => {
    const summary = () => screen.getByRole("region", { name: `Track ${REF}` }).querySelector("summary");
    await show("/settings?section=tracks");
    expect(summary()?.querySelector(".muted")?.textContent).toBe(REF);
    cleanup();
    routes[`GET ${NAMES}`] = fail(500, "names broke");
    await show("/settings?section=tracks");
    expect(summary()?.querySelector(".muted")).toBeNull();
  });

  it("changes only a linked track in a Related bar", async () => {
    const ticket: RelatedLink = { kind: "ticket", label: REF, href: URL_1 };
    routes["GET /api/now"] = now(false, [missing, { ...link, href: "javascript:alert(1)" }, ticket]);
    await show("/inbox?id=session:s");
    const [gone, unsafe] = [...document.querySelectorAll(".related-missing")];
    expect([gone?.textContent, gone?.getAttribute("title")]).toEqual([`${REF} (no link)`, "no link"]);
    expect([unsafe?.textContent, unsafe?.getAttribute("title")]).toEqual([`${REF} (link is not safe)`, "link is not safe"]);
    const other = within(related()).getByRole("link");
    expect([other.textContent, other.getAttribute("title")]).toEqual([REF, null]);
  });

  it("is read again when tracks.json or a track changes, on the page's one event stream", async () => {
    await show("/shipped");
    const track = () => document.querySelector(".shipped-track")?.textContent;
    expect(loads(NAMES)).toBe(1);
    routes[`GET ${NAMES}`] = named("second");
    await changed("switches");
    expect(track()).toBe("second");
    routes[`GET ${NAMES}`] = named("third");
    await changed("tracks");
    expect(track()).toBe("third");
    await changed("away");
    expect(loads(NAMES)).toBe(3);
    expect(loads("/api/events")).toBe(1);
  });

  it("stays when a later read fails", async () => {
    await show("/board");
    routes[`GET ${NAMES}`] = fail(500, "names broke");
    await changed("switches");
    expect(loads(NAMES)).toBe(2);
    expect(lane().querySelector("header a")?.textContent).toBe(NAME);
    expect(isOff(option("Rename"))).toBe(false);
  });
});

describe("renaming a track on the Board", () => {
  const field = () => within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>("Short name");
  const run = async () => {
    await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Rename" })));
    await flush();
  };

  it("shows the command, sends the ref and the typed name, and shows the new name with no page load", async () => {
    routes["POST /api/tracks/name"] = (body: { name: string }) => {
      routes[`GET ${NAMES}`] = named(body.name, true);
      return { command: `klyro track name ${REF} Portal`, text: "Named." };
    };
    await show("/board");
    fireEvent.click(option("Rename"));
    // The name is derived, not set: the field starts empty.
    expect(field().value).toBe("");
    fireEvent.change(field(), { target: { value: "Portal" } });
    expect(within(screen.getByRole("dialog")).getByText(`klyro track name ${REF} Portal`)).toBeTruthy();
    expect(loads("/api/tracks/name")).toBe(0);
    await run();
    expect(calls.find((c) => c.path === "/api/tracks/name")?.body).toEqual({ issue: REF, name: "Portal" });
    await settle();
    expect(lane().querySelector("header a")?.textContent).toBe("Portal");
  });

  it("starts with the set name, and runs with an empty field", async () => {
    routes[`GET ${NAMES}`] = named("Mine", true);
    routes["POST /api/tracks/name"] = { command: `klyro track name ${REF} ''`, text: "Cleared." };
    await show("/board");
    fireEvent.click(option("Rename"));
    expect(field().value).toBe("Mine");
    expect(within(screen.getByRole("dialog")).getByText(/An empty name goes back to the one from the issue title/)).toBeTruthy();
    fireEvent.change(field(), { target: { value: "" } });
    expect(within(screen.getByRole("dialog")).getByText(`klyro track name ${REF} ''`)).toBeTruthy();
    await run();
    expect(calls.find((c) => c.path === "/api/tracks/name")?.body).toEqual({ issue: REF, name: "" });
  });

  it("shows why the server refused a name", async () => {
    routes["POST /api/tracks/name"] = fail(400, "a track name has at most 40 characters, not 41");
    await show("/board");
    fireEvent.click(option("Rename"));
    fireEvent.change(field(), { target: { value: "x".repeat(41) } });
    await run();
    expect(within(screen.getByRole("dialog")).getByText(/a track name has at most 40 characters, not 41/)).toBeTruthy();
  });

  it.each([
    ["while the names are not loaded", () => new Promise(() => {})],
    ["when the first read failed", fail(500, "names broke")],
    ["for a track the answer does not hold", { names: [] }],
  ])("is disabled %s", async (_, answer) => {
    routes[`GET ${NAMES}`] = answer;
    await show("/board");
    expect(isOff(option("Rename"))).toBe(true);
    expect(isOff(option("Pause"))).toBe(false);
  });

  it("is not offered where the page cannot act", async () => {
    const { TrackOptions } = await import("./views/now/TrackOptions");
    const { ActionHost } = await import("./action-dialog");
    const board = now().tracks[0]!;
    const { rerender } = render(<ActionHost remote><TrackOptions board={board} name={NAME} sessions={[]} now={0} /></ActionHost>);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ActionHost remote full><TrackOptions board={board} name={NAME} sessions={[]} now={0} /></ActionHost>);
    fireEvent.click(screen.getByRole("button", { name: `Options for ${NAME}` }));
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy();
  });
});

describe("the dialogs that pause, resume or remove a track", () => {
  const cases = [
    { open: "Pause", paused: false, title: (t: string) => `Pause ${t}?` },
    { open: "Resume", paused: true, title: (t: string) => `Resume ${t}?` },
    { open: "Remove track", paused: false, title: (t: string) => `Remove ${t}?` },
  ];
  for (const c of cases) {
    it.each([
      ["the name and the ref", named(NAME), `${NAME} (${REF})`],
      ["the ref alone while the name is not known", fail(500, "names broke"), REF],
      ["the ref alone when the name is the ref", named("acme/web#1"), REF],
    ])(`${c.open} is titled with %s`, async (_, answer, shown) => {
      routes[`GET ${NAMES}`] = answer;
      routes["GET /api/now"] = now(c.paused);
      await show("/board");
      fireEvent.click(option(c.open));
      expect(screen.getByRole("dialog", { name: c.title(shown) })).toBeTruthy();
    });
  }
});
