// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/code-host-sign-in"}
// The page that signs in to GitHub, in the whole app: what it shows of each answer, what starts a sign-in, and what it says came of it.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeHostSignIn } from "../../../src/codehost/sign-in-row";
import { App } from "../App";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../test-passkey";
import { SIGNED_IN } from "./settings/test-config-server";
import { configView } from "./settings/test-defaults";
import { FakeSocket, socket, sockets } from "./terminal/test-socket";
import { made } from "./terminal/test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./terminal/test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./terminal/test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./terminal/test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./terminal/test-xterm")).addonWebLinks);

configure({ asyncUtilTimeout: 10_000 });

const PATH = "/api/admin/code-host";
const START = "/api/admin/code-host-sign-in";
const RUNS = ["a1".repeat(32), "b2".repeat(32)] as const;
const SENTENCE = "This signs gh in to GitHub, for Klyro's sessions and for Klyro itself.";
const MARKUP = "<img src=x>";

const SIGNED_OUT: CodeHostSignIn = { ...SIGNED_IN, uses: null, state: "signed-out", account: null, sessions: "no", command: "gh auth login", sentence: "gh is signed out." };
const REFUSED: CodeHostSignIn = { ...SIGNED_IN, state: "refused", account: null, sessions: "no", command: "gh auth login", sentence: "GitHub refuses the sign-in of gh." };
const VARIABLE: CodeHostSignIn = { ...SIGNED_IN, uses: "GITHUB_TOKEN", sessions: "no", command: "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login", sentence: "Klyro uses GITHUB_TOKEN, and gh has no sign-in." };
const MISSING: CodeHostSignIn = { ...SIGNED_IN, uses: null, state: "missing", account: null, sessions: "no", sentence: "gh is not installed.", installHint: "install the GitHub CLI" };
const NO_ANSWER: CodeHostSignIn = { ...SIGNED_IN, uses: null, state: "cannot-say", account: null, sessions: "unknown", sentence: "gh did not answer in time." };
const VARIABLE_NO_ANSWER: CodeHostSignIn = { ...VARIABLE, sessions: "unknown", command: null, sentence: "Klyro uses GITHUB_TOKEN; gh did not answer." };
const UNCLEAR: CodeHostSignIn = { ...SIGNED_IN, state: "cannot-say", account: null, sentence: "GitHub gave no clear answer." };

let routes: Record<string, unknown>;
let calls: Call[];
let signIn: CodeHostSignIn;
let stored: Map<string, string>;
let prompt: ReturnType<typeof stubPasskey>["get"];

beforeEach(() => {
  made.length = 0;
  sockets.length = 0;
  calls = [];
  signIn = SIGNED_OUT;
  let started = 0;
  routes = {
    [`GET ${PATH}`]: () => ({ signIn }),
    "GET /api/admin/config": { ...configView({}), passkey: true },
    "POST /api/admin/sign": { challenge: "abc" },
    [`POST ${START}`]: () => ({ run: RUNS[started++], command: "gh auth login", sentence: SENTENCE }),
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
const button = (name = "Sign in") => main().queryByRole("button", { name });
const press = (name?: string) => act(async () => void fireEvent.click(button(name) ?? expect.fail(`no button ${name ?? "Sign in"}`)));
const posts = (path?: string) => calls.filter((c) => c.body !== undefined && (path === undefined || c.path === path));
const reads = () => calls.filter((c) => c.path === PATH).length;
const line = () => document.querySelector<HTMLElement>(".runtime-sign-in > .status");
const said = (text: string) => waitFor(() => expect(line()?.textContent).toBe(text));
/** The page's facts, each label with its text. */
const facts = () => Object.fromEntries([...document.querySelectorAll(".runtime-sign-in dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));

async function open() {
  at("/code-host-sign-in");
  render(<App />);
  await waitFor(() => expect(line()).not.toBeNull());
}
/** Presses "Sign in" and lets the terminal's first output come. */
async function start(n = 0) {
  await press();
  await waitFor(() => expect(sockets).toHaveLength(n + 1));
  act(() => socket(n).opened());
  act(() => socket(n).screen());
}
async function end(message: string, n = 0) {
  await act(async () => {
    socket(n).text(message);
    socket(n).closed(1000);
  });
}

describe("before a sign-in", () => {
  it("starts nothing by itself", async () => {
    await open();
    await flush();
    expect(posts()).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    expect(sockets).toEqual([]);
    expect(reads()).toBe(1);
    expect(main().getByRole("heading", { level: 1 }).textContent).toBe("Sign in to GitHub");
    expect(main().getByRole("link", { name: "Back to GitHub in Settings" }).getAttribute("href")).toBe("/settings?setting=providers.codeHost");
  });

  it.each<[string, CodeHostSignIn, Record<string, string>, readonly string[]]>([
    ["signed out", SIGNED_OUT, { "In a terminal": "gh auth loginCopy" }, ["Copy gh auth login", "Sign in"]],
    ["refused by GitHub", REFUSED, { "In a terminal": "gh auth loginCopy" }, ["Copy gh auth login", "Sign in"]],
    ["a variable with gh signed out", VARIABLE, { "Account of GITHUB_TOKEN": "octo-owner", "In a terminal": `${VARIABLE.command}Copy` }, [`Copy ${VARIABLE.command}`, "Sign in"]],
    ["signed in", SIGNED_IN, { Account: "octo-owner" }, []],
    ["not installed", MISSING, {}, []],
    ["no answer in time", NO_ANSWER, {}, ["Check again"]],
    ["a variable GitHub takes while gh gave no answer", VARIABLE_NO_ANSWER, { "Account of GITHUB_TOKEN": "octo-owner" }, ["Check again"]],
    ["no clear answer of GitHub", UNCLEAR, {}, ["Check again"]],
  ])("shows what is known, and Sign in only with a command: %s", async (_, answer, more, buttons) => {
    signIn = answer;
    await open();
    expect(facts()).toEqual({ Now: answer.sentence, ...more });
    expect(main().queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(buttons);
    expect(main().queryByText("To get it: install the GitHub CLI") !== null).toBe(answer.installHint !== null);
    if (!buttons.includes("Check again")) return;
    await press("Check again");
    expect([reads(), posts()]).toEqual([2, []]);
  });

  it("is busy while Check again reads, then shows the new answer", async () => {
    signIn = NO_ANSWER;
    await open();
    let answer: (value: unknown) => void = () => {};
    routes[`GET ${PATH}`] = () => new Promise((resolve) => (answer = resolve));
    await press("Check again");
    expect([button("Check again")?.getAttribute("aria-busy"), facts().Now]).toEqual(["true", NO_ANSWER.sentence]);
    await act(async () => answer({ signIn: SIGNED_OUT }));
    expect([facts().Now, button("Check again"), button() !== null]).toEqual([SIGNED_OUT.sentence, null, true]);
  });

  it("shows an account and a hint as text", async () => {
    signIn = { ...MISSING, uses: "GH_TOKEN", state: "ok", account: MARKUP, installHint: MARKUP };
    await open();
    expect(facts()["Account of GH_TOKEN"]).toBe(MARKUP);
    expect(main().getByText(`To get it: ${MARKUP}`)).toBeTruthy();
    expect(document.querySelector(".runtime-sign-in img")).toBeNull();
  });

  it("offers no Sign in without a passkey, and links to where one is registered", async () => {
    routes["GET /api/admin/config"] = { ...configView({}), passkey: false };
    await open();
    expect(button()).toBeNull();
    expect(main().getByText(/^Signing in here needs your passkey, and this Mac has none/)).toBeTruthy();
    expect(main().getByRole("link", { name: "register one under Access in Settings" }).getAttribute("href")).toBe("/settings?section=access");
  });

  it.each<[string, unknown, string]>([
    [`GET ${PATH}`, fail(500, "no answer"), "no answer"],
    [`GET ${PATH}`, {}, "the answer was not Klyro's"],
    ["GET /api/admin/config", fail(500, "no answer"), "no answer"],
  ])("shows a read that failed, and reads again: %s %j", async (key, broken, text) => {
    const works = routes[key];
    routes[key] = broken;
    at("/code-host-sign-in");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    expect(button()).toBeNull();
    routes[key] = works;
    await press("Try again");
    await waitFor(() => expect(button()).not.toBeNull());
  });
});

describe("Sign in", () => {
  it("signs exactly this sign-in, sends it and nothing else, and opens its one socket", async () => {
    await open();
    await start();
    expect(posts()).toEqual([
      expect.objectContaining({ path: "/api/admin/sign", body: { action: { kind: "admin", action: { id: "code-host-sign-in", provider: "github" } } } }),
      expect.objectContaining({ path: START, body: { provider: "github", assertion: { id: "fake-assertion" } } }),
    ]);
    expect(sockets.map((s) => s.url)).toEqual([`ws://localhost:6767/api/v1/admin/runtime-sign-in/${RUNS[0]}/terminal`]);
    expect(main().getByText(`${SENTENCE} Leaving this page ends the sign-in.`)).toBeTruthy();
    expect(main().getByRole("region", { name: "Terminal of the sign-in to GitHub" })).toBeTruthy();
  });

  it("asks for one signature on two quick presses", async () => {
    await open();
    const pressed = button() ?? expect.fail("no button");
    await act(async () => {
      pressed.click();
      pressed.click();
    });
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect([prompt.mock.calls.length, posts("/api/admin/sign").length, posts(START).length]).toEqual([1, 1, 1]);
  });

  it("puts the run in no text, link, address or storage", async () => {
    await open();
    await start();
    const nowhere = () => {
      expect(document.documentElement.outerHTML).not.toContain(RUNS[0]);
      expect(location.href + JSON.stringify(history.state)).not.toContain(RUNS[0]);
      expect(JSON.stringify([...stored]) + JSON.stringify({ ...sessionStorage })).not.toContain(RUNS[0]);
    };
    nowhere();
    await end('{"ended":0}');
    await waitFor(() => expect(button()?.hasAttribute("disabled")).toBe(false));
    nowhere();
  });

  it.each<[string, () => void, string]>([
    ["a dismissed prompt", () => prompt.mockRejectedValue(dismissed()), "Not started: The operation either timed out or was not allowed."],
    ["a refusal", () => void (routes[`POST ${START}`] = fail(409, "a sign-in is already open")), "Not started: a sign-in is already open"],
    ["a server error", () => void (routes[`POST ${START}`] = fail(500, "broken")), "It is not clear whether the sign-in started: broken"],
    ["a lost answer", () => void (routes[`POST ${START}`] = () => Promise.reject(new Error("Failed to fetch"))), "It is not clear whether the sign-in started: Failed to fetch"],
  ])("says what is known after %s", async (_, given, text) => {
    given();
    await open();
    await press();
    await said(text);
    expect(sockets).toEqual([]);
    expect(button()?.hasAttribute("disabled")).toBe(false);
  });
});

describe("the end of a sign-in", () => {
  it("says Signed in, names the account and offers no Sign in any more", async () => {
    await open();
    await start();
    signIn = SIGNED_IN;
    await end('{"ended":0}');
    expect(document.activeElement).toBe(line());
    await said("Signed in.");
    expect([reads(), button(), facts()]).toEqual([2, null, { Now: SIGNED_IN.sentence, Account: "octo-owner" }]);
    // The terminal keeps its last screen.
    expect(made[0]?.textarea.isConnected).toBe(true);
  });

  it("says that it did not, and starts a new run", async () => {
    await open();
    await start();
    await end('{"ended":1}');
    await said("Not signed in: the program ended with code 1.");
    expect([reads(), document.activeElement === line()]).toEqual([2, true]);
    await start(1);
    expect(socket(1).url).toContain(RUNS[1]);
    expect(line()?.textContent).toBe("");
  });

  it.each<[string, CodeHostSignIn]>([
    ["sessions unknown", NO_ANSWER],
    ["sessions yes while GitHub gave no clear answer about gh", UNCLEAR],
  ])("could not tell with %s; Check again clears that once its read worked", async (_, answer) => {
    await open();
    await start();
    signIn = answer;
    await end('{"ended":0}');
    await said("Klyro could not tell whether you are signed in.");
    expect([reads(), document.activeElement === line()]).toEqual([2, true]);

    routes[`GET ${PATH}`] = fail(500, "no answer");
    await press("Check again");
    await said("Klyro could not check whether you are signed in: no answer");
    expect([facts().Now, made[0]?.textarea.isConnected]).toEqual([answer.sentence, true]);

    routes[`GET ${PATH}`] = { signIn: SIGNED_IN };
    await press("Check again");
    await said("");
    expect([facts().Now, button("Check again"), made[0]?.textarea.isConnected]).toEqual([SIGNED_IN.sentence, null, true]);
  });

  it("goes by gh with a variable set, and names the account as the variable's before and after", async () => {
    signIn = VARIABLE;
    await open();
    expect(facts()["Account of GITHUB_TOKEN"]).toBe("octo-owner");
    await start();
    // GitHub's answer is about the variable, so it leaves open nothing about gh.
    signIn = { ...VARIABLE, state: "cannot-say", account: null, sessions: "yes", command: null };
    await end('{"ended":0}');
    await said("Signed in.");
    cleanup();
    signIn = VARIABLE;
    await open();
    await start(1);
    signIn = { ...VARIABLE, sessions: "yes", command: null, sentence: "Sessions use the sign-in of gh." };
    await end('{"ended":0}', 1);
    await said("Signed in.");
    expect(facts()).toEqual({ Now: "Sessions use the sign-in of gh.", "Account of GITHUB_TOKEN": "octo-owner" });
  });

  it("offers one Check again after a check that failed, which judges the sign-in", async () => {
    await open();
    await start();
    routes[`GET ${PATH}`] = fail(500, "no answer");
    await end('{"ended":0}');
    await said("Klyro could not check whether you are signed in: no answer");
    routes[`GET ${PATH}`] = { signIn: SIGNED_IN };
    await press("Check again");
    await said("Signed in.");
  });
});
