// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_STATES } from "../../../../src/sessions/activity-states";
import { FINAL_TERMINAL_CLOSE, type RelatedLink, type SessionRow, TERMINAL_CLOSE } from "../../../../src/web/shared";
import { ActionHost } from "../../action-dialog";
import { statusText } from "./LiveTerminal";
import { backoff, chooseSession, chunks, forwardable, groupByTrack, openLink, paneLinks, serverError, sessionLabel, sessionState, STORED_SESSION, terminalUrl, workersLine } from "./protocol";
import { SessionsWorkspace } from "./SessionsWorkspace";

// xterm.js needs a real browser's layout; the page around it is what is tested here.
vi.mock("./LiveTerminal", async (original) => ({
  ...(await original<typeof import("./LiveTerminal")>()),
  LiveTerminal: ({ name, label }: { name: string; label: string }) => <div data-testid="terminal" title={label}>{`${name} live`}</div>,
}));

configure({ asyncUtilTimeout: 3_000 });

const row = (name: string, role: string, ref: string, track?: string): SessionRow => ({
  name,
  role,
  ref,
  state: "running",
  startedAt: "2026-12-10T10:00:00Z",
  attach: `klyro session attach ${name}`,
  ...(track !== undefined ? { track } : {}),
});

const SESSIONS: SessionRow[] = [
  {
    ...row("klyro-worker-o-r-5-aaa", "worker", "o/r#5", "o/r#1"),
    related: [
      { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
      { kind: "change", label: "o/r#15", href: "https://github.com/o/r/pull/15" },
    ],
  },
  row("klyro-triage", "triage", "friction"),
  row("klyro-manager-o-r-1-bbb", "manager", "o/r#1", "o/r#1"),
  row("klyro-worker-a-b-9-ccc", "worker", "a/b#9", "a/b#2"),
];

describe("terminal helpers", () => {
  it("backs off 1, 2, 4, 8 and then 15 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoff)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });

  it("splits input into 64 KiB pieces", () => {
    expect(chunks(new Uint8Array(150 * 1024)).map((c) => c.length)).toEqual([65536, 65536, 22528]);
    expect(chunks(new Uint8Array(0))).toEqual([]);
  });

  it("opens the socket on the page's own origin", () => {
    expect(terminalUrl({ protocol: "http:", host: "localhost:6767" }, "klyro-triage")).toBe("ws://localhost:6767/api/v1/sessions/klyro-triage/terminal");
  });

  it("takes the header's links from the server's related list, https only", () => {
    const withRelated = (role: string, related: RelatedLink[]): SessionRow => ({ ...row("s", role, "o/r#5", "o/r#1"), related });
    expect(
      paneLinks(
        withRelated("worker", [
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
          { kind: "manager-session", label: "m", href: "/sessions?session=m" },
          { kind: "change", label: "o/r#15", href: "https://github.com/o/r/pull/15" },
        ]),
      ),
    ).toEqual({ issue: "https://github.com/o/r/issues/5", pr: "https://github.com/o/r/pull/15" });
    expect(
      paneLinks(
        withRelated("worker", [
          { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
          { kind: "change", label: "PR", missing: "no PR known to Klyro" },
        ]),
      ),
    ).toEqual({ issue: "https://github.com/o/r/issues/5" });
    expect(paneLinks(withRelated("worker", [{ kind: "ticket", label: "o/r#5", href: "not a url" }]))).not.toHaveProperty("issue");
    expect(paneLinks(withRelated("manager", [{ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" }]))).toEqual({
      issue: "https://github.com/o/r/issues/1",
    });
    expect(paneLinks(row("s", "worker", "o/r#5", "o/r#1"))).toEqual({});
    expect(
      paneLinks(
        withRelated("worker", [
          { kind: "ticket", label: "o/r#5", href: "http://github.com/o/r/issues/5" },
          { kind: "change", label: "o/r#15", href: "javascript:alert(1)" },
        ]),
      ),
    ).toEqual({});
  });

  it("groups sessions by track, the manager first, sessions of no track last", () => {
    expect(groupByTrack(SESSIONS).map((g) => [g.track, g.sessions.map((s) => s.name)])).toEqual([
      ["a/b#2", ["klyro-worker-a-b-9-ccc"]],
      ["o/r#1", ["klyro-manager-o-r-1-bbb", "klyro-worker-o-r-5-aaa"]],
      [undefined, ["klyro-triage"]],
    ]);
  });

  it("chooses the session the address asks for, never another one, else the stored one, each only while it is listed", () => {
    expect(chooseSession(SESSIONS, "klyro-worker-a-b-9-ccc", "klyro-triage")).toBe("klyro-worker-a-b-9-ccc");
    expect(chooseSession(SESSIONS, "x", "klyro-triage")).toBeUndefined();
    expect(chooseSession(SESSIONS, "x", null)).toBeUndefined();
    expect(chooseSession(SESSIONS, undefined, "klyro-triage")).toBe("klyro-triage");
    expect(chooseSession(SESSIONS, undefined, "klyro-gone")).toBeUndefined();
    expect(chooseSession(SESSIONS, undefined, null)).toBeUndefined();
  });

  const NOW = Date.parse("2026-12-10T12:00:00Z");
  const SINCE = "2026-12-10T10:00:00Z";
  // [tmux state, activity, role, words with `since`, words without, dot]
  it.each([
    ["exited", "working", "worker", "Ended", "Ended", "idle"],
    ["gone", undefined, "worker", "Ended", "Ended", "idle"],
    ["running", "exited", "worker", "Ended", "Ended", "idle"],
    ["running", "gone", "worker", "Ended", "Ended", "idle"],
    ["running", "working", "worker", "Working", "Working", "good"],
    ["running", "waiting-permission", "worker", "Waiting for permission, for 2 h", "Waiting for permission", "warn"],
    ["running", "waiting-input", "worker", "Waiting for an answer, for 2 h", "Waiting for an answer", "warn"],
    ["running", "waiting-manager", "worker", "Waiting for its manager, for 2 h", "Waiting for its manager", "warn"],
    ["running", "idle", "worker", "Its turn ended 2 h ago", "Its turn ended", "idle"],
    ["running", "idle", "manager", "Waiting for events", "Waiting for events", "idle"],
    ["running", "idle", "triage", "Waiting for events", "Waiting for events", "idle"],
    ["running", "retrying", "worker", "Trying again after an API error", "Trying again after an API error", "warn"],
    ["running", "stalled", "worker", "Stalled for 2 h", "Stalled", "bad"],
    ["running", "quiet", "worker", "Quiet for 2 h", "Quiet for a while", "bad"],
    ["running", "needs-trust", "worker", "Waits for you to trust its folder", "Waits for you to trust its folder", "warn"],
    ["needs-trust", undefined, "worker", "Waits for you to trust its folder", "Waits for you to trust its folder", "warn"],
    ["needs-attention", undefined, "worker", "Waiting for a choice", "Waiting for a choice", "warn"],
    ["running", undefined, "worker", "Running", "Running", "idle"],
    ["running", "something-new", "worker", "something-new", "something-new", "idle"],
    ["another", undefined, "worker", "another", "another", "idle"],
  ])("says what a session in tmux state %s with activity %s does (%s)", (state, doing, role, timed, untimed, dot) => {
    const say = (since?: string) =>
      sessionState({ ...row("s", role, "o/r#5"), state, ...(doing !== undefined ? { activity: { state: doing, detail: "secret words", ...(since !== undefined ? { since } : {}) } } : {}) }, NOW);
    expect(say(SINCE)).toEqual({ words: timed, dot });
    expect(say()).toEqual({ words: untimed, dot });
    expect(say("not a time")).toEqual({ words: untimed, dot });
  });

  // The page has words of its own, beside the shared activityText. A state without them shows as its raw id.
  it.each(ACTIVITY_STATES)("has words for the session watch's state %s", (state) => {
    for (const role of ["worker", "manager"]) expect(sessionState({ ...row("s", role, "o/r#5"), activity: { state } }, NOW).words).not.toBe(state);
  });

  it("names a session by its title and track, with a ref only where two would read the same", () => {
    const names = (known: Record<string, string>) => ({ nameOf: (r: string) => known[r] ?? r, withRef: (r: string) => `${known[r]} (${r})` });
    const portal = row("m1", "manager", "o/r#1", "o/r#1");
    const other = row("m2", "manager", "o/r#2", "o/r#2");
    const five = { ...row("w5", "worker", "o/r#5", "o/r#1"), title: "Fix it" };
    const six = { ...row("w6", "worker", "o/r#6", "o/r#1"), title: "Fix it" };
    const rows = [portal, other, five, six, row("w7", "worker", "o/r#7"), row("t", "triage", "friction")];
    const say = (known: Record<string, string>) => rows.map((r) => sessionLabel(r, rows, names(known)));
    expect(say({ "o/r#1": "Portal", "o/r#2": "Runtimes" })).toEqual(["Manager (Portal)", "Manager (Runtimes)", "Fix it o/r#5 (Portal)", "Fix it o/r#6 (Portal)", "o/r#7", "Daily triage"]);
    expect(sessionLabel(five, [portal, five], names({ "o/r#1": "Portal" }))).toBe("Fix it (Portal)");
    // The owner may give two tracks one name.
    expect(say({ "o/r#1": "Same", "o/r#2": "Same" }).slice(0, 2)).toEqual(["Manager (Same (o/r#1))", "Manager (Same (o/r#2))"]);
  });

  it("counts the workers, and the sleeping ones only when there are any", () => {
    expect(workersLine({ taken: 5, limit: 8, asleep: 0 })).toBe("5 of 8 workers");
    expect(workersLine({ taken: 5, limit: 8, asleep: 2 })).toBe("5 of 8 workers, 2 asleep");
  });

  it("opens only http and https links, in a new tab without opener or referrer", () => {
    const opened: string[][] = [];
    const open = (u: string, t: string, f: string) => opened.push([u, t, f]);
    expect(openLink("https://github.com/o/r/pull/3", open)).toBe(true);
    expect(openLink("http://localhost:3000/", open)).toBe(true);
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "vscode://open", "not a url"]) expect(openLink(bad, open)).toBe(false);
    expect(opened).toEqual([
      ["https://github.com/o/r/pull/3", "_blank", "noopener,noreferrer"],
      ["http://localhost:3000/", "_blank", "noopener,noreferrer"],
    ]);
  });

  it("stops trying after a refusal that will not change, and tries again after a failure", () => {
    expect(FINAL_TERMINAL_CLOSE.has(4404)).toBe(true);
    expect(FINAL_TERMINAL_CLOSE.has(1008)).toBe(true);
    expect(FINAL_TERMINAL_CLOSE.has(1011)).toBe(false);
    expect(FINAL_TERMINAL_CLOSE.has(1006)).toBe(false);
    expect(statusText("s", { kind: "stopped", why: "no Klyro session named s" }, { focused: false, narrow: false })).toBe("Not connected: no Klyro session named s. Reload the page to try again.");
  });

  it("sends only the owner's typing while the terminal has focus, never xterm's own replies", () => {
    expect(forwardable("ls\r", true)).toBe(true);
    expect(forwardable("\x1b[A", true)).toBe(true); // arrow up
    expect(forwardable("\x1b[200~pasted\x1b[201~", true)).toBe(true);
    expect(forwardable("ls\r", false)).toBe(false);
    for (const report of ["\x1b[12;40R", "\x1b[0n", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[I", "\x1b[O", "\x1b[8;24;80t", "\x1b[?2004;1$y", "\x1b]11;rgb:1212/1515/1b1b\x1b\\", "\x1b]10;rgb:e6e6/e9e9/efef\x07", "\x1bP1$r0m\x1b\\", "\x1b[12;40R\x1b[0n"]) {
      expect(forwardable(report, true)).toBe(false);
    }
  });

  it("shares the close codes with the server", () => {
    expect(TERMINAL_CLOSE).toEqual({ gone: 4404, refused: 1008, failed: 1011 });
  });

  it("reads the server's refusal", () => {
    expect(serverError('{"error":"no Klyro session named x"}')).toBe("no Klyro session named x");
    expect(serverError("garbage")).toBeUndefined();
  });

  it("says at rest how to type, and how to stop only on a wide window", () => {
    expect(statusText("s", { kind: "live" }, { focused: false, narrow: false })).toBe("Click the terminal to type into s; Cmd/Ctrl+Escape stops. Cmd/Ctrl+F finds text.");
    expect(statusText("s", { kind: "live" }, { focused: false, narrow: true })).toBe("Click the terminal to type into s. Cmd/Ctrl+F finds text.");
  });

  it("says when every key goes to the session", () => {
    for (const narrow of [false, true]) {
      expect(statusText("s", { kind: "live" }, { focused: true, narrow })).toBe("Typing into s: every key goes to it. Cmd/Ctrl+Escape or a click outside stops.");
    }
    expect(statusText("s", { kind: "retrying", inSeconds: 4, why: "gone" }, { focused: false, narrow: false })).toBe("Not connected (gone); showing the screen every second and trying again in 4 s.");
  });
});

/** happy-dom's own window is 1024px wide; this one answers as a window of `width` px, and `resize` moves it. */
function stubWidth(width: number) {
  const now = { width };
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      const most = /max-width: (\d+)px/.exec(query)?.[1];
      return most !== undefined && now.width <= Number(most);
    },
    addEventListener() {},
    removeEventListener() {},
  }));
  return { resize: (next: number) => void (now.width = next) };
}

describe("Sessions page", () => {
  const FIVE = "klyro-worker-o-r-5-aaa";
  const TRIAGE = "klyro-triage";
  /** Every item More can have. */
  const ALL = ["Show the last lines", "Send a message", "Choose an option", "Copy terminal command"];
  let answer: unknown;
  let kept: Map<string, string>;
  let window_: ReturnType<typeof stubWidth>;

  beforeEach(() => {
    // Node's own localStorage, off without --localstorage-file, hides happy-dom's.
    kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), clear: () => kept.clear() });
    window_ = stubWidth(1280);
    history.replaceState(null, "", "/sessions");
    answer = { sessions: SESSIONS };
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/sessions") return new Response(JSON.stringify(answer), { status: 200 });
      if (path.startsWith("/api/v1/sessions/") && path.endsWith("/screen"))
        return new Response(JSON.stringify({ name: "x", screen: "$ plain screen\n", ansi: false, at: "2026-12-10T12:00:00Z" }), { status: 200 });
      return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 10; i++) await act(async () => {});
  };
  const show = async (remote = false) => {
    render(
      <ActionHost remote={remote}>
        <SessionsWorkspace remote={remote} />
      </ActionHost>,
    );
    await flush();
  };
  const readAgain = async (next: unknown) => {
    answer = next;
    // The page reads again as its tab shows.
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await flush();
  };
  const list = () => within(screen.getByRole("region", { name: "Sessions" }));
  const pane = () => within(screen.getByRole("region", { name: "Session" }));
  const pressed = () => list().queryAllByRole("button", { pressed: true }).map((b) => b.querySelector(".k-row-title")?.textContent);
  const opened = () => screen.queryByTestId("terminal")?.textContent;
  const back = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Back" })).toBeNull());
  };
  const more = () => {
    fireEvent.click(pane().getByRole("button", { name: "More" }));
    return screen.getAllByRole("menuitem").map((i) => i.firstChild?.textContent);
  };

  it("lists what each session works on and does, by track, the manager first, with no session name and no detail", async () => {
    answer = {
      sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, title: "Fix <img src=x>", activity: { state: "waiting-input", since: "2026-12-10T10:00:00Z", detail: "Which one?" } } : s)),
      workers: { taken: 5, limit: 8, asleep: 2 },
    };
    await show();
    expect(list().getByRole("heading", { level: 1 }).parentElement?.textContent).toBe("Sessions5 of 8 workers, 2 asleep");
    expect(list().getAllByRole("heading", { level: 2 }).map((h) => [h.textContent, h.getAttribute("title")])).toEqual([["a/b#2", "a/b#2"], ["o/r#1", "o/r#1"], ["No track", null]]);
    expect([...document.querySelectorAll(".k-row-title")].map((t) => t.textContent)).toEqual(["a/b#9", "Manager", "Fix <img src=x>", "Daily triage"]);
    const inGroup = (name: string) => [...list().getByRole("group", { name }).querySelectorAll(".k-row-title")].map((t) => t.textContent);
    expect(list().getAllByRole("group")).toHaveLength(3);
    expect([inGroup("a/b#2"), inGroup("o/r#1"), inGroup("No track")]).toEqual([["a/b#9"], ["Manager", "Fix <img src=x>"], ["Daily triage"]]);
    const row = list().getByRole("button", { name: /^Fix/ });
    expect(row.textContent).toMatch(/^Fix <img src=x> Waiting for an answer, for /);
    expect(row.querySelector(".k-row-dot-warn")).toBeTruthy();
    const text = document.body.innerHTML;
    for (const s of SESSIONS) expect(text).not.toContain(s.name);
    expect(text).not.toContain("Which one?");
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("Pick a session to see its terminal.")).toBeTruthy();
  });

  it("puts nothing beside the heading without the count, and keeps the texts for no sessions and a failed list", async () => {
    await show();
    expect(list().getByRole("heading", { level: 1 }).parentElement?.textContent).toBe("Sessions");
    await readAgain({ sessions: [] });
    expect(screen.getByText("No sessions are running.")).toBeTruthy();
    await readAgain({ sessions: [], error: "no tmux" });
    expect(screen.getByText("Could not list sessions")).toBeTruthy();
  });

  it("opens the clicked row, remembered in the address and for the next visit, and Back returns to the list", async () => {
    await show();
    const row = list().getByRole("button", { name: /^o\/r#5/ });
    fireEvent.click(row);
    expect(opened()).toBe(`${FIVE} live`);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(location.search).toBe(`?session=${FIVE}`);
    expect(kept.get(STORED_SESSION)).toBe(FIVE);
    await back();
    expect(opened()).toBeUndefined();
    expect(pressed()).toEqual([]);
    expect(location.search).toBe("");
    // Nothing opens by itself after that, though the session is remembered.
    await readAgain({ sessions: SESSIONS });
    expect(opened()).toBeUndefined();
  });

  it("opens a row with Enter: each is a native button", async () => {
    await show();
    // happy-dom, like a browser, clicks a focused button on Enter only for a trusted key: the row must be a real button.
    const row = list().getByRole<HTMLButtonElement>("button", { name: /^Daily triage/ });
    expect([row.tagName, row.type, row.disabled]).toEqual(["BUTTON", "button", false]);
    row.focus();
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.click(row, { detail: 0 });
    expect(opened()).toBe(`${TRIAGE} live`);
  });

  it("opens the session the address names, at any width, and Back returns to the list", async () => {
    for (const width of [1280, 360]) {
      window_.resize(width);
      history.replaceState(null, "", `/sessions?session=${TRIAGE}`);
      await show();
      expect(opened()).toBe(`${TRIAGE} live`);
      expect(pressed()).toEqual(["Daily triage"]);
      expect(kept.get(STORED_SESSION)).toBe(TRIAGE);
      await back();
      expect(location.search).toBe("");
      cleanup();
    }
  });

  it("opens nothing for a name that is not listed, though another is remembered, until a later answer lists it", async () => {
    kept.set(STORED_SESSION, TRIAGE);
    history.replaceState(null, "", "/sessions?session=klyro-later");
    await show();
    expect(opened()).toBeUndefined();
    expect(kept.get(STORED_SESSION)).toBe(TRIAGE);
    await readAgain({ sessions: [...SESSIONS, row("klyro-later", "worker", "o/r#8", "o/r#1")] });
    expect(opened()).toBe("klyro-later live");
  });

  it("opens the remembered session by itself on a wide window only, and leaves the address and the history alone", async () => {
    kept.set(STORED_SESSION, FIVE);
    const length = history.length;
    await show();
    expect(opened()).toBe(`${FIVE} live`);
    expect(pressed()).toEqual(["o/r#5"]);
    expect([location.search, history.length, history.state]).toEqual(["", length, null]);
    // Made narrow, it closes with Back, and stays closed.
    window_.resize(360);
    await back();
    expect([location.search, history.length, history.state]).toEqual(["", length, null]);
    window_.resize(1280);
    await readAgain({ sessions: SESSIONS });
    expect(opened()).toBeUndefined();
    cleanup();

    window_.resize(720);
    await show();
    expect(opened()).toBeUndefined();
  });

  it("shows the list after the browser's Back from a choice made over the remembered session", async () => {
    kept.set(STORED_SESSION, FIVE);
    await show();
    fireEvent.click(list().getByRole("button", { name: /^Daily triage/ }));
    expect(opened()).toBe(`${TRIAGE} live`);
    act(() => history.back());
    await vi.waitFor(() => expect(opened()).toBeUndefined());
    expect(pressed()).toEqual([]);
  });

  it("decides nothing on a first answer with an error", async () => {
    kept.set(STORED_SESSION, FIVE);
    answer = { sessions: [], error: "no tmux" };
    await show();
    expect(opened()).toBeUndefined();
    await readAgain({ sessions: SESSIONS });
    expect(opened()).toBe(`${FIVE} live`);
  });

  it("keeps the open session when it ends and when it leaves the list", async () => {
    await show();
    fireEvent.click(list().getByRole("button", { name: /^o\/r#5/ }));
    const terminal = screen.getByTestId("terminal");
    await readAgain({ sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, state: "exited" } : s)) });
    expect(pane().getByText(/^Ended/)).toBeTruthy();
    await readAgain({ sessions: SESSIONS.filter((s) => s.name !== FIVE) });
    expect(screen.getByTestId("terminal")).toBe(terminal);
    expect(terminal.title).toBe(FIVE);
    expect(pane().getByRole("heading", { level: 2 }).textContent).toBe(FIVE);
    expect(pane().getByText("not listed")).toBeTruthy();
    expect(more()).toEqual(["Copy terminal command"]);
  });

  it("says in the header what the session is and does, its whole detail as text, and links only to https", async () => {
    const detail = `<img src=x> ${"a long question ".repeat(20)}end`;
    const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    answer = { sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, startedAt, title: "Fix it", activity: { state: "stalled", detail } } : s)) };
    await show();
    fireEvent.click(list().getByRole("button", { name: /^Fix it/ }));
    expect(pane().getByRole("heading", { level: 2 }).textContent).toBe("Fix it");
    expect(document.querySelector(".session-head-text > .muted")?.textContent).toBe("Stalled, o/r#1, started 5 minutes ago");
    expect(document.querySelector(".session-detail")?.textContent).toBe(detail);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".session-head")?.textContent).not.toContain(FIVE);
    const outside = () => pane().queryAllByRole("link").map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")]);
    expect(outside()).toEqual([
      ["Ticket on GitHub (opens in a new tab)", "https://github.com/o/r/issues/5", "_blank", "noopener noreferrer"],
      ["Pull request (opens in a new tab)", "https://github.com/o/r/pull/15", "_blank", "noopener noreferrer"],
    ]);
    for (const name of ["Ticket on GitHub (opens in a new tab)", "Pull request (opens in a new tab)"]) expect(pane().getByRole("link", { name })).toBeTruthy();
    const bad = [{ kind: "track", label: "x", href: "javascript:alert(1)" }];
    const good = [{ kind: "track", label: "x", href: "https://github.com/o/r/issues/1" }];
    for (const [related, names] of [[bad, []], [good, ["Track on GitHub (opens in a new tab)"]]] as const) {
      await readAgain({ sessions: SESSIONS.map((s) => (s.role === "manager" ? { ...s, related } : s)) });
      fireEvent.click(list().getByRole("button", { name: /^Manager/ }));
      expect(outside().map(([text]) => text)).toEqual(names);
    }
    const issue = "https://linear.app/example/issue/APP-5";
    await readAgain({ sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, ref: "linear:example:o/r:APP-5", title: "In Linear", related: [{ kind: "ticket", label: "APP-5", href: issue }] } : s)) });
    fireEvent.click(list().getByRole("button", { name: /^In Linear/ }));
    expect(outside()).toEqual([["Ticket on Linear (opens in a new tab)", issue, "_blank", "noopener noreferrer"]]);
  });

  it("says in the header what the session started with and which helpers it ran, as text, and nothing when neither is known", async () => {
    const lines = () => [...document.querySelectorAll(".session-head-text > .muted")].slice(1).map((line) => line.textContent);
    const withFields = (fields: Partial<SessionRow>) => ({ sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, ...fields } : s)) });
    await show();
    fireEvent.click(list().getByRole("button", { name: /^o\/r#5/ }));
    expect(lines()).toEqual([]);
    const html = "<img src=x>";
    for (const [fields, wanted] of [
      [{ launchedWith: { runtime: "codex", model: "gpt-6.3", effort: "high" } }, ["codex, gpt-6.3, high effort"]],
      [{ launchedWith: { runtime: "codex", model: null, effort: null } }, ["codex, default model"]],
      [{ launchedWith: { runtime: "codex" } }, ["codex"]],
      [{ helpers: [] }, []],
      [
        { launchedWith: { runtime: "claude-code", model: "opus", effort: null }, helpers: [{ helper: "klyro-brief-reviewer", runtime: "codex", runs: 3 }, { helper: "klyro-premise-checker", runtime: "claude-code", runs: 1 }] },
        ["claude-code, opus", "Helpers: klyro-brief-reviewer on codex (3), klyro-premise-checker on claude-code (1)"],
      ],
      [{ launchedWith: { runtime: html, model: html, effort: html }, helpers: [{ helper: html, runtime: html, runs: 1 }] }, [`${html}, ${html}, ${html} effort`, `Helpers: ${html} on ${html} (1)`]],
    ] as const) {
      await readAgain(withFields(fields));
      expect(lines()).toEqual(wanted);
      expect(list().queryByText(/codex|claude-code|Helpers/)).toBeNull();
    }
    expect(document.querySelector("img")).toBeNull();
  });

  it.each([1280, 720])("offers Stop session for every session, and in More what its state allows, each with its dialog and command, at %ipx", async (width) => {
    window_.resize(width);
    // As over Tailscale with remote.full on, where More has every item.
    render(
      <ActionHost remote full>
        <SessionsWorkspace remote={false} />
      </ActionHost>,
    );
    await flush();
    fireEvent.click(list().getByRole("button", { name: /^o\/r#5/ }));
    fireEvent.click(pane().getByRole("button", { name: "Stop session" }));
    const stop = screen.getByRole("dialog");
    expect(within(stop).getAllByRole("checkbox")).toHaveLength(2);
    expect(stop.textContent).toContain(`klyro session stop ${FIVE}`);
    expect(within(stop).getByRole("button", { name: "Stop session" })).toBeTruthy();
    fireEvent.click(within(stop).getByRole("button", { name: "Cancel" }));

    expect(more()).toEqual(ALL);
    for (const [item, title, command] of [
      ["Send a message", `Send a message to ${FIVE}`, undefined],
      ["Choose an option", `Choose an option in ${FIVE}`, `klyro session choose ${FIVE} 1`],
      ["Show the last lines", `The last lines of ${FIVE}`, `klyro session peek ${FIVE} --lines 40`],
    ] as const) {
      if (screen.queryByRole("menu") === null) more();
      fireEvent.click(screen.getByRole("menuitem", { name: item }));
      await flush();
      const dialog = screen.getByRole("dialog", { name: title });
      if (item === "Send a message") fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "hi" } });
      expect(dialog.textContent).toContain(command ?? `klyro session send ${FIVE}`);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
    }

    for (const [state, items] of [["exited", ["Show the last lines", "Copy terminal command"]], ["gone", ["Copy terminal command"]]] as const) {
      await readAgain({ sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, state } : s)) });
      expect(pane().getByRole("button", { name: "Stop session" })).toBeTruthy();
      expect(more()).toEqual(items);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
  });

  it("leaves the last lines out of More on localhost while the live terminal shows them, and says what each item does", async () => {
    await show();
    fireEvent.click(list().getByRole("button", { name: /^o\/r#5/ }));
    for (const [change, items] of [
      [{}, ["Send a message", "Choose an option", "Copy terminal command"]],
      [{ state: "exited" }, ["Show the last lines", "Copy terminal command"]],
      [{ state: "gone" }, ["Copy terminal command"]],
      // tmux still has it, but its program ended.
      [{ activity: { state: "exited" } }, ALL],
    ] as const) {
      await readAgain({ sessions: SESSIONS.map((s) => (s.name === FIVE ? { ...s, ...change } : s)) });
      expect(more()).toEqual(items);
      if (items !== ALL) fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    expect(screen.getAllByRole("menuitem").map((item) => document.getElementById(item.getAttribute("aria-describedby") ?? "")?.textContent)).toEqual([
      "The end of its screen, as plain text.",
      "Several lines, typed into the session and submitted.",
      "Answers a numbered menu on its screen.",
      "Copies the command that opens this session in a terminal on Klyro's machine.",
    ]);
  });

  it("shows the read-only screen over Tailscale, with no Search terminal, no Stop session and only the copy in More", async () => {
    await show(true);
    fireEvent.click(list().getByRole("button", { name: /^o\/r#5/ }));
    await flush();
    const plain = screen.getByRole("region", { name: "Screen of o/r#5 (o/r#1)" });
    expect(plain.textContent).toBe("$ plain screen\n");
    expect(plain.tabIndex).toBe(0);
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/^Read-only over Tailscale/);
    expect(pane().queryByRole("button", { name: "Search terminal" })).toBeNull();
    expect(pane().queryByRole("button", { name: "Stop session" })).toBeNull();
    expect(more()).toEqual(["Copy terminal command"]);
  });
});
