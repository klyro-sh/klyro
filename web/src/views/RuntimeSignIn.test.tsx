// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/runtime-sign-in?runtime=codex"}
// The page that signs in to a runtime, in the whole app: what starts a sign-in, what it sends, and what it says came of it.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeStatus } from "../../../src/web/shared-runtime-status";
import { App } from "../App";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../test-passkey";
import { configView } from "./settings/test-defaults";
import { FakeSocket, socket, sockets } from "./terminal/test-socket";
import { made } from "./terminal/test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./terminal/test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./terminal/test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./terminal/test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./terminal/test-xterm")).addonWebLinks);

configure({ asyncUtilTimeout: 10_000 });

const PATH = "/api/admin/runtimes";
const START = "/api/admin/runtime-sign-in";
const RUNS = ["a1".repeat(32), "b2".repeat(32)] as const;
const SENTENCE = "This signs you in to Codex CLI.";

let routes: Record<string, unknown>;
let calls: Call[];
let row: RuntimeStatus;
let stored: Map<string, string>;
let prompt: ReturnType<typeof stubPasskey>["get"];

beforeEach(() => {
  made.length = 0;
  sockets.length = 0;
  calls = [];
  row = { id: "codex", kind: "codex", displayName: "Codex CLI", program: "codex", version: "0.180.0", used: true, state: "signed-out", sentence: "signed out", signIn: "no", sessions: { signIn: "no", used: true } };
  let started = 0;
  routes = {
    [`GET ${PATH}`]: () => ({ runtimes: [row] }),
    [`GET ${PATH}?refresh=1`]: () => ({ runtimes: [row] }),
    "GET /api/admin/config": { ...configView({}), passkey: true },
    "POST /api/admin/sign": { challenge: "abc" },
    [`POST ${START}`]: () => ({ run: RUNS[started++], command: "klyro runtime sign-in codex", sentence: SENTENCE }),
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  stored = stubStorage();
  prompt = stubPasskey().get;
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  removePasskey();
});

const main = () => within(screen.getByRole("main"));
const button = () => main().queryByRole("button", { name: "Sign in" });
const pressIt = () => act(async () => void fireEvent.click(button() ?? expect.fail("no Sign in button")));
const posts = (path?: string) => calls.filter((c) => c.body !== undefined && (path === undefined || c.path === path));
const refreshes = () => calls.filter((c) => c.path === `${PATH}?refresh=1`).length;
const line = () => document.querySelector<HTMLElement>(".runtime-sign-in > .status");
const said = (text: string) => waitFor(() => expect(line()?.textContent).toBe(text));

async function open(query = "runtime=codex") {
  at(`/runtime-sign-in?${query}`);
  render(<App />);
  await waitFor(() => expect(line()).not.toBeNull());
}
/** Presses "Sign in" and lets the terminal's first output come. */
async function start(n = 0) {
  await pressIt();
  await waitFor(() => expect(sockets).toHaveLength(n + 1));
  act(() => socket(n).opened());
  act(() => socket(n).screen());
}
async function end(message: string, code = 1000, n = 0) {
  await act(async () => {
    socket(n).text(message);
    socket(n).closed(code);
  });
}
/** Clicks a link and says whether the page took the click over. */
function takenOver(link: HTMLElement): boolean {
  let taken = false;
  const stop = (e: Event) => {
    taken = e.defaultPrevented;
    e.preventDefault();
  };
  document.addEventListener("click", stop);
  fireEvent.click(link);
  document.removeEventListener("click", stop);
  return taken;
}

describe("the page's address", () => {
  it("shows the page with Settings marked, and leaves each navigation link to the browser", async () => {
    await open();
    expect(main().getByRole("heading", { level: 1 }).textContent).toBe("Sign in to a runtime");
    expect(document.title).toContain("Sign in to a runtime · Klyro");
    const nav = within(screen.getByRole("navigation", { name: "Views" }));
    expect(nav.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    for (const name of ["Inbox", "Settings", "Sessions"]) expect(takenOver(nav.getByRole("link", { name })), name).toBe(false);
  });

  it("shows the Inbox without a runtime, which a link leaves as a page too, since the page has the looser policy", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    at("/runtime-sign-in");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeTruthy();
    expect(document.querySelector(".runtime-sign-in")).toBeNull();
    expect(takenOver(within(screen.getByRole("navigation", { name: "Views" })).getByRole("link", { name: "Memory" }))).toBe(false);
  });
});

describe("before a sign-in", () => {
  it("starts nothing by itself, and shows which sign-in it is", async () => {
    await open();
    await flush();
    expect(posts()).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    expect(sockets).toEqual([]);
    for (const text of ["your own sign-in", "not signed in", "klyro runtime sign-in codex"]) expect(main().getByText(text), text).toBeTruthy();
    expect(main().getByRole("link", { name: "Back to the runtime in Settings" }).getAttribute("href")).toBe("/settings?setting=runtimes.codex.command");
    expect(button()).not.toBeNull();
  });

  it("copies the command, and says so when it cannot", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await open("runtime=codex&sessions=1");
    const copy = () => act(async () => void fireEvent.click(main().getByRole("button", { name: "Copy klyro runtime sign-in codex --sessions" })));
    await copy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("klyro runtime sign-in codex --sessions");
    expect(await screen.findByText("Copied")).toBeTruthy();
    writeText.mockRejectedValue(new Error("refused"));
    await copy();
    expect(await screen.findByText("Could not copy")).toBeTruthy();
  });

  it.each<[string, string, Partial<RuntimeStatus>, boolean, string]>([
    ["a runtime with no sign-in", "runtime=codex", { signIn: "none" }, true, "Codex CLI has no sign-in, so there is nothing to do here."],
    ["sessions with no sign-in of their own", "runtime=codex&sessions=1", { sessions: undefined as never }, true, "Klyro's sessions have no sign-in of their own on Codex CLI: they use yours."],
    ["a missing program", "runtime=codex", { state: "missing", installHint: "install <b>it</b>" }, true, "Klyro did not find the program of Codex CLI. To get it: install <b>it</b>"],
    ["a Mac with no passkey", "runtime=codex", {}, false, "Signing in here needs your passkey, and this Mac has none: register one under Access in Settings, or run the command above in a terminal."],
  ])("offers no button for %s, and says why", async (_, query, more, passkey, text) => {
    row = { ...row, ...more };
    routes["GET /api/admin/config"] = { ...configView({}), passkey };
    await open(query);
    expect([...document.querySelectorAll(".runtime-sign-in > p")].map((p) => p.textContent)).toContain(text);
    expect(button()).toBeNull();
    if (!passkey) expect(main().getByRole("link", { name: "register one under Access in Settings" }).getAttribute("href")).toBe("/settings?section=access");
    if (more.signIn === "none") expect(main().getByRole("link", { name: "Back to the runtime in Settings" }).getAttribute("href")).toBe("/settings?section=safety");
  });

  it.each(["nope", "--help", "<img src=x onerror=alert(1)>", "codex; rm -rf ~", "__proto__"])("shows an id no row has as text alone, and never sends it: %s", async (id) => {
    await open(`runtime=${encodeURIComponent(id)}`);
    expect(main().getByText(id).tagName).toBe("CODE");
    expect(line()?.parentElement?.textContent).toContain(`No runtime with the id ${id} is configured.`);
    expect(document.querySelector(".runtime-sign-in img")).toBeNull();
    expect(main().queryAllByRole("button")).toEqual([]);
    expect(main().queryAllByRole("link")).toEqual([]);
    expect(document.body.textContent).not.toContain("klyro runtime sign-in");
    expect(calls.filter((c) => c.path.includes(encodeURIComponent(id)) || JSON.stringify(c.body ?? "").includes(id))).toEqual([]);
  });

  it.each([`GET ${PATH}`, "GET /api/admin/config"])("shows a read that failed, and reads again: %s", async (key) => {
    const works = routes[key];
    routes[key] = fail(500, "no answer");
    at("/runtime-sign-in?runtime=codex");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("no answer");
    expect(button()).toBeNull();
    routes[key] = works;
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    await waitFor(() => expect(button()).not.toBeNull());
  });
});

describe("Sign in", () => {
  it("signs exactly this sign-in, sends it and nothing else, and opens its one socket", async () => {
    await open("runtime=codex&sessions=1");
    await start();
    expect(posts()).toEqual([
      expect.objectContaining({ path: "/api/admin/sign", body: { action: { kind: "admin", action: { id: "runtime-sign-in", runtime: "codex", sessions: true } } } }),
      expect.objectContaining({ path: START, body: { runtime: "codex", sessions: true, assertion: { id: "fake-assertion" } } }),
    ]);
    expect(sockets.map((s) => s.url)).toEqual([`ws://localhost:6767/api/v1/admin/runtime-sign-in/${RUNS[0]}/terminal`]);
    expect(main().getByText(`${SENTENCE} Leaving this page ends the sign-in.`)).toBeTruthy();
    expect(main().getByRole("region", { name: "Terminal of the sign-in of Klyro's Codex CLI sessions" })).toBeTruthy();
    expect(button()).toBeNull();
  });

  it("asks for one signature on two quick presses, and is busy until the answer", async () => {
    let answer: (value: unknown) => void = () => {};
    routes[`POST ${START}`] = () => new Promise((resolve) => (answer = resolve));
    await open();
    const pressed = button() ?? expect.fail("no button");
    await act(async () => {
      pressed.click();
      pressed.click();
    });
    await waitFor(() => expect(posts(START)).toHaveLength(1));
    expect([button()?.getAttribute("aria-busy"), prompt.mock.calls.length, posts("/api/admin/sign").length]).toEqual(["true", 1, 1]);
    await act(async () => answer({ run: RUNS[0], command: "c", sentence: SENTENCE }));
    expect([posts(START).length, sockets.length]).toEqual([1, 1]);
  });

  it.each<[string, () => void, string]>([
    ["a dismissed prompt", () => prompt.mockRejectedValue(dismissed()), "Not started: The operation either timed out or was not allowed."],
    ["a challenge that failed", () => void (routes["POST /api/admin/sign"] = fail(500, "broken")), "Not started: broken"],
    ["a refusal", () => void (routes[`POST ${START}`] = fail(409, "a sign-in of codex is already open")), "Not started: a sign-in of codex is already open"],
    ["a server error", () => void (routes[`POST ${START}`] = fail(500, "broken")), "It is not clear whether the sign-in started: broken"],
    ["no answer", () => void (routes[`POST ${START}`] = () => Promise.reject(new Error("Failed to fetch"))), "It is not clear whether the sign-in started: Failed to fetch"],
    ["an answer without a run", () => void (routes[`POST ${START}`] = {}), "It is not clear whether the sign-in started: the answer was not Klyro's"],
  ])("says what is known after %s, opens no socket and stays", async (_, given, text) => {
    given();
    await open();
    await pressIt();
    await said(text);
    expect(sockets).toEqual([]);
    expect(button()?.hasAttribute("disabled")).toBe(false);
  });

  it("puts the run in no text, link, address or storage", async () => {
    await open();
    await start();
    expect(document.documentElement.outerHTML).not.toContain(RUNS[0]);
    expect(location.href + JSON.stringify(history.state)).not.toContain(RUNS[0]);
    await end('{"ended":0}');
    await waitFor(() => expect(button()?.hasAttribute("disabled")).toBe(false));
    expect(document.documentElement.outerHTML).not.toContain(RUNS[0]);
    expect(JSON.stringify([...stored]) + JSON.stringify({ ...sessionStorage })).not.toContain(RUNS[0]);
  });
});

describe("the end of a sign-in", () => {
  it.each<[string, RuntimeStatus["signIn"], string]>([
    ['{"ended":0}', "yes", "Signed in."],
    ['{"ended":0}', "no", "Not signed in: the program ended with code 0."],
    ['{"ended":1}', "no", "Not signed in: the program ended with code 1."],
    ['{"ended":1}', "yes", "You are signed in, but the program ended with code 1."],
    ['{"ended":null}', "no", "Not signed in: the program was stopped."],
    ['{"ended":null}', "yes", "You are signed in, but the program was stopped."],
    ['{"ended":0}', "unknown", "Klyro could not tell whether you are signed in."],
  ])("says after %s with %s what came of it, from one new check", async (message, signIn, text) => {
    await open();
    await start();
    expect(document.activeElement).toBe(made[0]?.textarea);
    row = { ...row, signIn };
    await end(message);
    expect(document.activeElement).toBe(line());
    await said(text);
    expect([refreshes(), sockets.length, button() !== null, main().queryByRole("button", { name: "Check again" })]).toEqual([1, 1, true, null]);
    // The terminal keeps its last screen.
    expect(made[0]?.textarea.isConnected).toBe(true);
    expect(main().getByText("The terminal is closed.")).toBeTruthy();
  });

  it("goes by the sessions' sign-in for the sessions", async () => {
    await open("runtime=codex&sessions=1");
    await start();
    row = { ...row, signIn: "no", sessions: { signIn: "yes", used: true } };
    await end('{"ended":0}');
    await said("Signed in.");
    expect(main().getByText("signed in")).toBeTruthy();
  });

  it("says the server's error and whether the owner is signed in, and starts anew in the old terminal's place", async () => {
    await open();
    await start();
    await end('{"error":"the sign-in was ended after 10 minutes"}', 1008);
    await said("the sign-in was ended after 10 minutes. You are not signed in.");
    await start(1);
    expect([prompt.mock.calls.length, posts(START).length]).toEqual([2, 2]);
    expect(socket(1).url).toContain(RUNS[1]);
    expect(made.map((t) => t.textarea.isConnected)).toEqual([false, true]);
    expect(line()?.textContent).toBe("");
  });

  it("says so when it could not check, and checks again", async () => {
    routes[`GET ${PATH}?refresh=1`] = fail(500, "no answer");
    await open();
    await start();
    await end('{"ended":0}');
    await said("Klyro could not check whether you are signed in: no answer");
    expect(button()).not.toBeNull();
    routes[`GET ${PATH}?refresh=1`] = () => ({ runtimes: [{ ...row, signIn: "yes" }] });
    await act(async () => void fireEvent.click(main().getByRole("button", { name: "Check again" })));
    await said("Signed in.");
    expect([refreshes(), main().queryByRole("button", { name: "Check again" })]).toEqual([2, null]);
  });
});
