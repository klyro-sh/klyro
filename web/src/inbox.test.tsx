// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionJson, DecisionViewJson, RelatedLink } from "../../src/web/shared";
import { App } from "./App";
import { type Call, fail, stubFetch } from "./test-fetch";
import { flush, removePasskey, stubPasskey } from "./test-passkey";

const NOW = "2026-12-15T12:00:00Z";
const XSS = '<img src=x onerror="alert(1)">';
const LOCAL_ONLY = "This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.";
const UNKNOWN = "That decision is not among the last 100.";
const EMPTY = "Choose a question to see it here.";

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
  signature: { state: v.needsSignature ? "signed" : "unsigned" },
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
  answers = { passkey: true };
  stream = undefined;
  routes = {
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "sturdy", set: true }] },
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
  it("is headed by the number of open decisions, and Inbox before the answer", async () => {
    const release = hold("GET /api/decisions");
    await show();
    expect(h1()).toBe("Inbox");
    await release();
    expect(h1()).toBe("No decision waits for you");
    store = [decision("a"), answeredWith(decision("b"), "disk")];
    await event();
    expect(h1()).toBe("One decision waits for you");
    store = [decision("a"), decision("c"), decision("d")];
    await event();
    expect(h1()).toBe("3 decisions wait for you");
  });

  it("shows the open ones oldest first, then the answered ones newest first, and one with an unsigned answer as open", async () => {
    const unsigned = { ...answeredWith(signing("unsigned"), "disk"), signature: { state: "unsigned" }, settled: false } as const;
    store = [decision("a"), answeredWith(decision("b"), "disk"), unsigned, answeredWith(decision("c"), "disk"), decision("d")];
    await show();
    expect(groups()).toEqual([
      [undefined, ["Question a?", "Question unsigned?", "Question d?"]],
      ["Answered, not acted on yet", ["Question c?", "Question b?"]],
    ]);
    expect(h1()).toBe("3 decisions wait for you");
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

  it("keeps an open decision that the 100 newest leave out listed, counted, selected and open", async () => {
    store = [trust("old"), ...Array.from({ length: 100 }, (_, i) => actedOn(decision(`p${i}`)))];
    await ready("/inbox?id=old");
    await click(screen.getByRole("checkbox"));
    const kept = () => {
      expect([h1(), openId(), pressed(), part(row("old") as Element, "status")]).toEqual(["One decision waits for you", "old", ["Question old?"], "Selected, 5 minutes ago"]);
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
      expect([options().length, h1(), document.activeElement]).toEqual([0, "One decision waits for you", block()]);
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
