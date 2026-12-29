// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The Linear connection's row, in the whole Settings page: the connect flow, Disconnect, and what each asks the server.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinearConnectView, LinearDisconnectView, LinearTeamsView } from "../../../../src/web/shared-admin";
import type { TeamMapping } from "../../../../src/web/shared-linear-connect";
import { App } from "../../App";
import { at, fail } from "../../test-fetch";
import { dismissed, flush, stubPasskey } from "../../test-passkey";
import { choose, optionsOf } from "../../test-select";
import { barList } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { configView, SETTINGS_VIEW } from "./test-defaults";

const server = useConfigServer();
const TEAMS = "/api/admin/linear-teams";
const PLAN = "/api/admin/linear-plan";
const CONNECTION = "/api/admin/linear-connection";
const CONFIG = "/api/admin/config";
const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const TRACK = "linear:acme:owner/app:APP-1";
const MARKUP = '<img src="x">';
const MAPPING: TeamMapping = { workspace: "acme", prefix: "APP", team: ID, repo: "owner/app" };
const OLD: TeamMapping = { workspace: "acme", prefix: "OLD", team: OTHER_ID, repo: "owner/old" };
const OFFERED: LinearTeamsView = { workspace: "acme", teams: [{ id: ID, prefix: "APP", name: "App team" }, { id: OTHER_ID, prefix: "WEB", name: MARKUP }], repos: ["owner/app", "owner/old"] };
const CONNECT_PLAN: LinearConnectView = { mapping: MAPPING, teamName: "App team", replaces: false, changes: true, seen: { tracker: "github", linear: null, stops: [] } };
const DISCONNECT_PLAN: LinearDisconnectView = { changes: true, seen: { tracker: "linear", linear: MAPPING, stops: [] } };
const CONNECTED = { "providers.tracker": '"linear"', "providers.linear": JSON.stringify(MAPPING) };
const LINEAR = configView(CONNECTED);
const UNCLEAR = "It is not clear whether the connection was changed: ";
const CONNECT_WORDS = "klyro linear connect";
const DISCONNECT_WORDS = "klyro linear disconnect";

/** The row; it has no address, so its name finds it. */
const row = () => screen.getByText("Linear connection", { selector: ".setting-name" }).closest<HTMLElement>(".setting-row")!;
const button = (name: string) => within(row()).queryByRole<HTMLButtonElement>("button", { name, hidden: true });
const connect = () => button("Connect Linear") ?? button("Connect another team");
const testButton = () => button("Test the Linear connection");
const saveButton = () => button("Save the Linear connection");
const disconnect = () => button("Disconnect Linear");
const select = (name: "Team" | "Repo") => within(row()).queryByRole("combobox", { name, hidden: true });
const repoField = () => within(row()).queryByLabelText<HTMLInputElement>("GitHub repo, as owner/repo");
const type = (value: string) => fireEvent.change(repoField()!, { target: { value } });
const result = () => row().querySelector('[role="status"]')?.textContent;
const state = () => row().querySelector(".setting-line")?.textContent;
const planText = () => row().querySelector(".setting-plan")?.textContent;
const press = async (element: HTMLElement | null) => {
  await click(element!);
  await flush();
};
const callsTo = (path: string) => server.calls.filter((c) => c.path === path);
const sent = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const tab = (name: string) => act(async () => void fireEvent.click(screen.getByRole("tab", { name })));
const signedAs = (action: unknown) => [
  ["/api/admin/sign", { action: { kind: "admin", action } }],
  [CONNECTION, { action, assertion: { id: "fake-assertion" } }],
];
const SAVED = signedAs({ id: "linear-connect", mapping: MAPPING, seen: CONNECT_PLAN.seen });
const ASKED = [PLAN, { action: "linear-connect", team: ID, repo: "owner/app" }];

interface Setup {
  readonly offered?: LinearTeamsView;
  readonly plan?: LinearConnectView;
  readonly off?: LinearDisconnectView;
  readonly connected?: boolean;
  readonly passkey?: boolean;
  readonly warning?: string;
}

/** The three routes of a server that connects and disconnects, and then answers the config it saved. */
function serve({ offered = OFFERED, plan = CONNECT_PLAN, off = DISCONNECT_PLAN, passkey = true, warning }: Setup) {
  server.routes[`GET ${TEAMS}`] = offered;
  server.routes[`POST ${PLAN}`] = ({ action }: { action: string }) => (action === "linear-connect" ? plan : off);
  server.routes[`POST ${CONNECTION}`] = ({ action }: { action: { id: string } }) => {
    const on = action.id === "linear-connect";
    server.routes[`GET ${CONFIG}`] = configView(on ? CONNECTED : { ...CONNECTED, "providers.tracker": '"github"' }, passkey);
    return { command: on ? `${CONNECT_WORDS} APP owner/app` : DISCONNECT_WORDS, ...(warning !== undefined ? { warning } : {}) };
  };
}

async function open(setup: Setup = {}) {
  const { connected = false, passkey = true } = setup;
  await server.open("/settings", { passkey, values: connected ? CONNECTED : {} });
  serve(setup);
  await flush();
  server.calls.length = 0;
}

/** Opens the flow and gives the team and the known repo. */
async function given(setup: Setup = {}) {
  await open(setup);
  await press(connect());
  choose(select("Team")!, ID);
  choose(select("Repo")!, "owner/app");
}
async function tested(setup: Setup = {}) {
  await given(setup);
  await press(testButton());
}

/** A route whose answer waits for `answer`. */
function held(route: string, value: unknown) {
  let answer = () => {};
  server.routes[route] = () => new Promise((resolve) => (answer = () => resolve(value)));
  return () => act(async () => answer());
}

describe("connecting a team", () => {
  it("stands between the API key and the mapping, with nothing chosen beforehand and Test off until both are given", async () => {
    await open();
    const key = screen.getByText("Linear API key", { selector: ".setting-name" });
    expect(key.compareDocumentPosition(row()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row().compareDocumentPosition(rowOf("providers.linear")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([state(), disconnect(), testButton()]).toEqual(["Linear is not connected.", null, null]);
    await press(connect());
    expect(optionsOf(select("Team")!).map((o) => o.label)).toEqual(["APP: App team", `WEB: ${MARKUP}`]);
    expect(row().querySelector("img")).toBeNull();
    expect(optionsOf(select("Repo")!).map((o) => o.label)).toEqual(["owner/app", "owner/old", "Another repo"]);
    expect([select("Team"), select("Repo")].map((s) => (s as HTMLButtonElement).value)).toEqual(["", ""]);
    expect([repoField(), testButton()!.disabled]).toEqual([null, true]);
    choose(select("Team")!, ID);
    expect(testButton()!.disabled).toBe(true);
    choose(select("Repo")!, "other");
    expect(testButton()!.disabled).toBe(true);
    expect([repoField()!.autocomplete, repoField()!.closest("form")]).toEqual(["off", null]);
    expect(row().textContent).not.toMatch(/uuid/i);
  });

  it("tests a known repo, then signs and sends exactly the plan, and shows what was saved", async () => {
    await tested({ warning: "The change is made, but settings.log has no line for it: EACCES" });
    expect(sent()).toEqual([ASKED]);
    expect(planText()).toContain("Workspace acme, team APP (App team), repo owner/app. The test passed: the key reaches this team.");
    await press(saveButton());
    expect(sent()).toEqual([ASKED, ...SAVED]);
    expect(result()).toBe(`Ran: ${CONNECT_WORDS} APP owner/app. The change is made, but settings.log has no line for it: EACCES. "Add a track" on the Board takes an issue of this team as ${TRACK}.`);
    expect([select("Team"), saveButton()]).toEqual([null, null]);
    expect(callsTo(CONFIG)).toHaveLength(1);
    expect(state()).toBe("Connected to team APP of workspace acme, for owner/app.");
    expect(connect()!.textContent).toBe("Connect another team");
    expect(disconnect()).not.toBeNull();
    expect(within(rowOf("providers.tracker")).getByRole<HTMLButtonElement>("combobox", { hidden: true }).value).toBe("linear");
    expect([...rowOf("providers.linear").querySelectorAll("input")].map((i) => i.value)).toEqual(["acme", "APP", ID, "owner/app"]);
    expect(barList()).toEqual([]);
  });

  it.each([
    ["Another repo", OFFERED],
    ["no known repo", { ...OFFERED, repos: [] }],
  ])("sends a typed repo with %s", async (_, offered) => {
    await open({ offered });
    await press(connect());
    if (offered.repos.length > 0) choose(select("Repo")!, "other");
    else expect(select("Repo")).toBeNull();
    choose(select("Team")!, ID);
    type(" Owner/App ");
    expect(barList()).toEqual([]);
    await press(testButton());
    await press(saveButton());
    expect(sent()).toEqual([[PLAN, { action: "linear-connect", team: ID, repo: "Owner/App" }], ...SAVED]);
  });

  it("says so when the key can read no team", async () => {
    await open({ offered: { workspace: "acme", teams: [], repos: [] } });
    await press(connect());
    expect(result()).toBe("The key can read no team. Give it access to one in Linear, or set another key above.");
    expect([select("Team"), testButton()]).toEqual([null, null]);
  });

  it("removes Save when the team or the repo changes after the test", async () => {
    await tested();
    choose(select("Team")!, OTHER_ID);
    expect([saveButton(), planText()]).toEqual([null, ""]);
    await press(testButton());
    expect(saveButton()).not.toBeNull();
    choose(select("Repo")!, "other");
    expect(saveButton()).toBeNull();
    type("owner/app");
    await press(testButton());
    expect(saveButton()).not.toBeNull();
    type("owner/other");
    expect(saveButton()).toBeNull();
  });

  it("shows no Save for a plan that changes nothing, and shows a note", async () => {
    await tested({ plan: { ...CONNECT_PLAN, changes: false, note: "Klyro could not check that you may push to owner/app." } });
    expect(planText()).toContain("Linear is connected to this team already.");
    expect(planText()).toContain("Klyro could not check that you may push to owner/app.");
    expect(saveButton()).toBeNull();
  });

  it.each([
    ["replaces a mapping", { replaces: true, seen: { tracker: "linear", linear: OLD, stops: [] } }, `This replaces the saved mapping: workspace acme, team OLD (${OTHER_ID}), repo owner/old. No registered track stops.`],
    ["stops a track", { seen: { tracker: "github", linear: null, stops: [TRACK] } }, `Klyro stops working on these registered Linear tracks: ${TRACK}.`],
    ["could not read the tracks", { seen: { tracker: "github", linear: null, stops: null } }, "The registered tracks cannot be read, so Linear tracks may be among those that stop."],
  ] as Array<[string, Partial<LinearConnectView>, string]>)("says before Save that it %s", async (_, more, text) => {
    await tested({ plan: { ...CONNECT_PLAN, ...more } });
    expect(planText()).toContain(text);
    expect(saveButton()).not.toBeNull();
  });
});

describe("what goes wrong", () => {
  it("shows a refusal of the teams", async () => {
    await open();
    server.routes[`GET ${TEAMS}`] = fail(409, "No Linear API key is set.");
    await press(connect());
    expect([result(), select("Team")]).toEqual(["Not changed: No Linear API key is set.", null]);
  });

  it("shows a refusal of the test, with no Save, and keeps the team and the repo", async () => {
    await given();
    server.routes[`POST ${PLAN}`] = fail(409, "Linear's rate limit is used up.");
    await press(testButton());
    expect([result(), saveButton()]).toEqual(["Not changed: Linear's rate limit is used up.", null]);
    expect([select("Team"), select("Repo")].map((s) => (s as HTMLButtonElement).value)).toEqual([ID, "owner/app"]);
  });

  const lose = () => {
    const answer = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const response = await answer(path, init);
      if (path === CONNECTION) throw new TypeError("Failed to fetch");
      return response;
    });
  };
  it.each([
    ["a refusal", () => void (server.routes[`POST ${CONNECTION}`] = fail(409, "The settings changed.")), "Not changed: The settings changed.", 0],
    ["a refused challenge", () => void (server.routes["POST /api/admin/sign"] = fail(500, "ENOSPC")), "Not changed: ENOSPC", 0],
    ["a server error", () => void (server.routes[`POST ${CONNECTION}`] = fail(500, "ENOSPC")), `${UNCLEAR}ENOSPC`, 1],
    ["a lost answer", lose, `${UNCLEAR}Failed to fetch`, 1],
    ["an answer cut short", () => void (server.routes[`POST ${CONNECTION}`] = {}), `${UNCLEAR}the answer was not Klyro's`, 1],
  ] as Array<[string, () => void, string, number]>)("drops the plan after %s of a save and keeps the team and the repo", async (_, breaks, text, reads) => {
    await tested();
    breaks();
    await press(saveButton());
    expect(result()).toBe(text);
    expect([saveButton(), planText()]).toEqual([null, ""]);
    expect([select("Team"), select("Repo")].map((s) => (s as HTMLButtonElement).value)).toEqual([ID, "owner/app"]);
    expect(callsTo(CONFIG)).toHaveLength(reads);
  });

  it("keeps Save after a closed passkey prompt", async () => {
    await tested();
    stubPasskey().get.mockRejectedValue(dismissed());
    await press(saveButton());
    expect(result()).toMatch(/^Not changed: The operation either timed out/);
    expect(callsTo(CONNECTION)).toEqual([]);
    stubPasskey();
    await press(saveButton());
    expect(callsTo(CONNECTION).map((c) => c.body)).toEqual([SAVED[1]![1]]);
  });

  it("drops the plan when the passkey prompt fails in another way", async () => {
    await tested();
    stubPasskey().get.mockRejectedValue(new DOMException("no authenticator", "InvalidStateError"));
    await press(saveButton());
    expect([result(), saveButton()]).toEqual(["Not changed: no authenticator", null]);
  });
});

it.each(['{"workspace":"acme"}', "[]"])("counts a saved mapping of %s as none, and still offers Disconnect", async (saved) => {
  await server.open("/settings", { values: { "providers.tracker": '"linear"', "providers.linear": saved } });
  expect(state()).toBe("Linear is not connected.");
  expect([connect()!.textContent, disconnect() !== null]).toEqual(["Connect Linear", true]);
});

describe("Disconnect", () => {
  const ASK = [PLAN, { action: "linear-disconnect" }];
  const signed = (seen: unknown) => [ASK, ...signedAs({ id: "linear-disconnect", seen })];

  it("asks nothing while no track stops, closes an open flow, and says what stays", async () => {
    await open({ connected: true });
    expect(state()).toBe("Connected to team APP of workspace acme, for owner/app.");
    await press(connect());
    expect(select("Team")).not.toBeNull();
    await press(disconnect());
    expect(select("Team")).toBeNull();
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual(signed(DISCONNECT_PLAN.seen));
    expect(result()).toBe(`Ran: ${DISCONNECT_WORDS}. The team mapping and the key stay.`);
    expect([state(), disconnect()]).toEqual(["Linear is not connected.", null]);
  });

  it.each([
    [[TRACK], TRACK],
    [null, "The registered tracks cannot be read"],
  ])("asks first when the tracks that stop are %j, and a no signs nothing", async (stops, text) => {
    const seen = { ...DISCONNECT_PLAN.seen, stops };
    await open({ connected: true, off: { changes: true, seen } });
    server.agree = false;
    await press(disconnect());
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(text));
    expect(sent()).toEqual([ASK]);
    server.calls.length = 0;
    server.agree = true;
    await press(disconnect());
    expect(sent()).toEqual(signed(seen));
  });

  it("signs nothing after a refused plan", async () => {
    await open({ connected: true });
    server.routes[`POST ${PLAN}`] = fail(409, "the config cannot be read");
    await press(disconnect());
    expect([result(), sent()]).toEqual(["Not changed: the config cannot be read", [ASK]]);
  });

  it("signs nothing for a plan that changes nothing, and reads the config again", async () => {
    await open({ connected: true, off: { changes: false, seen: { ...DISCONNECT_PLAN.seen, tracker: "github" } } });
    await press(disconnect());
    expect(result()).toBe("Linear is not connected. Nothing was changed.");
    expect([sent(), callsTo(CONFIG).length]).toEqual([[ASK], 1]);
  });
});

describe("a hidden General", () => {
  it("closes the flow and drops the typed repo", async () => {
    await open();
    await press(connect());
    choose(select("Repo")!, "other");
    type("owner/typed");
    await tab("Safety");
    expect(row().querySelectorAll("input")).toHaveLength(0);
    await tab("General");
    await flush();
    expect([select("Team"), repoField(), connect()!.disabled]).toEqual([null, null, false]);
  });

  it("opens nothing with an answer to the teams that comes later", async () => {
    await open();
    const answer = held(`GET ${TEAMS}`, OFFERED);
    await press(connect());
    await tab("Safety");
    await answer();
    await tab("General");
    await flush();
    expect([select("Team"), result(), connect()!.disabled]).toEqual([null, "", false]);
  });

  it("opens nothing with a plan that comes later", async () => {
    await given();
    const answer = held(`POST ${PLAN}`, CONNECT_PLAN);
    await press(testButton());
    await tab("Safety");
    await tab("General");
    await answer();
    await flush();
    expect([select("Team"), saveButton(), result(), connect()!.disabled]).toEqual([null, null, "", false]);
  });

  it("asks and signs nothing with a disconnect plan that comes later", async () => {
    await open({ connected: true });
    const answer = held(`POST ${PLAN}`, { changes: true, seen: { ...DISCONNECT_PLAN.seen, stops: [TRACK] } });
    await press(disconnect());
    await tab("Safety");
    await answer();
    await flush();
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(1);
  });

  it("still shows the result of a save sent before", async () => {
    await tested();
    const answer = held(`POST ${CONNECTION}`, { command: `${CONNECT_WORDS} APP owner/app` });
    await press(saveButton());
    expect(callsTo(CONNECTION)).toHaveLength(1);
    await tab("Safety");
    await answer();
    await tab("General");
    await flush();
    expect(result()).toContain(`Ran: ${CONNECT_WORDS} APP owner/app.`);
    expect([select("Team"), connect()!.disabled]).toEqual([null, false]);
  });
});

describe("what it asks the server", () => {
  afterEach(() => void vi.useRealTimers());

  it("is one request for a press, and none on a timer", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    await server.open("/settings");
    serve({});
    await flush();
    const asked = () => [callsTo(TEAMS).length, callsTo(PLAN).length, callsTo(CONNECTION).length];
    const minute = async () => {
      const before = callsTo(CONFIG).length;
      await act(async () => void vi.advanceTimersByTime(61_000));
      await flush();
      expect(callsTo(CONFIG).length).toBeGreaterThan(before);
    };
    await minute();
    expect(asked()).toEqual([0, 0, 0]);
    await press(connect());
    expect(asked()).toEqual([1, 0, 0]);
    choose(select("Team")!, ID);
    choose(select("Repo")!, "owner/app");
    await press(testButton());
    expect(asked()).toEqual([1, 1, 0]);
    await minute();
    expect(asked()).toEqual([1, 1, 0]);
    expect(saveButton()).not.toBeNull();
  });

  it("is nothing without a passkey: the row has no button and names both commands", async () => {
    await open({ passkey: false, connected: true });
    const text = row().querySelector(".setting-text")?.textContent;
    for (const part of ["Connected to team APP", "register one under Access", CONNECT_WORDS, DISCONNECT_WORDS]) expect(text).toContain(part);
    expect(row().querySelectorAll("button, input")).toHaveLength(0);
  });

  it("is nothing on the Tailscale page, which says where to change it", async () => {
    server.routes = {
      "GET /api/decisions": { decisions: [], passkey: false, remote: true, full: true },
      "GET /api/settings": SETTINGS_VIEW,
      "GET /api/admin/config": LINEAR,
    };
    at("/settings");
    render(<App remote />);
    await waitFor(() => rowOf("providers.linear"));
    await flush();
    expect([...row().querySelectorAll(".setting-line")].map((l) => l.textContent)).toEqual(["Change this on Klyro's Mac."]);
    expect(row().querySelectorAll("input, button")).toHaveLength(0);
    expect(server.calls.filter((c) => [TEAMS, PLAN, CONNECTION].includes(c.path))).toEqual([]);
  });
});
