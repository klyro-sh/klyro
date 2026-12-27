// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { act, cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRow } from "../../../../src/web/shared";
import { ActionHost } from "../../action-dialog";
import { ToastHost } from "../../components";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { flush, stubStorage } from "../../test-passkey";
import { SessionsWorkspace } from "./SessionsWorkspace";
import { made } from "./test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./test-xterm")).addonWebLinks);

const row = (name: string, state = "running"): SessionRow => ({ name, role: "worker", ref: `o/r#${name.slice(1)}`, state, startedAt: "2026-12-10T10:00:00Z", attach: `klyro session attach ${name}` });
const ROWS = [row("w5"), row("w6")];
const SEND = "POST /api/sessions/send";
const SENT = { command: "klyro session send w5 x", text: "Sent to w5." };
const NO_ANSWER = "No answer from Klyro. The message may have been sent: look at the terminal before you send it again.";

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: (event: { code: number }) => void;
  constructor() {
    sockets.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {}
}

let sockets: FakeSocket[];
let calls: Call[];
let routes: Record<string, unknown>;
let kept: Map<string, string>;

/** The window's width, and what listens for its changes: one set, shared by every object `matchMedia` gives. */
let windowWidth: number;
let widthListeners: Set<() => void>;

function stubWidth(width: number) {
  windowWidth = width;
  widthListeners = new Set();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return windowWidth <= Number(/max-width: (\d+)px/.exec(query)?.[1] ?? 0);
    },
    addEventListener: (_type: string, listener: () => void) => void widthListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => void widthListeners.delete(listener),
  }));
}
function resizeTo(width: number) {
  act(() => {
    windowWidth = width;
    for (const listener of [...widthListeners]) listener();
  });
}

beforeEach(() => {
  made.length = 0;
  sockets = [];
  calls = [];
  routes = { "GET /api/sessions": { sessions: ROWS }, "GET /api/tracks/names": { names: [] }, [SEND]: SENT };
  kept = stubStorage();
  stubWidth(360);
  vi.stubGlobal("WebSocket", FakeSocket);
  stubFetch(
    () => routes,
    () => calls,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "visualViewport");
});

async function open({ host = false, readOnly = false } = {}) {
  at("/sessions?session=w5");
  render(
    <ToastHost>
      <ActionHost remote={host}>
        <SessionsWorkspace remote={readOnly} />
      </ActionHost>
    </ToastHost>,
  );
  await flush();
}
async function listAgain(next: unknown) {
  routes["GET /api/sessions"] = next;
  // The page reads again as its tab shows.
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await flush();
}
const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Write to this session" });
const field = () => screen.queryByRole("textbox", { name: "Write to this session" });
const sendButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
const keys = () => screen.queryByRole("group", { name: "Keys for this session" });
const key = (name: string) => within(keys() as HTMLElement).getByRole<HTMLButtonElement>("button", { name });
const form = () => input().closest("form") as HTMLFormElement;
const status = () => form().querySelector('[role="status"]')?.textContent;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const posts = () => calls.filter((c) => c.path === "/api/sessions/send").map((c) => c.body);
/** A send whose answer waits until `answer` is called. */
function held() {
  let answer: (value: unknown) => void = () => {};
  routes[SEND] = () => new Promise((resolve) => (answer = resolve));
  return { answer: async (value: unknown) => (answer(value), await flush()) };
}
const live = () => act(() => sockets.at(-1)?.onmessage?.({ data: new Uint8Array([65]).buffer }));

describe("the field under the terminal", () => {
  it.each([
    ["Enter", () => fireEvent.submit(form())],
    ["Send", () => fireEvent.click(sendButton())],
  ])("posts the text once with %s, with no dialog, says Sent and empties", async (_name, press) => {
    await open();
    expect(sendButton().type).toBe("submit");
    type("go on");
    press();
    await flush();
    expect(posts()).toEqual([{ session: "w5", text: "go on" }]);
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect([input().value, status()]).toEqual(["", "Sent"]);
    type("n");
    expect(status()).toBe("");
  });

  it("sends nothing more while a message is on its way, and keeps a text changed meanwhile", async () => {
    const send = held();
    await open();
    type("one");
    fireEvent.submit(form());
    fireEvent.submit(form());
    await flush();
    expect(sendButton().disabled).toBe(true);
    expect(input().disabled).toBe(false);
    fireEvent.submit(form());
    type("two");
    fireEvent.submit(form());
    await send.answer(SENT);
    expect(posts()).toEqual([{ session: "w5", text: "one" }]);
    expect([input().value, status(), sendButton().disabled]).toEqual(["two", "Sent", false]);
  });

  it("posts neither a blank text nor one over 4000 characters, which it does not cut", async () => {
    await open();
    for (const text of ["", "   "]) {
      type(text);
      fireEvent.submit(form());
    }
    type("x".repeat(4001));
    fireEvent.submit(form());
    await flush();
    expect(posts()).toEqual([]);
    expect(input().value).toHaveLength(4001);
    expect([sendButton().disabled, status()]).toEqual([true, "Too long: at most 4000 characters."]);
    type("x".repeat(4000));
    expect([sendButton().disabled, status()]).toEqual([false, ""]);
    fireEvent.submit(form());
    await flush();
    expect(posts()).toHaveLength(1);
  });

  it("keeps the text on a refusal and shows the server's reason as text", async () => {
    routes[SEND] = fail(409, "w5 has <img src=x> typed");
    await open();
    type("go on");
    fireEvent.submit(form());
    await flush();
    expect([input().value, status()]).toEqual(["go on", "w5 has <img src=x> typed"]);
    expect(document.querySelector("img")).toBeNull();
  });

  it.each<[string, () => Promise<Response>]>([
    ["a network error", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a proxy's error page", async () => new Response("<h1>Bad gateway</h1>", { status: 502 })],
    ["a success that is not Klyro's", async () => new Response("<h1>Hello</h1>", { status: 200 })],
  ])("keeps the text on %s and says the message may have been sent", async (_name, answer) => {
    await open();
    const rest = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => (path === "/api/sessions/send" ? answer() : rest(path, init)));
    type("go on");
    fireEvent.submit(form());
    await flush();
    expect([input().value, status()]).toEqual(["go on", NO_ANSWER]);
  });

  it("keeps the focus in the input when Send is pressed, also while it is disabled", async () => {
    held();
    await open();
    input().focus();
    type("go on");
    const pressed = createEvent.mouseDown(sendButton());
    fireEvent(sendButton(), pressed);
    expect(pressed.defaultPrevented).toBe(true);
    fireEvent.click(sendButton());
    await flush();
    // terminal.css lets a press on the disabled button through to its row.
    const again = createEvent.mouseDown(sendButton().parentElement as HTMLElement);
    fireEvent(sendButton().parentElement as HTMLElement, again);
    expect(again.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
    const own = createEvent.mouseDown(input());
    fireEvent(input(), own);
    expect(own.defaultPrevented).toBe(false);
  });

  it("stays with its text through an answer with an error, and goes once a good one says the session ended or left", async () => {
    for (const after of [[row("w5", "exited"), row("w6")], [row("w5", "gone")], [row("w6")]]) {
      routes["GET /api/sessions"] = { sessions: ROWS };
      await open();
      type("half a");
      await listAgain({ sessions: [], error: "no tmux" });
      expect(input().value).toBe("half a");
      expect(keys()).toBeTruthy();
      await listAgain({ sessions: after });
      expect([field(), keys()]).toEqual([null, null]);
      await listAgain({ sessions: [], error: "no tmux" });
      expect(field()).toBeNull();
      cleanup();
    }
  });

  it("is empty for another session, and leaves the text nowhere in the browser", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method));
    routes[SEND] = fail(409, "busy");
    await open();
    type("hunter2");
    fireEvent.submit(form());
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /^o\/r#6/ }));
    await flush();
    expect(input().value).toBe("");
    expect(JSON.stringify([...kept])).not.toContain("hunter2");
    expect(location.href).not.toContain("hunter2");
    expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain("hunter2");
    expect(input().autocomplete).toBe("off");
    expect(input().name).toBe("");
  });

  it("shows with the keys only where the owner may write", async () => {
    await open();
    expect([field() !== null, keys() !== null]).toEqual([true, true]);
    cleanup();
    // Over Tailscale with `remote.full` off: canAct is false, and the screen is read-only.
    await open({ host: true });
    expect([field(), keys()]).toEqual([null, null]);
    cleanup();
    await open({ readOnly: true });
    expect([field(), keys()]).toEqual([null, null]);
    cleanup();
    routes["GET /api/sessions"] = { sessions: [row("w5", "exited")] };
    await open();
    expect([field(), keys()]).toEqual([null, null]);
    cleanup();
    routes["GET /api/sessions"] = { sessions: ROWS };
    for (const width of [721, 1280]) {
      stubWidth(width);
      await open();
      expect([field(), screen.queryByRole("button", { name: "Send" }), keys()]).toEqual([null, null, null]);
      cleanup();
    }
    stubWidth(720);
    await open();
    expect([field(), screen.queryByRole("button", { name: "Send" }), keys()]).not.toContain(null);
  });
});

describe("the field while the window changes its width", () => {
  const toasts = () => [...document.querySelectorAll(".k-toast")].map((toast) => [toast.textContent, toast.classList.contains("k-toast-bad")]);

  beforeEach(() => stubWidth(720));

  it("has its text again after the window was wide, and leaves it nowhere in the browser", async () => {
    await open();
    type("hunter2");
    resizeTo(1280);
    expect(field()).toBeNull();
    expect(JSON.stringify([...kept])).not.toContain("hunter2");
    expect(location.href).not.toContain("hunter2");
    resizeTo(720);
    expect(input().value).toBe("hunter2");
    expect(JSON.stringify([...kept])).not.toContain("hunter2");
    expect(location.href).not.toContain("hunter2");
  });

  it("is empty for a session opened while the window was wide", async () => {
    await open();
    type("for w5");
    resizeTo(1280);
    fireEvent.click(screen.getByRole("button", { name: /^o\/r#6/ }));
    await flush();
    resizeTo(720);
    expect(input().value).toBe("");
  });

  it.each([720, 1280])("is empty once the session could not be written to for a while, at %ipx", async (width) => {
    await open();
    type("half a");
    resizeTo(width);
    await listAgain({ sessions: [row("w5", "exited"), row("w6")] });
    await listAgain({ sessions: ROWS });
    resizeTo(720);
    expect([input().value, status()]).toEqual(["", ""]);
  });

  it.each([
    ["empties after the answer", undefined, ""],
    ["keeps a text changed meanwhile", "two", "two"],
  ])("sends nothing more while a message is on its way, and %s", async (_name, changed, left) => {
    const send = held();
    await open();
    type("one");
    fireEvent.submit(form());
    resizeTo(1280);
    resizeTo(720);
    expect([input().value, sendButton().disabled]).toEqual(["one", true]);
    fireEvent.submit(form());
    if (changed !== undefined) type(changed);
    fireEvent.submit(form());
    await send.answer(SENT);
    expect(posts()).toEqual([{ session: "w5", text: "one" }]);
    expect([input().value, status(), sendButton().disabled]).toEqual([left, "Sent", false]);
    expect(toasts()).toEqual([]);
  });

  it("is empty after a message that was sent while the window was wide", async () => {
    const send = held();
    await open();
    type("one");
    fireEvent.submit(form());
    resizeTo(1280);
    await send.answer(SENT);
    expect(toasts()).toEqual([]);
    resizeTo(720);
    expect([input().value, status()]).toEqual(["", "Sent"]);
    expect(posts()).toHaveLength(1);
  });

  it.each<[string, () => Response | Promise<never>, string]>([
    ["a refusal", () => new Response(JSON.stringify({ error: "w5 has a line typed" }), { status: 409 }), "w5 has a line typed"],
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch")), NO_ANSWER],
  ])("says %s that comes while the window is wide in a toast, and under the field once it is back", async (_name, answer, why) => {
    let release = () => {};
    const waits = new Promise<void>((resolve) => (release = resolve));
    await open();
    const rest = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => (path === "/api/sessions/send" ? waits.then(answer) : rest(path, init)));
    type("go on");
    fireEvent.submit(form());
    resizeTo(1280);
    release();
    await flush();
    expect(toasts()).toEqual([[expect.stringContaining(why), true]]);
    resizeTo(720);
    expect([input().value, status(), sendButton().disabled]).toEqual(["go on", why, false]);
  });

  it("keeps the answer to a dropped message out of the field, and says its failure in a toast", async () => {
    const send = held();
    await open();
    type("one");
    fireEvent.submit(form());
    await listAgain({ sessions: [row("w5", "exited"), row("w6")] });
    await listAgain({ sessions: ROWS });
    type("two");
    await send.answer("not Klyro's");
    expect([input().value, status(), sendButton().disabled]).toEqual(["two", "", false]);
    expect(toasts()).toEqual([[expect.stringContaining(NO_ANSWER), true]]);
  });

  it("says in a toast that a message failed after another session opened, and leaves that one's field alone", async () => {
    const send = held();
    await open();
    type("for w5");
    fireEvent.submit(form());
    fireEvent.click(screen.getByRole("button", { name: /^o\/r#6/ }));
    await flush();
    await send.answer("not Klyro's");
    expect(toasts()).toEqual([[expect.stringContaining(NO_ANSWER), true]]);
    expect([input().value, status(), sendButton().disabled]).toEqual(["", "", false]);
  });

  it("does not give the terminal the focus when it goes away", async () => {
    await open();
    live();
    input().focus();
    expect(document.activeElement).toBe(input());
    resizeTo(1280);
    expect(field()).toBeNull();
    expect(document.querySelector(".terminal")?.contains(document.activeElement)).toBe(false);
    expect(document.querySelector(".terminal-status")?.textContent).toMatch(/^Click the terminal/);
  });
});

describe("the keys under the terminal", () => {
  const binary = () => (sockets.at(-1)?.sent ?? []).filter((d) => d instanceof Uint8Array).map((d) => [...(d as Uint8Array)]);
  const NAMES = ["Esc", "Ctrl C", "Up", "Down", "Enter"];

  it("sends exactly each key's bytes over the open stream, in both cursor modes, and moves no focus", async () => {
    await open();
    live();
    input().focus();
    const press = (name: string) => {
      const down = createEvent.mouseDown(key(name));
      fireEvent(key(name), down);
      expect(down.defaultPrevented).toBe(true);
      fireEvent.click(key(name));
    };
    NAMES.forEach(press);
    const term = made[0];
    if (term === undefined) throw new Error("no terminal");
    term.modes.applicationCursorKeysMode = true;
    NAMES.forEach(press);
    expect(binary()).toEqual([[0x1b], [0x03], [0x1b, 0x5b, 0x41], [0x1b, 0x5b, 0x42], [0x0d], [0x1b], [0x03], [0x1b, 0x4f, 0x41], [0x1b, 0x4f, 0x42], [0x0d]]);
    expect(document.activeElement).toBe(input());
    expect(posts()).toEqual([]);
  });

  it("is disabled before the first screen and while reconnecting, and sends nothing pressed then", async () => {
    await open();
    const pressAll = () => {
      for (const name of NAMES) {
        expect(key(name).disabled).toBe(true);
        fireEvent.click(key(name));
      }
    };
    pressAll();
    live();
    expect(key("Esc").disabled).toBe(false);
    vi.useFakeTimers();
    act(() => sockets[0]?.onclose?.({ code: 1011 }));
    pressAll();
    act(() => void vi.advanceTimersByTime(1_000));
    expect(sockets).toHaveLength(2);
    pressAll();
    live();
    expect(sockets.map((s) => s.sent.filter((d) => d instanceof Uint8Array))).toEqual([[], []]);
    fireEvent.click(key("Enter"));
    expect(binary()).toEqual([[0x0d]]);
  });
});

describe("the field above the on-screen keyboard", () => {
  /** A visual viewport 300px high, with the field's last line ending at `bottom`. */
  async function shown(bottom: number, scale = 1, offsetTop = 0) {
    const view = Object.assign(new EventTarget(), { height: 300, offsetTop, scale });
    Object.defineProperty(window, "visualViewport", { value: view, configurable: true });
    const scrollBy = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    await open();
    vi.spyOn(form().querySelector('[role="status"]') as HTMLElement, "getBoundingClientRect").mockReturnValue({ bottom } as DOMRect);
    return { scrollBy, resize: () => act(() => void view.dispatchEvent(new Event("resize"))) };
  }

  it("scrolls by what the keyboard hides, on focus and on each resize", async () => {
    const { scrollBy, resize } = await shown(500);
    act(() => input().focus());
    expect(scrollBy.mock.calls).toEqual([[0, 200]]);
    resize();
    expect(scrollBy.mock.calls).toEqual([[0, 200], [0, 200]]);
    act(() => input().blur());
    resize();
    expect(scrollBy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["it already shows", 250, 1, 0],
    ["the page is zoomed", 500, 2, 0],
    ["the viewport has moved down to it", 500, 1, 200],
  ])("does not scroll when %s", async (_name, bottom, scale, offsetTop) => {
    const { scrollBy, resize } = await shown(bottom, scale, offsetTop);
    act(() => input().focus());
    resize();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("does not scroll without the focus, and works without a visual viewport", async () => {
    const { scrollBy, resize } = await shown(500);
    resize();
    expect(scrollBy).not.toHaveBeenCalled();
    cleanup();
    Object.defineProperty(window, "visualViewport", { value: undefined, configurable: true });
    await open();
    act(() => input().focus());
    expect(scrollBy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
  });
});
