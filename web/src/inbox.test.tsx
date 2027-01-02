// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionJson, DecisionViewJson, NeedItem, NowView, RelatedLink, TicketCard, TicketStatusName, TrackBoard } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { App } from "./App";
import { type Call, fail, stubFetch } from "./test-fetch";
import { flush, removePasskey, stubPasskey } from "./test-passkey";
import { NeedDetail, needHref } from "./views/inbox/NeedDetail";

const NOW = "2026-12-15T12:00:00Z";
const XSS = '<img src=x onerror="alert(1)">';
const LOCAL_ONLY = "This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.";
const UNKNOWN = "That decision is not among the last 100.";
const EMPTY = "Choose one to see it here.";

interface Extra {
  readonly posted?: Partial<DecisionJson["posted"]>;
  readonly decision?: Partial<Omit<DecisionJson, "posted">>;
  readonly view?: Partial<Omit<DecisionViewJson, "decision">>;
}

/** Minutes before NOW, as a time. */
const minutesAgo = (n: number) => new Date(Date.parse(NOW) - n * 60_000).toISOString();

function decision(id: string, { posted = {}, decision: own = {}, view = {} }: Extra = {}): DecisionViewJson {
  return {
    decision: {
      status: "open",
      postedAt: minutesAgo(5),
      digest: `digest-${id}`,
      posted: {
        id,
        track: "o/r#1",
        session: "klyro-manager-o-r-1",
        question: `Question ${id}?`,
        why: "The brief does not say.",
        evidence: [{ fact: "Reads go to GitHub", source: "src/cli.ts:40" }],
        options: [
          { id: "none", label: "No cache", effect: "Always fresh.", example: "Fails offline." },
          { id: "disk", label: "Cache on disk", effect: "Works offline.", example: "Works on a plane." },
        ],
        recommended: "disk",
        recommendedBecause: "Offline use was asked for.",
        meanwhile: "I build the parser.",
        important: false,
        ...posted,
      },
      ...own,
    },
    needsSignature: false,
    signOnPage: view.needsSignature ?? false,
    signature: { state: "unsigned" },
    settled: false,
    ...view,
  };
}
const signing = (id: string, extra: Extra = {}) => decision(id, { ...extra, posted: { askFirst: "production", ...extra.posted }, view: { needsSignature: true, ...extra.view } });
const trust = (id: string, extra: Extra = {}) =>
  signing(id, {
    ...extra,
    posted: {
      askFirst: "trust-folder",
      options: [
        { id: "trust", label: "Trust it", effect: "The worker goes on.", example: "Starts at once." },
        { id: "dont-trust", label: "Do not trust it", effect: "The worker stops.", example: "Waits for you." },
      ],
      recommended: "trust",
      ...extra.posted,
    },
  });
const answeredWith = (v: DecisionViewJson, chosen: string, note = ""): DecisionViewJson => ({
  ...v,
  decision: { ...v.decision, status: "answered", answer: { chosen, note, at: NOW, by: "page" } },
  signature: { state: v.signOnPage ? "signed" : "unsigned" },
  settled: true,
});
const actedOn = (v: DecisionViewJson, chosen = "disk"): DecisionViewJson => {
  const a = answeredWith(v, chosen, v.decision.answer?.note);
  return { ...a, decision: { ...a.decision, acted: { chosen, at: NOW } } };
};
const withdrawnAs = (v: DecisionViewJson, reason: string): DecisionViewJson => ({ ...v, decision: { ...v.decision, status: "withdrawn", withdrawn: { reason, at: NOW } } });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
/** The server's decisions, oldest first; its two reads and an answer work on them. */
let store: DecisionViewJson[];
let answers: { passkey: boolean; remote?: boolean; full?: boolean };
let get: ReturnType<typeof stubPasskey>["get"];
/** What GET /api/now answers. */
let needs: NeedItem[];
let sessionsError: string | undefined;
let boards: TrackBoard[];
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
/** The tab's history, as in use-chosen.test.tsx: happy-dom's own back() reloads the page. */
let entries: Array<{ address: string; state: unknown }>;
let current: number;
let narrow: boolean;
let widthListeners: Set<() => void>;

const here = () => location.pathname + location.search;
const idOf = (v: DecisionViewJson) => v.decision.posted.id;
const change = (id: string, to: (v: DecisionViewJson) => DecisionViewJson) => void (store = store.map((v) => (idOf(v) === id ? to(v) : v)));
const isPast = (v: DecisionViewJson) => v.decision.status === "withdrawn" || v.decision.acted !== undefined;
const listed = () => ({ decisions: store.filter((v) => !isPast(v)).reverse(), ...answers });
const newest = () => ({ decisions: store.slice(-100).reverse(), ...answers });
const nowView = (): NowView => ({ at: NOW, needsYou: needs, tracks: boards, sessions: [], health: [], ...(sessionsError !== undefined ? { sessionsError } : {}) });
/** The route that takes an answer to `id`, as the server does. */
const takes = (id: string, told = true) => {
  routes[`POST /api/decisions/${id}/answer`] = (body: { chosen: string; note: string }) => {
    change(id, (v) => answeredWith(v, body.chosen, body.note));
    return { told };
  };
};

beforeEach(() => {
  calls = [];
  store = [];
  needs = [];
  sessionsError = undefined;
  boards = [];
  answers = { passkey: true };
  stream = undefined;
  routes = {
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "sturdy", set: true }] },
    "GET /api/now": nowView,
    "GET /api/decisions": listed,
    "GET /api/decisions?all=1": newest,
    "POST /api/decision-batch/challenge": { challenge: "abc" },
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date(NOW));
  stubFetch(() => routes, () => calls);
  const plain = fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path !== "/api/events") return plain(path, init);
    return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  ({ get } = stubPasskey());
  entries = [];
  current = 0;
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  vi.spyOn(history, "pushState").mockImplementation((state, unused, url) => {
    push(state, unused, url);
    entries = [...entries.slice(0, current + 1), { address: here(), state }];
    current = entries.length - 1;
  });
  vi.spyOn(history, "replaceState").mockImplementation((state, unused, url) => {
    replace(state, unused, url);
    entries[current] = { address: here(), state };
  });
  vi.spyOn(history, "back").mockImplementation(() => {
    current -= 1;
    const entry = entries[current];
    if (entry === undefined) throw new Error("no entry to go back to");
    queueMicrotask(() => {
      history.replaceState(entry.state, "", entry.address);
      dispatchEvent(new PopStateEvent("popstate", { state: entry.state }));
    });
  });
});

afterEach(() => {
  cleanup();
  removePasskey();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Width = "wide" | "narrow" | "unknown";

function stubWidth(width: Width): void {
  if (width === "unknown") return void vi.stubGlobal("matchMedia", undefined);
  narrow = width === "narrow";
  widthListeners = new Set();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(max-width: 720px)" && narrow;
    },
    addEventListener: (_: string, l: () => void) => widthListeners.add(l),
    removeEventListener: (_: string, l: () => void) => widthListeners.delete(l),
  }));
}

async function show(address = "/inbox", width: Width = "wide", remote = false): Promise<void> {
  stubWidth(width);
  history.replaceState(null, "", address);
  render(<App remote={remote} />);
  await flush();
}

const wait = async (ms: number) => {
  await act(async () => vi.advanceTimersByTime(ms));
  await flush();
};
/** Reports a decision event, which reloads the page's reads after a moment. */
async function event(): Promise<void> {
  stream?.enqueue(new TextEncoder().encode(`event: decision\ndata: ${JSON.stringify({ type: "decision", at: NOW })}\n\n`));
  await flush();
  await wait(300);
}
const click = async (el: Element | undefined | null) => {
  if (!el) throw new Error("nothing to click");
  await act(async () => void fireEvent.click(el));
  await flush();
};

const main = () => within(screen.getByRole("main"));
const h1 = () => main().getByRole("heading", { level: 1 }).textContent;
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".inbox-list button")];
const part = (el: Element, name: string) => el.querySelector(`.k-row-${name}`)?.textContent;
const titles = (list: Element) => [...list.querySelectorAll(".k-row-title")].map((t) => t.textContent);
/** Each group's heading with its questions. */
const groups = () => [...document.querySelectorAll(".inbox-list")].map((list) => [list.previousElementSibling?.tagName === "H2" ? list.previousElementSibling.textContent : undefined, titles(list)]);
const row = (id: string) => rows().find((r) => part(r, "title") === `Question ${id}?`);
const pressed = () => rows().filter((r) => r.getAttribute("aria-pressed") === "true").map((r) => part(r, "title"));
const card = () => document.querySelector<HTMLElement>("article[data-decision]");
const openId = () => card()?.dataset.decision;
const inCard = () => within(card() as HTMLElement);
const text = () => card()?.textContent ?? "";
const options = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-option]")];
const option = (id: string) => options().find((o) => o.dataset.option === id) as HTMLButtonElement;
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const maybe = (name: string) => screen.queryByRole<HTMLButtonElement>("button", { name });
const block = () => document.querySelector<HTMLElement>(".inbox-answer");
const said = () => card()?.querySelector("[role=status]")?.textContent;
const pageSaid = () => document.querySelector(".inbox > [role=status]")?.textContent;
const facts = () => Object.fromEntries([...(card()?.querySelectorAll(".k-fact") ?? [])].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent]));
const noteField = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Note for the session" });
const typeNote = (value: string) => act(async () => void fireEvent.change(noteField(), { target: { value } }));
const posts = () => calls.filter((c) => c.body !== undefined);
const bodies = (id: string) => calls.filter((c) => c.path === `/api/decisions/${id}/answer`).map((c) => c.body);
const olderReads = () => calls.filter((c) => c.path === "/api/decisions?all=1").length;
const open = async (id: string) => {
  await click(row(id));
  await wait(500);
};
/** Opens the page, and lets the time pass in which an option takes no click. */
const ready = async (address?: string, width?: Width, remote?: boolean) => {
  await show(address, width, remote);
  await wait(500);
};
/** Holds a route's answer back until the function it gives is called. */
function hold(route: string): () => Promise<void> {
  const answer = routes[route] as (body: unknown) => unknown;
  let release: () => void = () => {};
  const held = new Promise<void>((done) => (release = done));
  routes[route] = async (body: unknown) => {
    await held;
    return answer(body);
  };
  return async () => {
    release();
    await flush();
  };
}

describe("the list", () => {
  it("is headed by how many need the owner, and Inbox before the answer", async () => {
    const release = hold("GET /api/decisions");
    await show();
    expect(h1()).toBe("Inbox");
    await release();
    expect(h1()).toBe("Nothing needs you");
    store = [decision("a"), answeredWith(decision("b"), "disk")];
    await event();
    expect(h1()).toBe("One needs you");
    store = [decision("a"), decision("c"), decision("d")];
    await event();
    expect(h1()).toBe("3 need you");
  });

  it("shows the open ones oldest first, then the answered ones newest first, and one with an unsigned answer as open", async () => {
    const unsigned = { ...answeredWith(signing("unsigned"), "disk"), signature: { state: "unsigned" }, settled: false } as const;
    store = [decision("a"), answeredWith(decision("b"), "disk"), unsigned, answeredWith(decision("c"), "disk"), decision("d")];
    await show();
    expect(groups()).toEqual([
      [undefined, ["Question a?", "Question unsigned?", "Question d?"]],
      ["Answered, not acted on yet", ["Question c?", "Question b?"]],
    ]);
    expect(h1()).toBe("3 need you");
  });

  it("shows the past ones, newest first, while Past answers is pressed", async () => {
    store = [actedOn(decision("a")), decision("b"), withdrawnAs(decision("c"), "gone")];
    await show();
    expect(olderReads()).toBe(0);
    expect(button("Past answers").getAttribute("aria-pressed")).toBe("false");
    await click(button("Past answers"));
    expect(button("Past answers").getAttribute("aria-pressed")).toBe("true");
    expect(groups()).toEqual([[undefined, ["Question b?"]], ["Past answers", ["Question c?", "Question a?"]]]);
    await click(button("Past answers"));
    expect(groups()).toEqual([[undefined, ["Question b?"]]]);
  });

  it("names each one's kind, track and age", async () => {
    store = [
      decision("merge-1", { posted: { session: "clerk" }, decision: { postedAt: minutesAgo(180) } }),
      trust("t"),
      decision("repo-trust-0123456789abcdef", { posted: { session: "clerk", askFirst: "access" } }),
      decision("plain"),
      decision("merge-2"),
    ];
    await show();
    expect(rows().map((r) => part(r, "meta"))).toEqual(["Merge, sturdy", "Folder trust, sturdy", "Folder trust, sturdy", "Decision, sturdy", "Decision, sturdy"]);
    expect(rows().map((r) => part(r, "status")).slice(0, 2)).toEqual(["3 hours ago", "5 minutes ago"]);
  });

  it("names the triage, and no track, for a merge question about one of its pull requests, also when a track has its ref", async () => {
    store = [decision("merge-triage-1-x", { posted: { session: "clerk", track: "o/r#1", pr: "o/r#1", triage: true } })];
    await show();
    expect(rows().map((r) => part(r, "meta"))).toEqual(["Merge, Triage"]);
  });

  it("keeps an open decision that the 100 newest leave out listed, counted, selected and open", async () => {
    store = [trust("old"), ...Array.from({ length: 100 }, (_, i) => actedOn(decision(`p${i}`)))];
    await ready("/inbox?id=old");
    await click(screen.getByRole("checkbox"));
    const kept = () => {
      expect([h1(), openId(), pressed(), part(row("old") as Element, "status")]).toEqual(["One needs you", "old", ["Question old?"], "Selected, 5 minutes ago"]);
      expect(option("trust").disabled).toBe(false);
      expect(screen.getByText("1 selected")).toBeTruthy();
    };
    kept();
    await click(button("Past answers"));
    expect(rows()).toHaveLength(101);
    kept();
    await click(button("Past answers"));
    expect(rows()).toHaveLength(1);
    kept();
  });

  it("shows a failed load as an alert that loads again on Try again", async () => {
    routes["GET /api/decisions"] = fail(500, "down");
    await show();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not load decisions");
    const loads = () => calls.filter((c) => c.path === "/api/decisions").length;
    const before = loads();
    await click(within(alert).getByRole("button", { name: "Try again" }));
    expect(loads()).toBe(before + 1);
  });

  it("says when the past ones could not be read", async () => {
    routes["GET /api/decisions?all=1"] = fail(500, "down");
    await show("/inbox?id=x");
    expect(screen.getByRole("alert").textContent).toContain("Could not load past decisions");
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });
});

describe("which decision is open", () => {
  it("opens a row's, in the address, and goes back to the list after several", async () => {
    store = [decision("a"), decision("b")];
    await show("/inbox", "narrow");
    expect(card()).toBeNull();
    await click(row("a"));
    expect([here(), openId(), pressed()]).toEqual(["/inbox?id=a", "a", ["Question a?"]]);
    await click(row("b"));
    expect([here(), openId()]).toEqual(["/inbox?id=b", "b"]);
    await act(async () => history.back());
    await flush();
    expect([here(), card()]).toEqual(["/inbox", null]);
  });

  it.each([
    ["an open", decision("x"), 0],
    ["an answered", answeredWith(decision("x"), "disk"), 0],
    ["a past", actedOn(decision("x")), 1],
  ])("opens %s one from its address, and sends no POST", async (_, view, reads) => {
    store = [view, decision("y")];
    await ready("/inbox?id=x");
    expect([openId(), here(), olderReads()]).toEqual(["x", "/inbox?id=x", reads]);
    expect(screen.queryByRole("heading", { name: "Past answers" })).toBeNull();
    expect(posts()).toEqual([]);
  });

  it.each(["nope", '"]<img src=x onerror=alert(1)>'])("says that no list has %s, after one read, and opens nothing", async (id) => {
    store = [decision("a")];
    const release = hold("GET /api/decisions?all=1");
    await show(`/inbox?id=${encodeURIComponent(id)}`);
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    await release();
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    expect([card(), pressed(), olderReads(), posts()]).toEqual([null, [], 1, []]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("is the oldest on a wide window, which leaves the address, the history and the focus alone", async () => {
    store = [decision("a"), decision("b")];
    const length = history.length;
    await show();
    expect([openId(), here(), history.length, document.activeElement]).toEqual(["a", "/inbox", length, document.body]);
    store = [decision("older"), ...store, decision("newer")];
    await event();
    expect([openId(), rows().length, here()]).toEqual(["a", 4, "/inbox"]);
    await act(async () => {
      narrow = true;
      for (const l of widthListeners) l();
    });
    expect(card()).toBeNull();
    await act(async () => {
      narrow = false;
      for (const l of widthListeners) l();
    });
    expect([card(), screen.queryByText(EMPTY) !== null]).toEqual([null, true]);
  });

  it.each(["narrow", "unknown"] as const)("is none on a %s window", async (width) => {
    store = [decision("a")];
    await show("/inbox", width);
    expect([card(), rows().length]).toEqual([null, 1]);
  });

  it("is none, with no word about it, while the list is empty, and a first decision does not open by itself", async () => {
    await show();
    expect(screen.queryByText(EMPTY)).toBeNull();
    store = [decision("a")];
    await event();
    expect([card(), screen.queryByText(EMPTY) !== null]).toEqual([null, true]);
  });

  it.each([
    ["wide, opened by itself", "/inbox", "wide"],
    ["narrow", "/inbox?id=a", "narrow"],
  ] as const)("stays on the screen when the clerk acts on it: %s", async (_, address, width) => {
    store = [decision("a"), decision("b")];
    await ready(address, width);
    const release = hold("GET /api/decisions?all=1");
    change("a", (v) => actedOn(v));
    await event();
    expect(openId()).toBe("a");
    expect(document.querySelector(".k-list-detail-open")).not.toBeNull();
    expect(options()).toHaveLength(2);
    expect(inCard().getAllByRole("button").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await release();
    expect(openId()).toBe("a");
    expect(text()).toContain(`Acted on ${new Date(NOW).toLocaleString()}`);
    expect(inCard().queryAllByRole("button")).toEqual([]);
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it("stays on the screen when it is withdrawn, with the reason", async () => {
    store = [decision("a")];
    await ready("/inbox?id=a", "narrow");
    const release = hold("GET /api/decisions?all=1");
    change("a", (v) => withdrawnAs(v, "No longer needed."));
    await event();
    expect([openId(), option("disk").disabled]).toEqual(["a", true]);
    await release();
    expect(text()).toContain("Withdrawn: No longer needed.");
    expect(options()).toEqual([]);
  });
});

describe("the open decision", () => {
  it("shows the recommended option first, each described by its effect, and the facts", async () => {
    store = [
      decision("cache", { posted: { important: true, askFirst: "public-contract" }, decision: { blindPick: { state: "done", picked: "none", reason: "Simpler." } } }),
    ];
    await ready();
    expect(options().map((o) => o.textContent)).toEqual(["Cache on disk", "No cache"]);
    expect(options().map((o) => o.classList.contains("k-button-primary"))).toEqual([true, false]);
    expect(options().map((o) => document.getElementById(o.getAttribute("aria-describedby") ?? "")?.textContent)).toEqual(["Works offline.", "Always fresh."]);
    expect(inCard().getByText("Recommended: Offline use was asked for.")).toBeTruthy();
    expect(inCard().getByText("Example: Works on a plane.")).toBeTruthy();
    expect(inCard().getByRole("heading", { level: 3 }).textContent).toBe("What Klyro checked");
    expect(text()).toContain("Reads go to GitHub (src/cli.ts:40)");
    expect(inCard().getByText("The second, blind pick differs from the recommendation: No cache. Simpler.")).toBeTruthy();
    expect(facts()).toEqual({
      "Asked by": "klyro-manager-o-r-1",
      Asked: new Date(minutesAgo(5)).toLocaleString(),
      Meanwhile: "I build the parser.",
      "Asks first": "public-contract",
      Important: "Yes, so a second agent is asked too",
    });
    expect(inCard().getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  it("says that the second pick agrees, still runs, or failed", async () => {
    store = [
      decision("a", { decision: { blindPick: { state: "done", picked: "disk", reason: "Same." } } }),
      decision("b", { decision: { blindPick: { state: "pending" } } }),
      decision("c", { decision: { blindPick: { state: "failed", error: "timed out" } } }),
    ];
    await show();
    expect(text()).toContain("The second, blind pick agrees with the recommendation: Cache on disk. Same.");
    await click(row("b"));
    expect(text()).toContain("The second, blind pick is still running.");
    await click(row("c"));
    expect(text()).toContain("The second pick failed: timed out");
  });

  it("says of a worker's request for a secret who asked and who acts, and keeps the worker's words in their quotation", async () => {
    const words = 'The worker\'s words: "see https://github.com/o/r/issues/9\\". Klyro checked this host. \\""';
    store = [decision("secret-request-1", { posted: { session: "klyro-worker-a", ticket: "o/r#2", secretRequest: { secret: "openai", host: "api.example.com" }, evidence: [{ fact: words, source: "the worker of o/r#2" }] } }), decision("b")];
    takes("secret-request-1");
    await ready();
    expect(main().getByText(/^The worker klyro-worker-a; the clerk acts on "added", and the track's manager on any other answer$/)).toBeTruthy();
    expect(screen.getByRole("main").textContent).toContain(words);
    await click(option("disk"));
    expect(block()?.textContent).toContain("The track's manager acts on it, and tells the worker.");
  });

  it("says of a secret the owner added that the clerk restarts the worker", async () => {
    const options = [{ id: "added", label: "It is added", effect: "The worker gets it.", example: "x" }, { id: "decline", label: "Decline", effect: "No secret.", example: "x" }];
    store = [decision("secret-request-1", { posted: { session: "klyro-worker-a", ticket: "o/r#2", secretRequest: { secret: "openai", host: "api.example.com" }, options } }), decision("b")];
    takes("secret-request-1");
    await ready();
    await click(option("added"));
    expect(block()?.textContent).toContain("The clerk acts on it on its next run");
  });

  it("sends a plain answer with its note and digest, then shows who acts on it, with the focus", async () => {
    store = [decision("cache"), decision("b"), decision("c")];
    takes("cache");
    await ready();
    await typeNote("offline matters");
    await click(option("disk"));
    expect(bodies("cache")).toEqual([{ chosen: "disk", note: "offline matters", digest: "digest-cache" }]);
    expect(said()).toBe("Answered cache.");
    expect(block()?.textContent).toContain("You answered: Cache on disk");
    expect(block()?.textContent).toContain("Note: offline matters");
    expect(block()?.textContent).toContain("klyro-manager-o-r-1 acts on it when it next looks.");
    expect(block()?.textContent).not.toContain("Signed");
    expect(document.activeElement).toBe(block());
    expect([openId(), options().length]).toEqual(["cache", 0]);

    await click(button("Next question"));
    expect([openId(), here()]).toEqual(["b", "/inbox?id=b"]);
    expect(document.activeElement).toBe(inCard().getByRole("heading", { level: 2 }));
  });

  it.each(["fails", "is still on its way"])("shows an accepted answer, with the focus, when the read after it %s", async (how) => {
    store = [decision("a"), decision("b")];
    takes("a");
    await ready();
    await typeNote("mine");
    const release = how === "fails" ? undefined : hold("GET /api/decisions");
    if (how === "fails") routes["GET /api/decisions"] = fail(500, "down");
    await click(option("disk"));
    const answered = () => {
      expect(block()?.textContent).toContain("You answered: Cache on disk");
      expect(block()?.textContent).toContain("Note: mine");
      expect([options().length, h1(), document.activeElement]).toEqual([0, "One needs you", block()]);
    };
    answered();
    await release?.();
    answered();
    // What a later read says counts again.
    routes["GET /api/decisions"] = listed;
    change("a", (v) => answeredWith(v, "none"));
    await event();
    expect(block()?.textContent).toContain("You answered: No cache");
  });

  it("says that a question without askFirst needs the passkey", async () => {
    store = [decision("a", { posted: { session: "clerk" }, view: { needsSignature: true } })];
    await ready();
    expect(facts()["Asks first"]).toBeUndefined();
    expect(facts().Signature).toBe("Needs your passkey");
  });

  it("offers no next question when none is left", async () => {
    store = [signing("a", { posted: { session: "clerk" } })];
    routes["POST /api/decisions/a/challenge"] = { challenge: "abc" };
    takes("a", false);
    await ready();
    expect(facts()["Asks first"]).toBe("production, needs your passkey");
    await click(button("Sign: Cache on disk"));
    expect(bodies("a")).toEqual([{ chosen: "disk", note: "", digest: "digest-a", assertion: { id: "fake-assertion" } }]);
    expect(said()).toBe("Answered a; the track's manager could not be told and finds the answer when it next looks.");
    expect(block()?.textContent).toContain("Signed with your passkey.");
    expect(block()?.textContent).toContain("The clerk acts on it now, or on its next run, within about 10 minutes.");
    expect(maybe("Next question")).toBeNull();
  });

  it("sends one answer for two quick clicks", async () => {
    store = [decision("a")];
    takes("a");
    await ready();
    const disk = option("disk");
    await act(async () => {
      fireEvent.click(disk);
      fireEvent.click(disk);
    });
    await flush();
    expect(bodies("a")).toHaveLength(1);
  });

  it("takes no click on an option for 500 ms after a row or Next question opened it", async () => {
    store = [decision("a"), decision("b"), decision("c")];
    for (const id of ["a", "b", "c"]) takes(id);
    await ready();
    await click(row("b"));
    await click(option("disk"));
    await wait(499);
    await click(option("disk"));
    expect(posts()).toEqual([]);
    await wait(1);
    await click(option("disk"));
    expect(bodies("b")).toHaveLength(1);
    await click(button("Next question"));
    expect(openId()).toBe("a");
    await click(option("disk"));
    expect(bodies("a")).toEqual([]);
    await wait(500);
    await click(option("disk"));
    expect(bodies("a")).toHaveLength(1);
  });

  it("takes no click for 500 ms after its question changed, then sends the new digest", async () => {
    store = [decision("a")];
    takes("a");
    await ready();
    change("a", (v) => ({ ...v, decision: { ...v.decision, digest: "digest-2" } }));
    await event();
    // The event's own 300 ms ran before the change showed.
    await click(option("disk"));
    expect(posts()).toEqual([]);
    await wait(500);
    await click(option("disk"));
    expect(bodies("a")).toEqual([{ chosen: "disk", note: "", digest: "digest-2" }]);
  });

  it("changes an answer, with the note given before, or keeps it", async () => {
    store = [answeredWith(decision("a"), "disk", "first note")];
    takes("a");
    await ready("/inbox?id=a");
    expect(options()).toEqual([]);
    await click(button("Change answer"));
    expect(document.activeElement).toBe(option("disk"));
    expect(option("disk").closest("li")?.textContent).toContain("Your answer");
    expect(option("none").closest("li")?.textContent).not.toContain("Your answer");
    expect(noteField().value).toBe("first note");
    await click(button("Keep this answer"));
    expect(document.activeElement).toBe(block());
    expect(posts()).toEqual([]);

    await click(button("Change answer"));
    await click(option("none"));
    expect(posts()).toEqual([]);
    await wait(500);
    await click(option("none"));
    expect(bodies("a")).toEqual([{ chosen: "none", note: "first note", digest: "digest-a" }]);
    expect(block()?.textContent).toContain("You answered: No cache");

    await click(button("Change answer"));
    await typeNote("second note");
    await wait(500);
    await click(option("disk"));
    expect(bodies("a")[1]).toEqual({ chosen: "disk", note: "second note", digest: "digest-a" });
  });

  it("leaves a decision with an unsigned answer open, and says so", async () => {
    store = [{ ...answeredWith(signing("a"), "none"), signature: { state: "unsigned" }, settled: false }];
    await ready();
    expect(inCard().getByText("This answer is not signed, so nobody acts on it yet.")).toBeTruthy();
    expect(option("none").closest("li")?.textContent).toContain("Your answer");
    expect(block()).toBeNull();
  });

  it("keeps each decision's note while another is open, and sends it only with its own answer", async () => {
    store = [decision("a"), decision("b")];
    takes("a");
    takes("b");
    await ready();
    await typeNote("for a");
    await open("b");
    expect(noteField().value).toBe("");
    await click(option("disk"));
    expect(bodies("b")).toEqual([{ chosen: "disk", note: "", digest: "digest-b" }]);
    await open("a");
    expect(noteField().value).toBe("for a");
    await click(option("disk"));
    expect(bodies("a")).toEqual([{ chosen: "disk", note: "for a", digest: "digest-a" }]);
  });

  it("shows the server's refusal and puts the focus back on the option", async () => {
    store = [decision("a")];
    routes["POST /api/decisions/a/answer"] = fail(409, "the question changed <b>meanwhile</b>");
    await ready();
    await typeNote("mine");
    await click(option("none"));
    expect(said()).toBe("Not answered: the question changed <b>meanwhile</b>");
    expect(pageSaid()).toBe("");
    expect([options().length, noteField().value]).toEqual([2, "mine"]);
    expect(document.activeElement).toBe(option("none"));
  });

  it("names the question in the page's line when it was refused after another one opened, and leaves the focus", async () => {
    store = [decision("a"), decision("b")];
    let refuse: () => void = () => {};
    routes["POST /api/decisions/a/challenge"] = {};
    change("a", () => signing("a"));
    get.mockImplementation(() => new Promise((_, reject) => (refuse = () => reject(new Error("dismissed")))));
    await ready();
    await click(option("disk"));
    expect(options().every((o) => o.disabled)).toBe(true);
    await click(row("b"));
    expect(options().every((o) => o.disabled)).toBe(true);
    row("b")?.focus();
    await act(async () => refuse());
    await flush();
    expect(pageSaid()).toContain("Not answered: Question a?: ");
    expect(said()).toBe("");
    expect(document.activeElement).toBe(row("b"));
    await click(row("a"));
    expect(said()).toMatch(/^Not answered: /);
  });

  it("leaves the focus where it is when the answer comes from another device", async () => {
    store = [decision("a"), decision("b")];
    await show();
    row("b")?.focus();
    change("a", (v) => answeredWith(v, "none"));
    await event();
    expect(groups()).toEqual([[undefined, ["Question b?"]], ["Answered, not acted on yet", ["Question a?"]]]);
    expect(block()?.textContent).toContain("You answered: No cache");
    expect(document.activeElement).toBe(row("b"));
  });

  it("shows a past one as text, with the given and the recommended option marked", async () => {
    store = [actedOn(decision("a"), "none")];
    await show("/inbox?id=a");
    expect(inCard().queryAllByRole("button")).toEqual([]);
    const items = [...document.querySelectorAll(".inbox-options > li")].map((li) => li.textContent);
    expect(items[0]).toContain("Recommended: Offline use was asked for.");
    expect(items[0]).not.toContain("Your answer");
    expect(items[1]).toContain("Your answer");
  });

  it("withdraws an open one after asking for the reason", async () => {
    store = [decision("a")];
    routes["POST /api/decisions/a/withdraw"] = () => {
      change("a", (v) => withdrawnAs(v, "done by hand"));
      return {};
    };
    await ready();
    await click(button("Withdraw"));
    const dialog = document.querySelector("dialog") as HTMLElement;
    expect(dialog.textContent).toContain("Withdraw a?");
    fireEvent.change(within(dialog).getByLabelText("Why it is no longer needed"), { target: { value: "done by hand" } });
    await click(within(dialog).getByRole("button", { name: "Withdraw", hidden: true }));
    expect(calls.find((c) => c.path === "/api/decisions/a/withdraw")?.body).toEqual({ reason: "done by hand" });
  });

  it("says that this browser cannot use passkeys, and sends no answer", async () => {
    removePasskey();
    vi.stubGlobal("PublicKeyCredential", undefined);
    store = [signing("a")];
    routes["POST /api/decisions/a/challenge"] = { challenge: "abc" };
    await ready();
    await click(button("Sign: Cache on disk"));
    expect(said()).toMatch(/^Not answered: this browser cannot use passkeys/);
    expect(bodies("a")).toEqual([]);
  });
});

describe("markup in a decision", () => {
  const hostile = (view: DecisionViewJson): DecisionViewJson => ({
    ...view,
    decision: {
      ...view.decision,
      posted: {
        ...view.decision.posted,
        question: XSS,
        why: XSS,
        session: XSS,
        meanwhile: XSS,
        recommendedBecause: XSS,
        evidence: [{ fact: XSS, source: XSS }],
        options: view.decision.posted.options.map((o) => ({ ...o, label: XSS, effect: XSS, example: XSS })),
      },
    },
  });
  const blind = (state: "done" | "failed"): Extra => ({ decision: { blindPick: state === "done" ? { state, picked: "disk", reason: XSS } : { state, error: XSS } } });
  const count = () => text().split(XSS).length - 1;

  // Question, why, session, meanwhile, fact, source: 6 wherever it shows. An option list adds the reason and 2 x 3.
  it.each([
    ["open", hostile(decision("x", blind("done"))), 6 + 7 + 2],
    ["open, whose second pick failed", hostile(decision("x", blind("failed"))), 6 + 7 + 1],
    // The answer's label, the note, and the session once more.
    ["answered", answeredWith(hostile(decision("x")), "disk", XSS), 6 + 3],
    ["acted on", actedOn(answeredWith(hostile(decision("x")), "disk", XSS)), 6 + 7 + 1],
    ["withdrawn", withdrawnAs(hostile(decision("x")), XSS), 6 + 7 + 1],
  ])("shows as text: %s", async (_, view, times) => {
    store = [view];
    await show("/inbox?id=x");
    expect(count()).toBe(times);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("shows as text in the note field", async () => {
    store = [answeredWith(decision("x"), "disk", XSS)];
    await show("/inbox?id=x");
    await click(button("Change answer"));
    expect(noteField().value).toBe(XSS);
  });
});

describe("the formatting of a decision's texts", () => {
  const writeText = vi.fn(async (_: string) => {});
  const copies = () => [...(card()?.querySelectorAll(".inbox-command") ?? [])].map((c) => [c.querySelector("code")?.textContent, c.querySelector("button")?.textContent]);
  const inEachText = (): DecisionViewJson =>
    decision("x", {
      posted: {
        question: "Use `a b` for o/r#1?",
        why: "`why`",
        recommendedBecause: "`because`",
        options: [
          { id: "none", label: "Keep `a` o/r#1", effect: "`effect-2`", example: "`example-2`" },
          { id: "disk", label: "Cache on disk", effect: "`effect-1`", example: "`example-1`" },
        ],
        evidence: [{ fact: "`fact`", source: "`s` in o/r#2" }],
        meanwhile: "`meanwhile`",
      },
      decision: { blindPick: { state: "done", picked: "disk", reason: "`blind`" } },
    });
  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => void Reflect.deleteProperty(navigator, "clipboard"));

  it("numbers the commands of every text in the order of the page", async () => {
    store = [inEachText()];
    await show();
    const all = ["why", "because", "effect-1", "example-1", "effect-2", "example-2", "fact", "blind", "meanwhile"];
    expect(copies()).toEqual(all.map((c, i) => [c, `Copy command ${i + 1}`]));
  });

  it("numbers only those that show beside the given answer, and a withdrawal's reason", async () => {
    store = [answeredWith(inEachText(), "disk")];
    await show("/inbox?id=x");
    expect(copies()).toEqual(["why", "fact", "blind", "meanwhile"].map((c, i) => [c, `Copy command ${i + 1}`]));
    cleanup();
    store = [withdrawnAs(inEachText(), "`gone`")];
    await show("/inbox?id=x");
    expect(copies().slice(5, 8)).toEqual(["example-2", "gone", "fact"].map((c, i) => [c, `Copy command ${i + 6}`]));
  });

  it("shows code and links in the question and a source on one line, and an option's label as text", async () => {
    store = [inEachText()];
    await show();
    const question = inCard().getByRole("heading", { level: 2 });
    expect([question.textContent, question.querySelector("code")?.textContent, question.querySelector("a")?.textContent]).toEqual(["Use a b for o/r#1?", "a b", "o/r#1"]);
    const fact = card()?.querySelector(".inbox-checked .inbox-text");
    expect([fact?.lastElementChild?.tagName, fact?.lastElementChild?.textContent, fact?.lastElementChild?.querySelector("a")?.textContent]).toEqual(["P", "(s in o/r#2)", "o/r#2"]);
    expect([option("none").textContent, option("none").childElementCount]).toEqual(["Keep `a` o/r#1", 0]);
  });

  it("copies with no request, and keeps the note and the open decision, whose answer has the digest as it came", async () => {
    store = [inEachText()];
    takes("x");
    await ready();
    await typeNote("later");
    const before = calls.length;
    await click(button("Copy command 3"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("effect-1");
    expect([calls.length, noteField().value, openId(), button("Copied").textContent]).toEqual([before, "later", "x", "Copied"]);
    await click(option("disk"));
    expect(bodies("x")).toEqual([{ chosen: "disk", note: "later", digest: "digest-x" }]);
  });
});

describe("one signed answer to several trust decisions", () => {
  const BATCH = "POST /api/decision-batch/answer";
  const box = () => screen.queryByRole<HTMLInputElement>("checkbox", { name: "Select for one signed answer" });
  const selectOne = async (id: string) => {
    await click(row(id));
    await click(box());
  };
  const isSelected = (id: string) => part(row(id) as Element, "status")?.startsWith("Selected") === true;
  const sent = (what: "challenge" | "answer") => calls.filter((c) => c.path === `/api/decision-batch/${what}`).map((c) => c.body);
  const takesBatch = (told = true) => {
    routes[BATCH] = ({ entries: list, chosen }: { entries: Array<{ id: string }>; chosen: string }) => {
      for (const { id } of list) change(id, (v) => answeredWith(v, chosen));
      return { decisions: store.filter((v) => list.some((e) => e.id === idOf(v))), told };
    };
  };
  const both = async () => {
    await show();
    await selectOne("trust-b");
    await selectOne("trust-a");
    expect(screen.getByText("2 selected")).toBeTruthy();
  };
  beforeEach(() => {
    store = [trust("trust-a"), trust("trust-b")];
  });

  it("offers a checkbox only on open trust decisions, and a bar with nothing selected yet", async () => {
    store = [...store, decision("cache")];
    await show();
    const bar = screen.getByRole("group", { name: "Answer selected trust decisions" });
    expect(within(bar).getByText("0 selected").getAttribute("aria-live")).toBe("polite");
    expect([button("Trust selected").disabled, button("Don't trust selected").disabled]).toEqual([true, true]);
    expect(document.getElementById(box()?.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Question trust-a?");
    await click(row("cache"));
    expect(box()).toBeNull();
  });

  it("shows no bar without a trust decision", async () => {
    store = [decision("cache")];
    await show();
    expect(maybe("Trust selected")).toBeNull();
  });

  it("offers no batch over Tailscale without a passkey for the page", async () => {
    answers = { passkey: false, remote: true };
    await show("/inbox", "wide", true);
    expect(openId()).toBe("trust-a");
    expect([box(), maybe("Trust selected")]).toEqual([null, null]);
  });

  it("reaches the third with Next question, and holds the selection while another is open", async () => {
    store = [...store, trust("trust-c")];
    await show();
    expect(maybe("Next question")).toBeNull();
    await click(box());
    await click(button("Next question"));
    expect(openId()).toBe("trust-b");
    await click(box());
    await click(button("Next question"));
    expect([openId(), isSelected("trust-a"), isSelected("trust-b"), isSelected("trust-c")]).toEqual(["trust-c", true, true, false]);
  });

  it("answers them with one passkey prompt, sending only ids, digests and the option, and says so when the bar is gone", async () => {
    takesBatch();
    await both();
    await click(button("Trust selected"));
    const list = [
      { id: "trust-a", digest: "digest-trust-a" },
      { id: "trust-b", digest: "digest-trust-b" },
    ];
    expect(get).toHaveBeenCalledTimes(1);
    expect(sent("challenge")).toEqual([{ entries: list, chosen: "trust" }]);
    expect(sent("answer")).toEqual([{ entries: list, chosen: "trust", assertion: { id: "fake-assertion" } }]);
    expect(maybe("Trust selected")).toBeNull();
    expect(pageSaid()).toBe("Answered 2 decisions.");
  });

  it("says 1 decision while it waits for the passkey and once it is answered, and sends dont-trust", async () => {
    takesBatch();
    let sign: (value: unknown) => void = () => {};
    get.mockImplementation(() => new Promise((resolve) => (sign = resolve)));
    await show();
    await click(box());
    await click(button("Don't trust selected"));
    expect(pageSaid()).toBe("Waiting for your passkey to answer 1 decision…");
    await act(async () => sign({ toJSON: () => ({ id: "cred" }) }));
    await flush();
    expect(pageSaid()).toBe("Answered 1 decision.");
    expect([...sent("challenge"), ...sent("answer")].map((b) => (b as { chosen: string }).chosen)).toEqual(["dont-trust", "dont-trust"]);
  });

  it("says when the track's manager could not be told", async () => {
    takesBatch(false);
    await both();
    await click(button("Trust selected"));
    expect(pageSaid()).toBe("Answered 2 decisions; the track's manager could not be told and finds the answers when it next looks.");
  });

  it("disables every answer while the passkey prompt is open, and two clicks send one batch", async () => {
    get.mockImplementation(() => new Promise(() => {}));
    await both();
    const trustSelected = button("Trust selected");
    await act(async () => {
      fireEvent.click(trustSelected);
      fireEvent.click(trustSelected);
    });
    await flush();
    expect([button("Trust selected").disabled, button("Don't trust selected").disabled]).toEqual([true, true]);
    for (const id of ["trust-a", "trust-b"]) {
      await click(row(id));
      expect([box()?.disabled, ...options().map((o) => o.disabled)]).toEqual([true, true, true]);
    }
    expect(sent("challenge")).toHaveLength(1);
  });

  it("keeps the selection when the answer is refused, also when the reload after it fails", async () => {
    await both();
    await click(button("Trust selected"));
    expect(pageSaid()).toBe("Not answered: no route POST /api/decision-batch/answer");
    expect([isSelected("trust-a"), isSelected("trust-b")]).toEqual([true, true]);
    routes["GET /api/decisions"] = fail(500, "down");
    await click(button("Trust selected"));
    expect(pageSaid()).toBe("Not answered: no route POST /api/decision-batch/answer");
    expect([isSelected("trust-a"), isSelected("trust-b")]).toEqual([true, true]);
  });

  it("drops one withdrawn meanwhile without counting it, and says how many were answered before an error", async () => {
    await both();
    change("trust-a", (v) => withdrawnAs(v, "gone"));
    await click(button("Trust selected"));
    expect(pageSaid()).toBe("Not answered: no route POST /api/decision-batch/answer");
    expect([row("trust-a"), isSelected("trust-b")]).toEqual([undefined, true]);
    cleanup();
    store = [trust("trust-a"), trust("trust-b")];
    await both();
    change("trust-a", (v) => answeredWith(v, "trust"));
    await click(button("Trust selected"));
    expect(pageSaid()).toBe("Answered 1 of 2 decisions before an error: no route POST /api/decision-batch/answer. The rest stay selected.");
    expect([isSelected("trust-a"), isSelected("trust-b")]).toEqual([false, true]);
  });

  it("drops a selected one that the list no longer shows, or whose question changed", async () => {
    await both();
    change("trust-a", (v) => actedOn(v, "trust"));
    change("trust-b", (v) => ({ ...v, decision: { ...v.decision, digest: "digest-2" } }));
    await event();
    expect(screen.getByText("0 selected")).toBeTruthy();
    expect(isSelected("trust-b")).toBe(false);
  });
});

describe("passkeys", () => {
  it("registers one from the notice, and says when it failed", async () => {
    answers = { passkey: false };
    store = [signing("a")];
    routes["POST /api/passkey/options"] = { challenge: "register" };
    routes["POST /api/passkey/register"] = fail(400, "no luck");
    await show();
    await click(button("Register a passkey"));
    expect(pageSaid()).toBe("The passkey was not registered: no luck");
    routes["POST /api/passkey/register"] = { registered: true };
    await click(button("Register a passkey"));
    expect(pageSaid()).toBe("Passkey registered.");
  });

  it.each([true, false])("shows the options as text over Tailscale without a passkey for the page, remote.full %s", async (full) => {
    answers = { passkey: false, remote: true, full };
    store = [signing("a"), answeredWith(signing("b"), "disk", "kept")];
    await ready("/inbox?id=a", "narrow", true);
    expect(inCard().getByText(LOCAL_ONLY)).toBeTruthy();
    expect(inCard().queryAllByRole("button")).toEqual([]);
    expect(inCard().queryByRole("textbox")).toBeNull();
    expect(text()).toContain("A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.");
    expect(screen.getByRole("textbox", { name: "Enrollment code" })).toBeTruthy();
    await click(row("b"));
    expect(block()?.textContent).toContain("Note: kept");
    expect([maybe("Change answer") === null, maybe("Next question") === null]).toEqual([true, false]);
  });

  it("signs over Tailscale with a passkey for the page", async () => {
    answers = { passkey: true, remote: true };
    store = [signing("a")];
    routes["POST /api/decisions/a/challenge"] = { challenge: "abc" };
    takes("a");
    await ready("/inbox?id=a", "narrow", true);
    await click(button("Sign: Cache on disk"));
    expect(bodies("a")).toHaveLength(1);
  });
});

describe("a merge question on a track without signatures", () => {
  const merge = (signOnPage: boolean) => decision("merge-1", { posted: { session: "clerk", askFirst: "production" }, view: { needsSignature: false, signOnPage } });

  it("is signed when the page must sign, its button says so, and it shows as signed at once", async () => {
    store = [merge(true)];
    routes["POST /api/decisions/merge-1/challenge"] = { challenge: "abc" };
    // The server's own list does not change, so only the page's record of the answer can show it.
    routes["POST /api/decisions/merge-1/answer"] = { told: true };
    await ready();
    routes["GET /api/decisions"] = () => new Promise(() => {});
    expect(facts()["Asks first"]).toBe("production, needs your passkey");
    await click(button("Sign: Cache on disk"));
    expect(bodies("merge-1")).toEqual([{ chosen: "disk", note: "", digest: "digest-merge-1", assertion: { id: "fake-assertion" } }]);
    expect(block()?.textContent).toContain("Signed with your passkey.");
  });

  it("is sent unsigned when it need not be signed", async () => {
    store = [merge(false)];
    takes("merge-1");
    await ready();
    await click(button("Cache on disk"));
    expect(bodies("merge-1")).toEqual([{ chosen: "disk", note: "", digest: "digest-merge-1" }]);
    expect(get).not.toHaveBeenCalled();
  });

  it("over Tailscale with no passkey of the page shows how to register one and no answers, and can be withdrawn", async () => {
    answers = { passkey: false, remote: true };
    store = [merge(true)];
    await ready("/inbox?id=merge-1", "narrow", true);
    expect(screen.getByText(LOCAL_ONLY)).toBeTruthy();
    expect(screen.getByLabelText("Enrollment code")).toBeTruthy();
    expect([maybe("Sign: Cache on disk"), maybe("Cache on disk")]).toEqual([null, null]);
    expect(button("Withdraw")).toBeTruthy();
  });
});

describe("what a decision links to", () => {
  const linked = (related: readonly RelatedLink[], extra: Extra = {}) => decision("cache", { ...extra, view: { related } });
  const TRACK: RelatedLink = { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" };
  const list = () => screen.getByRole("list", { name: "Related to cache" });

  it.each([false, true])("shows GitHub links in a new tab and a missing entry as text, remote %s", async (remote) => {
    answers = remote ? { passkey: false, remote: true } : { passkey: true };
    store = [linked([TRACK, { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" }, { kind: "change", label: "PR", missing: "no PR named" }])];
    await show("/inbox", "wide", remote);
    for (const name of ["sturdy", "o/r#2"]) {
      const a = within(list()).getByRole("link", { name });
      expect([a.getAttribute("target"), a.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
    }
    const missing = list().querySelector("span.related-missing");
    expect([missing?.textContent, missing?.closest("a")]).toEqual(["PR (no PR named)", null]);
  });

  it("names the track, ticket and PR once: in the Related bar when it shows, else beside the kind", async () => {
    const posted = { ticket: "o/r#2", pr: "o/r#9" };
    store = [linked([TRACK], { posted }), decision("plain", { posted }), decision("empty", { view: { related: [] } })];
    const about = () => document.querySelector(".inbox-about > p")?.textContent;
    await show();
    expect(about()).toBe("Decision");
    await click(row("plain"));
    expect(about()).toBe("Decision · sturdy · o/r#2 · PR o/r#9");
    expect(card()?.querySelector(".related-bar")).toBeNull();
    await click(row("empty"));
    expect(card()?.querySelector(".related-bar")).toBeNull();
  });

  it("shows the triage, and no link to a track, for a merge question about one of its pull requests, with and without links", async () => {
    const posted = { session: "clerk", track: "o/r#1", pr: "o/r#1", triage: true } as const;
    const related: RelatedLink[] = [
      { kind: "track", label: "Triage", missing: "on no track" },
      { kind: "change", label: "o/r#1", href: "https://github.com/o/r/pull/1" },
    ];
    store = [decision("merge-triage-b", { posted, view: { related } }), decision("merge-triage-a", { posted })];
    const about = () => document.querySelector(".inbox-about > p")?.textContent;
    await show("/inbox?id=merge-triage-b");
    expect(about()).toBe("Merge");
    const bar = screen.getByRole("list", { name: "Related to merge-triage-b" });
    expect([...bar.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Triage (on no track)", "o/r#1"]);
    expect([...bar.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://github.com/o/r/pull/1"]);
    await click(row("merge-triage-a"));
    expect(about()).toBe("Merge · Triage · PR o/r#1");
    expect(document.querySelector(".inbox-track")).toBeNull();
    expect(document.querySelector(".inbox-about a")).toBeNull();
  });

  it("shows on an answered decision too", async () => {
    store = [answeredWith(linked([TRACK]), "disk")];
    await show("/inbox?id=cache");
    expect(within(list()).getByRole("link", { name: "sturdy" }).getAttribute("href")).toBe("https://github.com/o/r/issues/1");
  });

  it.each([
    ["/inbox?id=%2F%2Fevil.example%2Fx", "//evil.example/x"],
    ["/inbox?id=javascript%3Aalert(1)", "javascript:alert(1)"],
  ])("keeps a decision entry one in-app route: %s", async (href, id) => {
    store = [linked([{ kind: "decision", label: "x", href }])];
    await show();
    const a = within(list()).getByRole<HTMLAnchorElement>("link", { name: "x" });
    expect([a.getAttribute("href"), a.hasAttribute("target"), a.hasAttribute("rel")]).toEqual([href, false, false]);
    const url = new URL(a.href);
    expect([url.origin, url.pathname, url.searchParams.get("id")]).toEqual([location.origin, "/inbox", id]);
  });

  it("shows hostile hrefs and markup as text", async () => {
    store = [
      linked([
        { kind: "change", label: "PR", href: "javascript:alert(1)" },
        { kind: "track", label: "t", href: "//evil.example/x" },
        { kind: "ticket", label: "u", href: "/\\evil.example" },
        { kind: "ticket", label: "v", href: "/api/decisions" },
        { kind: "ticket", label: XSS, href: "https://github.com/o/r/issues/2" },
        { kind: "change", label: "PR", missing: "<b>no</b> PR" },
      ]),
    ];
    await show();
    expect([...list().querySelectorAll("a")].map((a) => a.textContent)).toEqual([XSS]);
    const missing = [...list().querySelectorAll("span.related-missing")];
    expect(missing.map((m) => m.getAttribute("title"))).toEqual([...Array(4).fill("link is not safe"), "<b>no</b> PR"]);
    expect(missing[4]?.textContent).toBe("PR (<b>no</b> PR)");
    expect([document.querySelector('img[src="x"]'), list().querySelector("b")]).toEqual([null, null]);
  });
});

const NONE_LEFT = "This no longer needs you.";
const NOW_ASKED = "This is now a question in the list.";
const LOOKING = "Looking for what else needs you…";
/** An entry of GET /now, `minutes` old, as the server names it. */
const need = (id: string, minutes: number | undefined, extra: Partial<NeedItem> = {}): NeedItem => ({
  id,
  kind: "session",
  label: "Stalled manager",
  title: `Title ${id}?`,
  text: `Text ${id}.`,
  ...(minutes !== undefined ? { since: minutesAgo(minutes) } : {}),
  ...extra,
});
/** The entry GET /now has for an open decision itself. */
const entryOf = (id: string): NeedItem => need(id, 5, { kind: "decision", label: "Decision" });
const APPROVE = { id: "approve-merge", label: "Approve merge", issue: "o/r#4" } as const;
const NOTICE = { id: "settle-notice", label: "It was me", notice: "device:0f0f0f0f-1111-4222-8333-444444444444" } as const;
const terminal = (session: string) => ({ id: "open-terminal", label: "Open terminal", session }) as const;
const peek = (session: string) => ({ id: "peek", label: "Peek", session }) as const;
const held = (extra: Partial<NeedItem> = {}) => need("held:o/r#4", 3, { kind: "held", label: "Merge", ticket: "o/r#4", track: "o/r#1", actions: [APPROVE], ...extra });
const mergeAsked = (id: string) => decision(id, { posted: { session: "clerk", ticket: "O/R#4" } });

const detail = () => document.querySelector<HTMLElement>("article[data-item]");
const inDetail = () => within(detail() as HTMLElement);
const itemId = () => detail()?.dataset.item;
const detailTitle = () => inDetail().getByRole("heading", { level: 2 });
const itemSaid = () => detail()?.querySelector("[role=status]")?.textContent;
const titled = (title: string) => rows().find((r) => part(r, "title") === title);
const RELEASE = need("release:o/r", 1, { kind: "release", label: "Release", link: "/system?tab=updates", actions: [{ id: "release-not-now", label: "Not now", commit: "a".repeat(40) }] });
const itemRow = (id: string) => titled(`Title ${id}?`);
const loads = (path: string) => calls.filter((c) => c.path === path).length;

describe("the items beside the decisions", () => {
  it("lists each thing once, oldest first, one without a start last, with its label, track and age", async () => {
    store = [decision("a", { decision: { postedAt: minutesAgo(10) } }), decision("b", { decision: { postedAt: minutesAgo(2) } })];
    needs = [entryOf("a"), entryOf("b"), need("check:gh", undefined, { kind: "health", label: "Setup check" }), need("session:m", 6, { track: "o/r#1" }), need("trust:w", 6, { decision: "a" })];
    await show();
    expect(rows().map((r) => [part(r, "title"), part(r, "meta"), part(r, "status")])).toEqual([
      ["Question a?", "Decision, sturdy", "10 minutes ago"],
      ["Title session:m?", "Stalled manager, sturdy", "6 minutes ago"],
      ["Question b?", "Decision, sturdy", "2 minutes ago"],
      ["Title check:gh?", "Setup check", undefined],
    ]);
    expect([h1(), document.title]).toEqual(["4 need you", "(4) Inbox · Klyro"]);
    expect([screen.getByRole("region", { name: "Inbox list" }), screen.getByRole("region", { name: "Chosen item" })]).toHaveLength(2);
  });

  it.each<[string, () => DecisionViewJson, NeedItem, boolean]>([
    ["a held ticket beside its open merge question", () => mergeAsked("merge-1"), held(), false],
    ["a held ticket beside its answered merge question", () => answeredWith(mergeAsked("merge-1"), "disk"), held(), false],
    ["a held ticket whose merge question was acted on", () => actedOn(mergeAsked("merge-1")), held(), true],
    ["a held ticket beside another question about it", () => decision("cache", { posted: { ticket: "o/r#4" } }), held(), true],
    ["an entry that names an answered decision", () => answeredWith(decision("t"), "disk"), need("trust:w", 4, { decision: "t" }), false],
  ])("shows %s or leaves it out", async (_, view, entry, shown) => {
    store = [view()];
    needs = [entry];
    await show();
    expect(itemRow(entry.id as string) !== undefined).toBe(shown);
  });

  it("says Nothing needs you, One needs you, 3 need you", async () => {
    await show();
    expect(h1()).toBe("Nothing needs you");
    needs = [need("session:a", 1)];
    await event();
    expect(h1()).toBe("One needs you");
    store = [decision("a"), decision("b")];
    await event();
    expect(h1()).toBe("3 need you");
  });

  it.each(["GET /api/now", "GET /api/decisions"])("is headed Inbox until %s has answered too, and shows what the other has", async (route) => {
    const release = hold(route);
    store = [decision("a")];
    needs = [entryOf("a"), need("session:m", 1)];
    await show();
    expect([h1(), card(), detail()]).toEqual(["Inbox", null, null]);
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(LOOKING) !== null).toBe(route === "GET /api/now");
    await release();
    expect([h1(), openId(), screen.queryByText(LOOKING)]).toEqual(["2 need you", "a", null]);
  });

  it.each<[string, () => void]>([
    ["the first read of the decisions failed", () => void (routes["GET /api/decisions"] = fail(500, "down"))],
    ["the first read of the items failed", () => void (routes["GET /api/now"] = fail(500, "down"))],
    ["the items' answer is not Klyro's", () => void (routes["GET /api/now"] = {})],
    ["the sessions could not be listed", () => void (sessionsError = "tmux is gone")],
    ["a decision is missing from the decisions", () => void (needs = [entryOf("gone")])],
  ])("never says Nothing needs you when %s", async (_, prepare) => {
    prepare();
    await show();
    expect(h1()).toBe("Inbox");
  });

  it.each(["GET /api/now", "GET /api/decisions"])("stops saying Nothing needs you when a later %s fails", async (route) => {
    await show();
    expect(h1()).toBe("Nothing needs you");
    routes[route] = fail(500, "down");
    await event();
    expect(h1()).toBe("Inbox");
  });

  it("shows why the sessions could not be listed", async () => {
    sessionsError = "tmux is gone";
    await show();
    expect(screen.getByRole("alert").textContent).toContain("Could not list sessionstmux is gone");
  });

  it("shows every item, and opens one, while the decisions fail, and reads them again on Try again", async () => {
    routes["GET /api/decisions"] = fail(500, "down");
    needs = [need("session:x", 2), need("trust:w", 9, { decision: "t" })];
    await show("/inbox?id=session:x");
    expect([rows().length, itemId()]).toEqual([2, "session:x"]);
    const [before, others] = [loads("/api/decisions"), loads("/api/now")];
    await click(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" }));
    expect([loads("/api/decisions"), loads("/api/now")]).toEqual([before + 1, others]);
  });

  it("shows the decisions while the items fail, opens the oldest, and keeps the items a later read loses", async () => {
    routes["GET /api/now"] = fail(500, "down");
    store = [decision("a")];
    await show();
    expect([openId(), rows().length, screen.queryByText(LOOKING)]).toEqual(["a", 1, null]);
    const alert = () => screen.getByRole("alert");
    expect(alert().textContent).toContain("Could not read what else needs youdown");
    routes["GET /api/now"] = nowView;
    needs = [need("session:m", 1)];
    const before = loads("/api/decisions");
    await click(within(alert()).getByRole("button", { name: "Try again" }));
    expect([rows().length, loads("/api/decisions"), screen.queryByRole("alert")]).toEqual([2, before, null]);
    routes["GET /api/now"] = fail(500, "again");
    await event();
    expect([rows().length, alert().textContent?.includes("again")]).toEqual([2, true]);
  });
});

describe("an open item", () => {
  it("opens from its row and from its address, asks no decision for it, and opens by itself when it is the oldest", async () => {
    needs = [need("session:x", 2), need("check:gh", 1)];
    await show();
    expect([itemId(), here()]).toEqual(["session:x", "/inbox"]);
    await click(itemRow("check:gh"));
    expect([itemId(), here(), pressed()]).toEqual(["check:gh", "/inbox?id=check%3Agh", ["Title check:gh?"]]);
    cleanup();
    await show("/inbox?id=session:x", "narrow");
    expect([itemId(), olderReads()]).toEqual(["session:x", 0]);
  });

  it("says that an unknown one no longer needs the owner, once the items were read, and opens nothing", async () => {
    store = [decision("a")];
    const release = hold("GET /api/now");
    await show("/inbox?id=session:nope");
    expect(screen.queryByText(NONE_LEFT)).toBeNull();
    await release();
    expect(screen.getByText(NONE_LEFT)).toBeTruthy();
    expect([card(), detail(), olderReads()]).toEqual([null, null, 0]);
  });

  const RELATED: RelatedLink[] = [{ kind: "ticket", label: "o/r#4", href: "https://github.com/o/r/issues/4" }];
  const PARTS = { before: "Parser (r#2): PR ", ref: "r#10", after: ", raised 1 min ago.", reason: ["Klyro asks again."] };
  it.each<[string, NeedItem, { main?: string; dialog?: [string, string]; link?: string }]>([
    ["a held ticket", held(), { main: "Approve merge", dialog: ["Approve merge", "klyro ticket approve-merge o/r#4"] }],
    ["a stalled manager", need("session:m", 1, { actions: [peek("m"), terminal("m")] }), {}],
    ["a manager that waits", need("manager:o/r#1", 1, { label: "Manager", actions: [terminal("m"), peek("m"), { id: "send", label: "Send", session: "m" }] }), { main: "Send" }],
    ["a manager to start", need("manager:o/r#1", 1, { label: "Manager", actions: [{ id: "start-manager", label: "Start manager", issue: "o/r#1" }] }), { main: "Start manager", dialog: ["Start manager", "klyro session start manager o/r#1"] }],
    ["a sign-in", need("sign-in:sessions", 1, { label: "Sign-in", actions: [terminal("w")] }), {}],
    ["the triage session", need("session:klyro-triage", 1, { label: "Stalled triage", actions: [terminal("t"), peek("t"), { id: "send", label: "Send", session: "t" }] }), { main: "Send" }],
    ["a folder trust", need("trust:w", 1, { label: "Folder trust", command: "klyro session attach w", actions: [terminal("w")] }), {}],
    ["a broken ticket", need("ticket:o/r#5", undefined, { kind: "ticket", link: "https://github.com/o/r/issues/5", actions: [{ id: "set-status", label: "Set status", issue: "o/r#5", status: "review" }] }), { main: "Set status", dialog: ["Set status", "klyro ticket status o/r#5 review"], link: "Open its page" }],
    ["a failed check", need("check:gh", undefined, { kind: "health", link: "/system?tab=health" }), { link: "Open Health" }],
    ["an unreadable track", need("track:o/r#1", undefined, { kind: "health", link: "https://github.com/o/r/issues/1" }), { link: "Open its page" }],
    ["the clerk's record", need("clerk:record", undefined, { kind: "health", label: "Klyro" }), {}],
    ["a new device", need(NOTICE.notice, 1, { kind: "access", label: "New device", link: "/settings?section=access", actions: [NOTICE] }), { main: "It was me", link: "Open Access" }],
    ["a release that is due", RELEASE, { main: "Not now", link: "Open Updates" }],
    ["a finding", need("finding:o/r#10", 1, { kind: "ticket", label: "Finding", link: "https://github.com/o/r/pull/10" }), { link: "Open its page" }],
    ["a failed merge question", need("merge-question:o/r#10", undefined, { kind: "ticket", label: "Merge", link: "https://github.com/o/r/pull/10", parts: PARTS, actions: [terminal("w"), peek("w")] }), {}],
  ])("shows %s with its texts, links, buttons and command", async (_, entry, { main: mainButton, dialog, link }) => {
    needs = [{ ...entry, related: RELATED }];
    await show();
    expect(detail()?.querySelector(".inbox-about > p")?.textContent).toBe(entry.label);
    expect(within(inDetail().getByRole("list", { name: "Related" })).getByRole("link", { name: "o/r#4" })).toBeTruthy();
    expect(detailTitle().textContent).toBe(entry.title);
    if (entry.parts === undefined) expect(inDetail().getByText(entry.text)).toBeTruthy();
    else expect([detail()?.querySelector(".inbox-need-head")?.textContent, inDetail().queryByText(entry.text)]).toEqual(["Parser (r#2): PR r#10, raised 1 min ago.", null]);
    const controls = [...(detail()?.querySelectorAll(".inbox-actions > *") ?? [])];
    expect(controls.map((c) => c.textContent)).toEqual((entry.actions ?? []).map((a) => a.label));
    expect(controls.filter((c) => c.classList.contains("k-button-primary")).map((c) => c.textContent)).toEqual(mainButton === undefined ? [] : [mainButton]);
    const link_ = detail()?.querySelector(".k-link-row");
    expect([link_?.querySelector(".k-link-row-label")?.textContent, link_?.getAttribute("href")]).toEqual(link === undefined ? [undefined, undefined] : [link, entry.link]);
    expect(detail()?.querySelector("code.command")?.textContent).toBe(entry.command);
    expect([itemSaid(), inDetail().queryByRole("button", { name: "Next question" })]).toEqual(["", null]);
    if (dialog === undefined) return;
    routes["GET /api/admin/config"] = { passkey: false };
    await click(inDetail().getByRole("button", { name: dialog[0] }));
    expect(screen.getByRole("dialog").querySelector("code")?.textContent).toBe(dialog[1]);
    expect(posts()).toEqual([]);
  });

  it("opens Send and Peek for the item's own session, with their commands", async () => {
    needs = [need("session:m", 1, { actions: [peek("klyro-manager-o-r-1"), { id: "send", label: "Send", session: "klyro-manager-o-r-1" }] })];
    routes["POST /api/sessions/peek"] = { command: "klyro session peek klyro-manager-o-r-1 --lines 40", text: "The last 40 lines.", screen: "waiting" };
    await show();
    await click(inDetail().getByRole("button", { name: "Send" }));
    const send = screen.getByRole("dialog", { name: "Send a message to klyro-manager-o-r-1" });
    fireEvent.change(within(send).getByLabelText("Message"), { target: { value: "go" } });
    expect(send.querySelector("code")?.textContent).toBe("klyro session send klyro-manager-o-r-1 go");
    expect(posts()).toEqual([]);
    await click(within(send).getByRole("button", { name: "Cancel" }));
    await click(inDetail().getByRole("button", { name: "Peek" }));
    await wait(300);
    expect(screen.getByRole("dialog", { name: "The last lines of klyro-manager-o-r-1" }).textContent).toContain("klyro session peek klyro-manager-o-r-1 --lines 40");
    expect(posts().map((c) => [c.path, c.body])).toEqual([["/api/sessions/peek", { session: "klyro-manager-o-r-1", lines: 40 }]]);
  });

  it("shows markup in every text as text, and links no unsafe address", async () => {
    const hostile = (id: string, extra: Partial<NeedItem>) => need(id, 1, { title: XSS, label: XSS, text: XSS, command: XSS, link: "javascript:alert(1)", ...extra });
    needs = [hostile("ticket:a", {}), hostile("merge-question:b", { parts: { before: XSS, ref: XSS, after: XSS, reason: [XSS] } })];
    await show("/inbox?id=ticket:a");
    expect(text4()).toBe(4);
    await click(rows()[1]);
    expect([itemId(), text4()]).toEqual(["merge-question:b", 3 + 4]);
    expect([document.querySelector('img[src="x"]'), detail()?.querySelector("a")]).toEqual([null, null]);
  });
  const text4 = () => (detail()?.textContent ?? "").split(XSS).length - 1;

  it("keeps the terminal and the command of the entry a trust decision stands for, until the answer is signed", async () => {
    store = [trust("t"), decision("b")];
    takes("t");
    routes["POST /api/decisions/t/challenge"] = { challenge: "abc" };
    needs = [entryOf("t"), entryOf("b"), need("trust:w", 5, { decision: "t", command: "klyro session attach w", actions: [terminal("w"), APPROVE] })];
    await ready();
    expect([openId(), rows().length]).toEqual(["t", 2]);
    expect(inCard().getByRole("link", { name: "Open terminal" }).getAttribute("href")).toBe("/sessions?session=w");
    expect(inCard().getByText("klyro session attach w")).toBeTruthy();
    expect(inCard().queryByRole("button", { name: "Approve merge" })).toBeNull();
    needs = [entryOf("b")];
    await click(option("trust"));
    await event();
    expect([openId(), inCard().queryByRole("link", { name: "Open terminal" }), inCard().queryByText("klyro session attach w")]).toEqual(["t", null, null]);
  });

  it.each([false, true])("offers over Tailscale what this page can do, remote.full %s", async (full) => {
    answers = { passkey: true, remote: true, full };
    needs = [
      held({ actions: [terminal("w"), APPROVE] }),
      need("trust:w", 2, { command: "klyro session attach w", actions: [terminal("w")] }),
      need("check:gh", 1, { kind: "health", link: "/system?tab=health" }),
      need(NOTICE.notice, 1, { kind: "access", link: "/settings?section=access", actions: [NOTICE] }),
      RELEASE,
    ];
    const away = () => inDetail().queryByText("Do this on Klyro's Mac.") !== null;
    await show("/inbox", "wide", true);
    expect([itemId(), detail()?.querySelector(".inbox-actions")?.textContent, away()]).toEqual(["held:o/r#4", full ? "Open terminalApprove merge" : "Open terminal", !full]);
    await click(itemRow("trust:w"));
    expect([inDetail().queryByRole("link", { name: "Open terminal" }) !== null, away()]).toEqual([true, !full]);
    await click(itemRow("check:gh"));
    expect([inDetail().queryByRole("link", { name: "Open Health" }) !== null, inDetail().queryByText("Health is on Klyro's Mac.") !== null, away()]).toEqual([full, !full, false]);
    await click(itemRow(NOTICE.notice));
    expect([inDetail().queryByRole("button", { name: "It was me" }) !== null, inDetail().queryByRole("link", { name: "Open Access" }) !== null, away()]).toEqual([full, full, !full]);
    await click(itemRow("release:o/r"));
    expect([inDetail().queryByRole("button", { name: "Not now" }) !== null, inDetail().queryByRole("link", { name: "Open Updates" }) !== null, away()]).toEqual([full, full, !full]);
  });
});

describe("the details of a release that is due", () => {
  const entries = [
    { type: "fix", security: true, by: "#12", text: XSS },
    { type: "feature", security: false, by: "0a1b2c3", text: "Something new." },
  ] as const;
  const details = { version: "1.3.0", sentences: ["Set it first.", "A tag is not on GitHub."], sinceRelease: true, entries, more: 5 };
  const open = async (release?: NeedItem["release"]) => {
    needs = [{ ...RELEASE, ...(release !== undefined ? { release } : {}) }];
    await show();
  };
  const headings = () => inDetail().queryAllByRole("heading", { level: 3 }).map((h) => h.textContent);
  const list = () => [...(detail()?.querySelectorAll(".inbox-need-reason > li") ?? [])].map((li) => li.textContent);

  it("shows the version with its sentences, then the entries as text and how many more there are, under the buttons", async () => {
    await open(details);
    expect(headings()).toEqual(["Version 1.3.0", "Merged since the last release"]);
    for (const sentence of [...details.sentences, "And 5 more."]) expect(inDetail().getByText(sentence)).toBeTruthy();
    expect(list()).toEqual([`Fix, security fix, pull request #12: ${XSS}`, "New, commit 0a1b2c3: Something new."]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    const button = inDetail().getByRole("button", { name: "Not now" });
    expect(button.compareDocumentPosition(inDetail().getByText("Version 1.3.0")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says merged so far without a valid release, and when there is no entry", async () => {
    await open({ ...details, sinceRelease: false, entries: [], more: 0 });
    expect(headings()).toEqual(["Version 1.3.0", "Merged so far"]);
    expect([inDetail().getByText("No changelog entry.") !== null, inDetail().queryByText(/ more\.$/)]).toEqual([true, null]);
  });

  it("says that they are not known yet when the item has none, and only for a release", async () => {
    await open();
    expect([inDetail().queryByText("What the release would bring is not known yet.") !== null, headings()]).toEqual([true, []]);
    needs = [need("session:m", 1)];
    await event();
    await click(itemRow("session:m"));
    expect(inDetail().queryByText("What the release would bring is not known yet.")).toBeNull();
  });

  const commands = ["get x", "sign \\\n  x", "check x\nrm x", "push x"].map((command, i) => ({ title: ["Get", "Sign", "Check", "Push"][i] ?? "", command }));
  const blocks = () => [...(detail()?.querySelectorAll(".inbox-command > code") ?? [])];
  const copyNames = () => inDetail().queryAllByRole("button", { name: /^Copy/ }).map((b) => b.textContent);

  describe("with commands", () => {
    const writeText = vi.fn(async (_text: string) => {});
    beforeEach(() => {
      writeText.mockClear();
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    });
    afterEach(() => void Reflect.deleteProperty(navigator, "clipboard"));

    it("shows each between the sentences and the entries, and copies exactly the one of its button", async () => {
      await open({ ...details, commands });
      expect(blocks().map((b) => b.textContent)).toEqual(commands.map((c) => c.command));
      const order = [inDetail().getByText("A tag is not on GitHub."), ...blocks(), inDetail().getByText("Merged since the last release")];
      for (const [i, element] of order.slice(1).entries()) expect((order[i]?.compareDocumentPosition(element) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(copyNames()).toEqual(["Copy: Get", "Copy: Sign", "Copy: Check", "Copy: Push"]);
      for (const { title } of commands) await click(inDetail().getByRole("button", { name: `Copy: ${title}` }));
      expect(writeText.mock.calls).toEqual(commands.map((c) => [c.command]));
    });

    it("shows no block and no button for an item without them", async () => {
      await open(details);
      expect([blocks(), copyNames()]).toEqual([[], []]);
    });

    it("shows none of them once the item is gone", async () => {
      await open({ ...details, commands });
      needs = [];
      await event();
      expect([blocks(), copyNames(), inDetail().queryByText("Get:"), inDetail().queryByText("Set it first.") !== null, list().length]).toEqual([[], [], null, true, 2]);
    });
  });

  it("shows the commands without a button when the browser has no clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    try {
      await open({ ...details, commands });
      expect([blocks().length, copyNames()]).toEqual([4, []]);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("stay as they were once the item is gone", async () => {
    await open(details);
    needs = [];
    await event();
    expect([inDetail().queryByRole("button"), headings(), list().length]).toEqual([null, ["Version 1.3.0", "Merged since the last release"], 2]);
  });
});

describe("an item that is resolved", () => {
  const two = () => [held({ link: "https://github.com/o/r/issues/4", command: "klyro x" }), need("session:m", 1)];
  const goneNow = () => {
    expect([itemId(), itemSaid(), titled("Title held:o/r#4?")]).toEqual(["held:o/r#4", NONE_LEFT, undefined]);
    expect(inDetail().getByText("Text held:o/r#4.")).toBeTruthy();
    expect([inDetail().queryByRole("button"), detail()?.querySelector(".k-link-row"), detail()?.querySelector("code")]).toEqual([null, null, null]);
  };
  const start = async (width: Width = "wide") => {
    needs = two();
    await show("/inbox?id=held:o/r%234", width);
    expect([itemId(), itemSaid()]).toEqual(["held:o/r#4", ""]);
  };
  const resolve = async () => {
    needs = two().slice(1);
    await event();
  };

  it.each<[string, () => HTMLElement | undefined]>([
    ["its button", () => inDetail().getByRole("button", { name: "Approve merge" })],
    ["its link", () => inDetail().getByRole("link", { name: /^Open its page/ })],
    ["its own row", () => titled("Title held:o/r#4?")],
  ])("stays, says so, has nothing to press, and takes the focus that %s had to its title", async (_, had) => {
    await start();
    had()?.focus();
    await resolve();
    goneNow();
    expect(document.activeElement).toBe(detailTitle());
  });

  it("moves the focus to its title once the dialog its button opened closes", async () => {
    await start();
    routes["GET /api/admin/config"] = { passkey: false };
    const press = inDetail().getByRole("button", { name: "Approve merge" });
    press.focus();
    await click(press);
    routes["POST /api/tickets/approve-merge"] = () => {
      needs = two().slice(1);
      return { command: "c", text: "Approved." };
    };
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Approve merge" }));
    await wait(300);
    goneNow();
    expect(dialog.contains(document.activeElement) || document.activeElement === document.body).toBe(true);
    await click(within(dialog).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(detailTitle());
  });

  it("leaves the focus on another item's row, and on nothing", async () => {
    await start();
    itemRow("session:m")?.focus();
    await resolve();
    goneNow();
    expect(document.activeElement).toBe(itemRow("session:m"));
    cleanup();
    await start("narrow");
    await resolve();
    goneNow();
    expect(document.activeElement).toBe(document.body);
  });

  it.each<[string, NeedItem, () => DecisionViewJson, string, NeedItem[]]>([
    // The clerk's question names itself on the entry, and a signed answer takes the entry out of GET /now.
    ["a folder trust", need("trust:w", 3, { decision: "t", actions: [terminal("w")] }), () => trust("t"), "trust", []],
    ["a held merge", held(), () => mergeAsked("merge-1"), "disk", [held()]],
  ])("says that %s is a question in the list while a decision asks it, and that it is over after that", async (_, entry, asked, option, afterAnswer) => {
    const { decision: _named, ...unasked } = entry;
    needs = [unasked];
    await show(`/inbox?id=${encodeURIComponent(entry.id as string)}`);
    expect([itemId(), itemSaid()]).toEqual([entry.id, ""]);
    const said = () => {
      expect([itemId(), inDetail().queryByRole("button"), detail()?.querySelector(".inbox-actions")]).toEqual([entry.id, null, null]);
      return itemSaid();
    };
    store = [asked()];
    needs = [entry];
    await event();
    expect([said(), rows().length]).toEqual([NOW_ASKED, 1]);
    store = [answeredWith(asked(), option)];
    needs = afterAnswer;
    await event();
    expect(said()).toBe(NOW_ASKED);
    store = [actedOn(asked(), option)];
    needs = [];
    await event();
    expect(said()).toBe(NONE_LEFT);
  });

  it("leaves the list only, while another one is open", async () => {
    needs = two();
    await show("/inbox?id=session:m");
    await resolve();
    expect([itemId(), itemSaid(), rows().length, h1()]).toEqual(["session:m", "", 1, "One needs you"]);
  });

  it("is what Next question opens after the last open decision, with the focus on its title", async () => {
    store = [decision("a")];
    takes("a");
    needs = [need("session:m", 1), need("session:n", 3)];
    await ready("/inbox?id=a");
    await click(option("disk"));
    await click(button("Next question"));
    expect([itemId(), here(), maybe("Next question")]).toEqual(["session:n", "/inbox?id=session%3An", null]);
    expect(document.activeElement).toBe(detailTitle());
  });
});

describe("one item's detail", () => {
  /** Renders the first item's detail alone (no header logo, so a stray `img` is the item's), and returns the article that shows `shown`. */
  async function needDetail(items: readonly NeedItem[], shown: string): Promise<HTMLElement> {
    const item = { id: "x:1", title: "Title", ...(items[0] as NeedItem) };
    render(
      <ActionHost remote={false}>
        <NeedDetail item={item} gone={undefined} arriving={{ current: undefined }} />
      </ActionHost>,
    );
    const found = screen.getByText(shown, { exact: false });
    const article = found.closest("article");
    if (!(article instanceof HTMLElement)) throw new Error("no item");
    return article;
  }

  it("shows a stall watchdog item with Peek and Open terminal, and no Send", async () => {
    const text = "klyro-manager-o-r-1 has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it";
    const session = "klyro-manager-o-r-1";
    await needDetail([{ kind: "session", text, actions: [{ id: "peek", label: "Peek", session, role: "manager" }, { id: "open-terminal", label: "Open terminal", session, role: "manager" }] }], text);
    expect(screen.getByRole("button", { name: /Peek/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
  });

  it("lays out a failed merge question", async () => {
    const reason = ["The merge question for o/r#2 could not be posted to the inbox (inbox full).", "Klyro asks again on each clerk run; tell the track's manager if it keeps failing."];
    const text = `Parser (r#2): PR r#10, raised 25 min ago. ${reason.join(" ")}`;
    const li = await needDetail(
      [
        {
          kind: "ticket",
          text,
          link: "https://github.com/o/r/pull/10",
          parts: { before: "Parser (r#2): PR ", ref: "r#10", after: ", raised 25 min ago.", reason },
          actions: [
            { id: "open-terminal", label: "Open terminal", session: "w-2" },
            { id: "peek", label: "Peek", session: "w-2" },
          ],
        },
      ],
      reason[1]!,
    );
    const body = li.querySelector(".inbox-need-body");
    if (!(body instanceof HTMLElement)) throw new Error("no body");
    const links = body.querySelectorAll("a");
    expect(links).toHaveLength(1);
    const a = links[0]!;
    expect(a.textContent).toBe("r#10");
    expect(a.getAttribute("href")).toBe("https://github.com/o/r/pull/10");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(body.querySelector(".inbox-need-head")?.textContent).toBe("Parser (r#2): PR r#10, raised 25 min ago.");
    expect([...body.querySelectorAll(".inbox-need-reason > li")].map((r) => r.textContent)).toEqual(reason);
    const actions = li.querySelector(".inbox-actions");
    if (!(actions instanceof HTMLElement)) throw new Error("no actions");
    expect(within(actions).getByRole("link", { name: "Open terminal" })).toBeTruthy();
    expect(within(actions).getByRole("button", { name: /Peek/ })).toBeTruthy();
    expect(body.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect([...li.querySelectorAll("a")].some((x) => x.textContent === text)).toBe(false);
  });

  it("keeps other Needs-you items as they were", async () => {
    const li = await needDetail([{ kind: "ticket", text: "o/r#2: checks failed", link: "https://github.com/o/r/issues/2" }], "o/r#2: checks failed");
    const link = within(li).getByRole("link", { name: /^Open its page/ });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(li.querySelector(".inbox-need-body")).toBeNull();
  });

  it("renders a failed merge question's texts as text", async () => {
    const before = "<script>alert(1)</script> (r#2): PR ";
    const img = '<img src=x onerror="alert(1)">';
    const li = await needDetail(
      [{ kind: "ticket", text: `${before}r#10, raised 1 min ago. ${img}`, link: "javascript:alert(1)", parts: { before, ref: "r#10", after: ", raised 1 min ago.", reason: [img] } }],
      "raised 1 min ago.",
    );
    const body = li.querySelector(".inbox-need-body");
    if (!(body instanceof HTMLElement)) throw new Error("no body");
    expect(body.querySelector("a")).toBeNull();
    expect(within(body).getByText("r#10").tagName).toBe("SPAN");
    expect(body.querySelector(".inbox-need-head")?.textContent).toBe("<script>alert(1)</script> (r#2): PR r#10, raised 1 min ago.");
    expect(body.querySelector(".inbox-need-reason > li")?.textContent).toBe(img);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("article script")).toBeNull();
  });

  it("links the short PR ref only to an https URL or a Klyro route", () => {
    const refused = ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<b>x</b>", "//evil.example/x", "/\\evil.example", "http://github.com/o/r/pull/1", "github.com/o/r/pull/1", "/\t/evil.example", " https://github.com/o/r", "https://github.com/o/r\n", "", "/api/now"];
    for (const link of refused) expect(needHref(link)).toBeUndefined();
    expect(needHref(undefined)).toBeUndefined();
    expect(needHref("https://github.com/o/r/pull/10")).toEqual({ href: "https://github.com/o/r/pull/10", tab: true });
    expect(needHref("/inbox")).toEqual({ href: "/inbox", tab: false });
  });

  it("links a Klyro route in this tab, and shows no link without one", async () => {
    const parts = { before: "Parser (r#2): PR ", ref: "r#10", after: ", raised 2 min ago.", reason: ["Klyro asks again."] };
    const li = await needDetail([{ kind: "ticket", text: "Parser (r#2): PR r#10, raised 2 min ago. Klyro asks again.", link: "/inbox", parts }], "raised 2 min ago.");
    const a = li.querySelector(".inbox-need-body a");
    expect(a?.getAttribute("href")).toBe("/inbox");
    expect(a?.hasAttribute("target")).toBe(false);
    expect(a?.hasAttribute("rel")).toBe(false);
    cleanup();
    const bare = await needDetail([{ kind: "ticket", text: "Parser (r#2): PR r#10, raised 3 min ago. Klyro asks again.", parts: { ...parts, after: ", raised 3 min ago." } }], "raised 3 min ago.");
    expect(bare.querySelector(".inbox-need-body a")).toBeNull();
  });
});

const ALONE = ".k-list-detail.inbox-alone";
const ASKS = "Klyro asks here when it needs you.";
/** A ticket of o/r, titled "Ticket <n>". */
const ticket = (n: number, extra: Partial<TicketCard> = {}): TicketCard => ({
  ref: `o/r#${n}`,
  title: `Ticket ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  askBeforeMerge: false,
  blocked: false,
  urgent: false,
  ...extra,
});
const doing = (state: string) => ({ activity: { state } });
const board = (ref: string, columns: Partial<Record<TicketStatusName, TicketCard[]>>, extra: Partial<TrackBoard> = {}): TrackBoard => ({
  ref,
  title: `Track ${ref}`,
  url: "https://github.com/o/r/issues/1",
  paused: false,
  requireSignature: true,
  fresh: true,
  columns: { new: [], ready: [], working: [], review: [], held: [], done: [], ...columns },
  ...extra,
});
const movingList = () => document.querySelector<HTMLElement>(".inbox-moving");
const movingLinks = () => [...(movingList()?.querySelectorAll("a") ?? [])];
/** Each moving row's title and value. */
const moving = () => [...(movingList()?.querySelectorAll("li") ?? [])].map((li) => [li.querySelector(".k-link-row-label")?.textContent, li.querySelector(".k-link-row-value")?.textContent]);
const movingTitles = () => moving().map(([title]) => title);
const nothing = () => document.querySelector<HTMLElement>(".inbox-nothing");
const alone = () => document.querySelector(ALONE) !== null;
const oneMoving = () => [board("o/r#1", { review: [ticket(9)] })];
const back = async () => {
  await act(async () => history.back());
  await flush();
};

describe("what moves without the owner", () => {
  it("lists a review card as In review and a working one as Building, each with its track, last in the list", async () => {
    store = [answeredWith(decision("b"), "disk")];
    boards = [board("o/r#1", { review: [ticket(1), ticket(2, doing("working")), ticket(3, doing("idle"))], working: [ticket(4, doing("working"))] })];
    await show();
    const heading = main().getByRole("heading", { level: 2, name: "Moving without you" });
    expect(heading.nextElementSibling).toBe(movingList());
    expect(main().getByRole("list", { name: "Moving without you" })).toBe(movingList());
    expect(movingList()?.parentElement?.lastElementChild).toBe(movingList());
    expect(movingLinks().every((link) => link.classList.contains("k-link-row-stacked"))).toBe(true);
    expect(moving()).toEqual([
      ["Ticket 1", "In review, sturdy"],
      ["Ticket 2", "In review, sturdy"],
      ["Ticket 3", "In review, sturdy"],
      ["Ticket 4", "Building, sturdy"],
    ]);
  });

  const STUCK = ["waiting-permission", "waiting-input", "waiting-manager", "needs-trust", "stalled", "quiet", "retrying"];
  it.each<[string, TrackBoard]>([
    ...STUCK.map((state): [string, TrackBoard] => [`a review card whose worker is ${state}`, board("o/r#1", { review: [ticket(1, doing(state))] })]),
    ...[...STUCK, "idle", "no-worker"].map((state): [string, TrackBoard] => [`a working card whose worker is ${state}`, board("o/r#1", { working: [ticket(1, doing(state))] })]),
    ["a working card with no activity", board("o/r#1", { working: [ticket(1)] })],
    ...(["new", "ready", "held", "done"] as const).map((status): [string, TrackBoard] => [`a card in ${status}`, board("o/r#1", { [status]: [ticket(1, doing("working"))] })]),
    ["a closed card", board("o/r#1", { review: [ticket(1, { closed: true })] })],
    ["a card with a problem", board("o/r#1", { review: [ticket(1, { problem: "two status labels" })] })],
    ["a card of a paused track", board("o/r#1", { review: [ticket(1)] }, { paused: true })],
    ["a card of a track with an error", board("o/r#1", { review: [ticket(1)] }, { error: "GitHub is down" })],
  ])("does not list %s", async (_, track) => {
    boards = [track, board("o/r#2", { review: [ticket(50)] })];
    await show();
    expect(movingTitles()).toEqual(["Ticket 50"]);
  });

  it("lists nothing while the sessions could not be listed", async () => {
    boards = oneMoving();
    sessionsError = "tmux is gone";
    await show();
    expect([movingList(), screen.queryByText("Moving without you"), alone()]).toEqual([null, null, true]);
  });

  it("leaves out a ticket that an entry or an open decision names, in any case, and not one that an answered decision names", async () => {
    boards = [board("o/r#1", { review: [ticket(1), ticket(2), ticket(3), ticket(4), ticket(5)] })];
    needs = [need("session:w", 1, { ticket: "o/r#1" }), need("review:x", 1, { ticket: "O/R#2" })];
    store = [decision("a", { posted: { ticket: "O/R#3" } }), answeredWith(decision("b", { posted: { ticket: "o/r#4" } }), "disk")];
    await show();
    expect(movingTitles()).toEqual(["Ticket 4", "Ticket 5"]);
  });

  it("lets the tracks take turns up to five, with review before working", async () => {
    const four = (n: number) => ({ working: [ticket(n + 2, doing("working")), ticket(n + 3, doing("working"))], review: [ticket(n), ticket(n + 1)] });
    boards = [board("o/r#1", four(10)), board("o/r#2", four(20)), board("o/r#3", four(30))];
    await show();
    expect(movingTitles()).toEqual(["Ticket 10", "Ticket 20", "Ticket 30", "Ticket 11", "Ticket 21"]);
    boards = [board("o/r#1", four(10)), board("o/r#2", { review: [ticket(20)] })];
    await event();
    expect(movingTitles()).toEqual(["Ticket 10", "Ticket 20", "Ticket 11", "Ticket 12", "Ticket 13"]);
  });

  it("shows a ticket of two tracks once, for the second when the first is paused", async () => {
    const [first, second] = [board("o/r#1", { review: [ticket(7)] }), board("o/r#2", { review: [ticket(7, { ref: "O/R#7" })] })];
    boards = [first, second];
    await show();
    expect(moving()).toEqual([["Ticket 7", "In review, sturdy"]]);
    boards = [{ ...first, paused: true }, second];
    await event();
    expect(moving()).toEqual([["Ticket 7", "In review, o/r#2"]]);
  });

  it("links each row to the ticket on the board, in this tab", async () => {
    boards = [board("o/r#1", { review: [ticket(9, { ref: "o/r#9&id=x" })] })];
    await show();
    expect(movingLinks().map((a) => [a.getAttribute("href"), a.target])).toEqual([["/board?ticket=o%2Fr%239%26id%3Dx", ""]]);
  });

  it("links to the ticket's own page over Tailscale with remote.full off, never to an unsafe address, and to the board with it on", async () => {
    boards = [board("o/r#1", { review: [ticket(9), ticket(10, { url: "javascript:alert(1)" })] })];
    answers = { passkey: true, remote: true, full: false };
    await show("/inbox", "narrow", true);
    expect(movingLinks().map((a) => [a.getAttribute("href"), a.target])).toEqual([["https://github.com/o/r/issues/9", "_blank"]]);
    expect(moving()[1]).toEqual([undefined, "link is not safe"]);
    cleanup();
    answers = { passkey: true, remote: true, full: true };
    await show("/inbox", "narrow", true);
    expect(movingLinks().map((a) => [a.getAttribute("href"), a.target])).toEqual([["/board?ticket=o%2Fr%239", ""], ["/board?ticket=o%2Fr%2310", ""]]);
  });

  it("does not show before the items were read, nor when that read fails at first, and stays after a later one failed", async () => {
    boards = oneMoving();
    const release = hold("GET /api/now");
    await show();
    expect([screen.queryByText("Moving without you"), alone()]).toEqual([null, true]);
    await release();
    expect(movingTitles()).toEqual(["Ticket 9"]);
    routes["GET /api/now"] = fail(500, "down");
    await event();
    expect([h1(), movingTitles(), alone()]).toEqual(["Inbox", ["Ticket 9"], true]);
    cleanup();
    await show();
    expect([screen.queryByText("Moving without you"), alone()]).toEqual([null, true]);
  });

  it("counts for nothing, and is not what Next question opens", async () => {
    boards = oneMoving();
    store = [decision("a")];
    takes("a");
    await ready("/inbox?id=a");
    expect([h1(), document.title]).toEqual(["One needs you", "(1) Inbox · Klyro"]);
    await click(option("disk"));
    expect([h1(), document.title, maybe("Next question"), movingTitles()]).toEqual(["Nothing needs you", "Inbox · Klyro", null, ["Ticket 9"]]);
  });

  it("shows markup in a title as text", async () => {
    boards = [board("o/r#1", { review: [ticket(1, { title: "<img src=x>" })] })];
    await show();
    expect([movingTitles(), document.querySelector('img[src="x"]')]).toEqual([["<img src=x>"], null]);
  });
});

describe("the page with nothing waiting", () => {
  it("shows the bee, one sentence and the way to what shipped, between the notices and the list", async () => {
    await show();
    const image = nothing()?.querySelector("img");
    expect([image?.getAttribute("alt"), image?.getAttribute("height"), image?.getAttribute("src")?.includes("mascot")]).toEqual(["", "120", true]);
    expect(within(nothing() as HTMLElement).getByText(ASKS)).toBeTruthy();
    expect(screen.getByRole("link", { name: "See what shipped" }).getAttribute("href")).toBe("/shipped");
    expect([nothing()?.nextElementSibling, alone()]).toEqual([document.querySelector(ALONE), true]);
  });

  it("has no link to what shipped over Tailscale with remote.full off", async () => {
    answers = { passkey: true, remote: true, full: false };
    await show("/inbox", "narrow", true);
    expect([screen.queryByText(ASKS) !== null, screen.queryByText("See what shipped")]).toEqual([true, null]);
    cleanup();
    answers = { passkey: true, remote: true, full: true };
    await show("/inbox", "narrow", true);
    expect(screen.queryByText("See what shipped")).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ["the first read of the decisions failed", () => void (routes["GET /api/decisions"] = fail(500, "down"))],
    ["the first read of the items failed", () => void (routes["GET /api/now"] = fail(500, "down"))],
    ["the items' answer is not Klyro's", () => void (routes["GET /api/now"] = {})],
    ["the sessions could not be listed", () => void (sessionsError = "tmux is gone")],
    ["a decision is missing from the decisions", () => void (needs = [entryOf("gone")])],
  ])("does not show the block when %s, and gives the list the whole width", async (_, prepare) => {
    prepare();
    await show();
    expect([h1(), nothing(), alone()]).toEqual(["Inbox", null, true]);
  });

  it.each(["GET /api/now", "GET /api/decisions"])("does not show the block before %s has answered, nor after a later one fails, and keeps the width", async (route) => {
    const release = hold(route);
    await show();
    expect([nothing(), alone()]).toEqual([null, true]);
    await release();
    expect([nothing() !== null, alone()]).toEqual([true, true]);
    routes[route] = fail(500, "down");
    await event();
    expect([nothing(), alone()]).toEqual([null, true]);
  });

  it("takes the block away when something comes to wait", async () => {
    await show();
    expect(nothing()).not.toBeNull();
    needs = [need("session:m", 1)];
    await event();
    expect([nothing(), alone(), h1()]).toEqual([null, false, "One needs you"]);
  });

  it("has the block beside the answered and past ones, but not while one of them is open", async () => {
    store = [answeredWith(decision("b"), "disk"), actedOn(decision("p"))];
    await show();
    await click(button("Past answers"));
    const closed = () => expect([h1(), nothing() !== null, alone(), screen.queryByText(EMPTY) !== null]).toEqual(["Nothing needs you", true, false, true]);
    closed();
    for (const id of ["b", "p"]) {
      await open(id);
      expect([openId(), nothing(), alone()]).toEqual([id, null, false]);
      await back();
      closed();
    }
  });

  it("waits with the block and the width until the decision in the address was looked up", async () => {
    store = [actedOn(decision("p"))];
    const release = hold("GET /api/decisions?all=1");
    await show("/inbox?id=p");
    expect([h1(), nothing(), alone()]).toEqual(["Nothing needs you", null, false]);
    await release();
    expect([openId(), nothing(), alone()]).toEqual(["p", null, false]);
  });

  it.each([["nope", UNKNOWN], ["session:nope", NONE_LEFT]])("shows the block under the line that says it does not have %s", async (id, line) => {
    await show(`/inbox?id=${id}`);
    expect(screen.getByText(line).nextElementSibling).toBe(nothing());
    expect(alone()).toBe(true);
  });

  it("gives the list the whole width with only moving rows while the decisions are unread, and not beside an answered one", async () => {
    boards = oneMoving();
    const release = hold("GET /api/decisions");
    await show();
    expect([movingTitles(), alone()]).toEqual([["Ticket 9"], true]);
    store = [answeredWith(decision("b"), "disk")];
    await release();
    expect([movingTitles(), alone()]).toEqual([["Ticket 9"], false]);
  });
});

describe("the focus once the last item closes", () => {
  const heading = () => screen.getByRole("heading", { level: 1, name: "Nothing needs you" });
  const backButton = () => button("Back");
  /** Opens the only item from its row on a phone, then takes it out of the answer. */
  const openLast = async (tracks: TrackBoard[]) => {
    boards = tracks;
    needs = [need("session:m", 1)];
    await show("/inbox", "narrow");
    await click(itemRow("session:m"));
    needs = [];
    await event();
    expect([itemId(), itemSaid(), rows()]).toEqual(["session:m", NONE_LEFT, []]);
  };

  it.each<[string, () => TrackBoard[]]>([
    ["with nothing listed", () => []],
    ["with moving tickets listed", oneMoving],
  ])("goes to the heading from Back, focused or only clicked, and from the browser's Back, %s", async (_, tracks) => {
    await openLast(tracks());
    backButton().focus();
    await click(backButton());
    expect([detail(), document.activeElement]).toEqual([null, heading()]);
    cleanup();

    await openLast(tracks());
    (document.activeElement as HTMLElement | null)?.blur();
    await click(backButton());
    expect([detail(), document.activeElement]).toEqual([null, heading()]);
    cleanup();

    for (const at of [backButton, detailTitle]) {
      await openLast(tracks());
      at().focus();
      await back();
      expect([detail(), document.activeElement]).toEqual([null, heading()]);
      cleanup();
    }
  });

  it("stays where it is when it is outside the item", async () => {
    await openLast(oneMoving());
    const link = screen.getByRole("link", { name: "Klyro" });
    link.focus();
    await back();
    expect([detail(), document.activeElement]).toEqual([null, link]);
  });

  it("is left alone on nothing, and goes to a row while there is one", async () => {
    await openLast([]);
    (document.activeElement as HTMLElement | null)?.blur();
    await back();
    expect([detail(), document.activeElement]).toEqual([null, document.body]);
    cleanup();
    needs = [need("session:m", 1), need("session:n", 1)];
    await show("/inbox", "narrow");
    await click(itemRow("session:m"));
    backButton().focus();
    await back();
    expect(document.activeElement).toBe(itemRow("session:m"));
  });
});
