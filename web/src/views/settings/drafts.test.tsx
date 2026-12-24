// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RolesView, SettingsView } from "../../../../src/web/shared";
import { configCommand } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { changed } from "../../live";
import { at, fail } from "../../test-fetch";
import { stubWidth } from "../../test-media";
import { dismissed, stubPasskey } from "../../test-passkey";
import { type Act, type Change, EMPTY, reduce, type State } from "./drafts";
import { settingLabel } from "./SettingRow";
import { barButton, barCommand, barError, barLine, barList, barRan, barSpoken } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { configView, helperRoles, SETTINGS_DEFAULTS, SETTINGS_VIEW as NO_TRACK } from "./test-defaults";

const server = useConfigServer();
const WORKERS = "maxWorkingSessions";
const ZONE = "timeZone";
const KEEP = "snapshots.keepDays";
const REPO = "selfImprovement.repo";
const MANAGER = "sessions.manager.runtime";
const HOSTS = "sessions.network.allow";
const { settings } = NO_TRACK;
const VIEW: SettingsView = {
  ...NO_TRACK,
  settings: { ...settings, runtimes: { ...settings.runtimes, ids: ["claude-code", "second"], sessionIds: ["claude-code", "second"] } },
  tracks: [{ ref: "o/r#1", switches: SETTINGS_DEFAULTS.switches, looser: [] }],
};
const ROLES: RolesView = { roles: helperRoles(), maxAdditions: 4000, passkey: true };
const XSS = "<b>x</b>";

/** Opens the page on a server that also stores what POST /settings sends. */
async function open(path = "/settings", { values = {}, remote = false, narrow = false, passkey = true }: { values?: Record<string, string>; remote?: boolean; narrow?: boolean; passkey?: boolean } = {}) {
  await server.open("/settings", { values, passkey });
  cleanup();
  server.calls.length = 0;
  if (narrow) stubWidth(true);
  let view = VIEW;
  Object.assign(server.routes, {
    "GET /api/settings": () => view,
    "GET /api/roles": { ...ROLES, passkey },
    "GET /api/decisions": { decisions: [], passkey: true, remote, full: true },
    "POST /api/sign/challenge": { challenge: "abc" },
    "POST /api/settings": ({ key, value }: { key: string; value: string }) => {
      const as = key === WORKERS ? Number(value) : key === "awayHours" ? JSON.parse(value) : value;
      if (key in view.settings) view = { ...view, settings: { ...view.settings, [key]: as } };
      return { command: configCommand(key, value), settings: view };
    },
  });
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => rowOf("runner.intervalMinutes"));
  await waitFor(() => rowOf("defaultRuntime"));
}

const field = (key: string, scope?: string) => screen.getByLabelText(settingLabel(key, scope)) as HTMLInputElement;
const type = (key: string, value: string) => fireEvent.change(field(key), { target: { value } });
const undoOf = (key: string) => rowOf(key).querySelector<HTMLButtonElement>(".pending button");
const resultOf = (key: string) => rowOf(key).querySelector("p.status");
const posted = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const changes = () => server.calls.filter((c) => c.body !== undefined && !/sign/.test(c.path)).map((c) => c.body as { key: string; value: string });
const tab = (name: string) => click(screen.getByRole("tab", { name }));
const search = (value: string) => fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value } });
const heading = () => screen.getByRole("heading", { level: 1 });
const toasts = () => [...document.querySelectorAll(".k-toast-message")].map((t) => t.textContent);
const line = () => document.querySelector(".setting-bar .k-save-text > p");
/** Lets the bar take presses again after it came to show another change by itself. */
let clock = 0;
const wait = (ms = 500) => void (clock += ms);
/** Presses Save with the focus on it, as a mouse or Enter does. */
const save = async () => {
  act(() => barButton("Save").focus());
  await click(barButton("Save"));
};
/** Holds a route's next answer back. */
function hold(route: string) {
  let send: (answer: unknown) => void = () => {};
  const was = server.routes[route];
  server.routes[route] = () => new Promise((resolve) => (send = resolve));
  return (answer: unknown) => {
    server.routes[route] = was;
    return act(async () => send(answer));
  };
}

beforeEach(() => {
  clock = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  return () => vi.restoreAllMocks();
});

describe("a row that joins the bar", () => {
  it.each([
    ["a number", WORKERS, "general", {}, () => type(WORKERS, "4"), "3 to 4", "klyro config set maxWorkingSessions 4", () => type(WORKERS, "3")],
    ["a text", ZONE, "general", {}, () => type(ZONE, "Europe/Sofia"), `${settings.timeZone} to Europe/Sofia`, "klyro config set timeZone Europe/Sofia", () => type(ZONE, settings.timeZone)],
    ["an emptied text", "snapshots.dir", "housekeeping", { "snapshots.dir": '"/b"' }, () => type("snapshots.dir", ""), "/b to Not set", "klyro config set snapshots.dir null", () => type("snapshots.dir", "/b")],
    ["a choice", MANAGER, "roles", {}, () => type(MANAGER, "second"), "Default (claude-code) to second", `klyro config set ${MANAGER} second`, () => type(MANAGER, "")],
    ["away hours", "awayHours", "general", {}, () => fireEvent.click(field("awayHours")), "Off to 23:00 to 07:00", undefined, () => fireEvent.click(field("awayHours"))],
  ] as const)("shows %s with its values and its command", async (_, key, section, values, edit, says, command, back) => {
    await open(`/settings?section=${section}`, { values });
    expect(barLine()).toBeUndefined();
    edit();
    const label = settingLabel(key);
    expect(barLine()).toBe(`${label}: ${says}`);
    expect(barCommand()).toBe(command ?? `klyro config set awayHours '{"start":"23:00","end":"07:00"}'`);
    expect(rowOf(key).querySelector(".pending")?.textContent).toContain(SETTINGS_HELP[key]!.when);
    expect(within(rowOf(key)).getByRole("button", { name: `Undo ${label}` })).toBeTruthy();
    expect(within(rowOf(key)).queryByRole("button", { name: "Save" })).toBeNull();
    expect(rowOf(key).querySelector(".pending code")).toBeNull();
    back();
    expect(barLine()).toBeUndefined();
    expect(undoOf(key)).toBeNull();
    expect(posted()).toEqual([]);
  });

  /** The pending lines of a list, a mapping or a server, whose bar says only that it changed. */
  const showsChanged = (key: string, command: string) => {
    expect([barLine(), barCommand()]).toEqual([`${settingLabel(key)}: changed`, command]);
    expect(rowOf(key).querySelector(".pending")?.textContent).toContain(SETTINGS_HELP[key]!.when);
    expect(within(rowOf(key)).getByRole("button", { name: `Undo ${settingLabel(key)}` })).toBeTruthy();
    expect(within(rowOf(key)).queryByRole("button", { name: "Save" })).toBeNull();
  };
  const isGone = (key: string) => expect([barLine(), rowOf(key).querySelector(".pending"), posted()]).toEqual([undefined, null, []]);

  // The third of these, a local server, is in runtimes.test.tsx, whose config has one.
  it("says only that a list changed, and Undo or the saved items take the bar away", async () => {
    await open("/settings?section=safety", { values: { [HOSTS]: '["b.example"]' } });
    const add = () => {
      fireEvent.change(screen.getByLabelText(`Add to ${settingLabel(HOSTS)}`), { target: { value: "a.example" } });
      fireEvent.click(within(rowOf(HOSTS)).getByRole("button", { name: "Add" }));
      showsChanged(HOSTS, `klyro config set ${HOSTS} '["b.example","a.example"]'`);
    };
    add();
    await click(undoOf(HOSTS)!);
    isGone(HOSTS);
    expect(within(rowOf(HOSTS)).getAllByRole("button", { name: /^Remove / })).toHaveLength(1);
    expect(within(rowOf(HOSTS)).getByRole("button", { name: /^Remove .*b\.example/ })).toBeTruthy();
    add();
    fireEvent.click(within(rowOf(HOSTS)).getByRole("button", { name: /^Remove .*a\.example/ }));
    isGone(HOSTS);
  });

  it("says only that the mapping changed, and Undo or the saved text takes the bar away", async () => {
    const mapping = { workspace: "acme", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" };
    await open("/settings?section=general", { values: { "providers.linear": JSON.stringify(mapping) } });
    const prefix = () => screen.getByLabelText("Linear team mapping prefix") as HTMLInputElement;
    const change = () => {
      fireEvent.change(prefix(), { target: { value: "ENG" } });
      showsChanged("providers.linear", configCommand("providers.linear", JSON.stringify({ ...mapping, prefix: "ENG" })));
    };
    change();
    await click(barButton("Undo"));
    isGone("providers.linear");
    expect(prefix().value).toBe("APP");
    change();
    fireEvent.change(prefix(), { target: { value: "APP" } });
    isGone("providers.linear");
  });

  it("with an error has no command and cannot be saved, while another can be chosen and saved", async () => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "99");
    expect([barLine(), barError(), barCommand()]).toEqual(["Most workers at once: not valid", "Must be a whole number from 1 to 20.", undefined]);
    expect(barButton("Save").disabled).toBe(true);
    await click(barList()[0]!);
    await save();
    expect(changes()).toEqual([{ kind: "config", key: ZONE, value: "Europe/Sofia" }]);
    expect(barLine()).toBe("Most workers at once: not valid");
  });

  it("is no switch, no addition to a prompt and no form that adds a runtime", async () => {
    await open("/settings?section=roles");
    fireEvent.change(screen.getAllByLabelText(/ additions$/)[0]!, { target: { value: "Be brief." } });
    fireEvent.change(screen.getByLabelText("New runtime id"), { target: { value: "third" } });
    await click(field("janitor.docker"));
    expect(changes()).toMatchObject([{ key: "janitor.docker", value: "false" }]);
    expect(barLine()).toBeUndefined();
  });
});

describe("a row's result line", () => {
  it("is in a row of the page's own settings only once it says something, so that it takes no gap", async () => {
    await open();
    for (const key of [WORKERS, ZONE, "awayHours", MANAGER]) expect(resultOf(key), key).toBeNull();
    for (const key of ["runner.intervalMinutes", "defaultRuntime"]) expect(resultOf(key)?.textContent, key).toBe("");
    type(WORKERS, "4");
    await save();
    expect(resultOf(WORKERS)?.textContent).toBe("Ran: klyro config set maxWorkingSessions 4");
  });
});

describe("several changes", () => {
  it("shows the one edited last on every tab and in a search, and the other after a press in the list", async () => {
    await open();
    type(ZONE, "Europe/Sofia");
    await tab("Housekeeping");
    type(KEEP, "30");
    const first = `Time zone: ${settings.timeZone} to Europe/Sofia`;
    const shown = barLine();
    expect(shown?.startsWith(`${settingLabel(KEEP)}: `)).toBe(true);
    expect(shown?.endsWith(" to 30")).toBe(true);
    await tab("General");
    expect(barLine()).toBe(shown);
    search("merge");
    expect(barLine()).toBe(shown);
    search("");
    expect(document.querySelector(".setting-bar-list > summary")?.textContent).toBe("All 2 changes");
    expect(document.querySelector<HTMLDetailsElement>(".setting-bar-list")?.open).toBe(false);
    expect(barList().map((b) => b.textContent)).toEqual([first, shown]);
    act(() => barList()[0]!.focus());
    await click(barList()[0]!);
    expect([barLine(), barCommand()]).toEqual([first, "klyro config set timeZone Europe/Sofia"]);
    expect(document.activeElement).toBe(barList()[0]);
    expect([field(ZONE).value, field(KEEP).value]).toEqual(["Europe/Sofia", "30"]);
  });

  it("shows them on a phone's list too", async () => {
    await open("/settings?section=general", { narrow: true });
    type(ZONE, "Europe/Sofia");
    await click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Back" })).toBeNull(), { timeout: 3_000 });
    expect(barLine()).toContain("to Europe/Sofia");
  });

  it("saves exactly the one shown, then shows the other, unsaved", async () => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "4");
    await save();
    expect(posted()).toEqual([["/api/settings", { kind: "config", key: WORKERS, value: "4" }]]);
    expect(barRan()).toBe("Ran: klyro config set maxWorkingSessions 4");
    expect(barLine()).toContain("Time zone: ");
    expect(resultOf(WORKERS)?.textContent).toBe("Ran: klyro config set maxWorkingSessions 4");
    expect(resultOf(WORKERS)?.hasAttribute("role")).toBe(false);
    // The row's live region stays on the page, empty, for what the row itself says later.
    expect([...rowOf(WORKERS).querySelectorAll('p[role="status"]')].map((e) => e.textContent)).toEqual([""]);
    expect(undoOf(WORKERS)).toBeNull();
    expect(barSpoken()).toBe(`Ran: klyro config set maxWorkingSessions 4. Next: ${barLine()}`);
    expect(document.activeElement).toBe(line());
    type(ZONE, "Europe/Rome");
    expect(barRan()).toBeUndefined();
  });

  it("undoes one, from the bar and from a row, and sends nothing", async () => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "4");
    await click(barButton("Undo"));
    expect(field(WORKERS).value).toBe("3");
    expect(document.activeElement).toBe(field(WORKERS));
    expect(barLine()).toContain("Time zone: ");
    // A second click of a double click.
    await click(barButton("Undo"));
    expect(field(ZONE).value).toBe("Europe/Sofia");
    await click(undoOf(ZONE)!);
    expect(field(ZONE).value).toBe(settings.timeZone);
    expect(document.activeElement).toBe(field(ZONE));
    expect(barLine()).toBeUndefined();
    expect(posted()).toEqual([]);
  });
});

describe("one press", () => {
  it.each(["a double click", "two presses of Enter at once"])("sends one request for %s, and takes the next only later", async (how) => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "4");
    if (how === "a double click") {
      await click(barButton("Save"));
      await click(barButton("Save"));
    } else {
      await act(async () => {
        const button = barButton("Save");
        button.click();
        button.click();
      });
    }
    expect(changes().map((c) => c.key)).toEqual([WORKERS]);
    wait(499);
    await click(barButton("Save"));
    expect(changes()).toHaveLength(1);
    wait(1);
    await click(barButton("Save"));
    expect(changes().map((c) => c.key)).toEqual([WORKERS, ZONE]);
  });

  it("sends nothing right after a new saved value took the shown change away", async () => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "4");
    server.routes["GET /api/settings"] = { ...VIEW, settings: { ...VIEW.settings, maxWorkingSessions: 7 } };
    await act(async () => changed());
    await waitFor(() => expect(field(WORKERS).value).toBe("7"));
    expect(barLine()).toContain("Time zone: ");
    expect(barList()).toEqual([]);
    await click(barButton("Save"));
    await click(barButton("Undo"));
    expect(posted()).toEqual([]);
    expect(field(ZONE).value).toBe("Europe/Sofia");
  });

  it.each([false, true])("signs once, exactly the change it posts (over Tailscale: %s)", async (remote) => {
    const passkey = stubPasskey();
    await open("/settings?section=housekeeping", { remote });
    type(KEEP, "30");
    type(REPO, "o/r");
    await click(barButton("Save"));
    const change = { kind: "config", key: REPO, value: "o/r" };
    expect(server.confirm).toHaveBeenCalledOnce();
    expect(passkey.get).toHaveBeenCalledOnce();
    expect(posted()).toEqual([
      remote ? ["/api/sign/challenge", { action: { kind: "settings", change } }] : ["/api/admin/sign", { action: change }],
      ["/api/admin/config", { key: REPO, value: "o/r", assertion: { id: "fake-assertion" } }],
    ]);
  });

  it("signs nothing for a helper agent's model, whose row does not", async () => {
    const passkey = stubPasskey();
    await open("/settings?section=roles");
    const role = ROLES.roles.find((r) => r.kind === "agent")!;
    server.routes["POST /api/roles"] = { command: "klyro role set x", roles: { ...ROLES, roles: ROLES.roles.map((r) => (r === role ? { ...r, model: "opus" } : r)) } };
    fireEvent.change(field("sessions.agents", role.name), { target: { value: "opus" } });
    await click(barButton("Save"));
    expect(posted()).toEqual([["/api/roles", { kind: "set", role: role.name, key: "model", value: "opus" }]]);
    expect(passkey.get).not.toHaveBeenCalled();
  });
});

describe("while a save runs", () => {
  it.each(["accepted", "refused"])("an edit of another row changes neither the bar nor what is sent, and keeps the focus (%s)", async (how) => {
    await open();
    type(ZONE, "Europe/Sofia");
    type(WORKERS, "4");
    const answer = hold("POST /api/settings");
    await save();
    expect(barButton("Save").getAttribute("aria-busy")).toBe("true");
    expect([barButton("Undo"), field(WORKERS), undoOf(WORKERS)!, ...barList()].map((b) => b.disabled)).toEqual([true, true, true, true, true]);
    act(() => field(ZONE).focus());
    type(ZONE, "Europe/Rome");
    expect(barLine()).toBe("Most workers at once: 3 to 4");
    const done = { command: "klyro config set maxWorkingSessions 4", settings: { ...VIEW.settings, maxWorkingSessions: 4 } };
    await answer(how === "accepted" ? { command: done.command, settings: { ...VIEW, settings: done.settings } } : Promise.reject(new Error("locked")));
    expect(changes()).toEqual([{ kind: "config", key: WORKERS, value: "4" }]);
    expect(document.activeElement).toBe(field(ZONE));
    expect(field(ZONE).value).toBe("Europe/Rome");
    if (how === "accepted") return expect(barLine()).toContain("to Europe/Rome");
    expect([barLine(), barError(), barSpoken()]).toEqual(["Most workers at once: 3 to 4", "Not changed: locked", "Not changed: locked"]);
  });
});

describe("a save that does not go through", () => {
  it("sends nothing after a declined question, and gives the focus back to Save", async () => {
    await open("/settings?section=housekeeping");
    type(REPO, "o/r");
    server.agree = false;
    await save();
    expect(posted()).toEqual([]);
    expect([barLine()?.startsWith(settingLabel(REPO)), barError()]).toEqual([true, undefined]);
    expect(document.activeElement).toBe(barButton("Save"));
  });

  it("does not say an earlier result again after a declined question", async () => {
    stubPasskey();
    await open("/settings?section=housekeeping");
    const live = () => rowOf(REPO).querySelector('p[role="status"]')?.textContent;
    type(REPO, "o/r");
    await save();
    expect(resultOf(REPO)?.textContent).toMatch(/^Ran: /);
    expect(live()).toBe("");
    type(REPO, "o/other");
    server.agree = false;
    await save();
    expect(barLine()).toContain("to o/other");
    expect(live()).toBe("");
  });

  it.each(["a cancelled prompt", "a refusal"])("keeps the draft after %s, says why in the bar and the row, and lets the other be saved", async (how) => {
    const passkey = stubPasskey();
    await open();
    type(ZONE, "Europe/Sofia");
    type(REPO, "o/r");
    if (how === "a refusal") server.routes["POST /api/admin/config"] = fail(409, XSS);
    else passkey.get.mockRejectedValueOnce(dismissed());
    await save();
    expect(barError()).toMatch(how === "a refusal" ? /^Not changed: <b>x<\/b>$/ : /^Not changed: /);
    expect(document.querySelector(".setting-bar b")).toBeNull();
    expect(resultOf(REPO)?.textContent).toBe(barError());
    expect(barSpoken()).toBe(barError());
    expect(field(REPO).value).toBe("o/r");
    expect(document.activeElement).toBe(barButton("Save"));
    await click(barList()[0]!);
    expect(barError()).toBeUndefined();
    await save();
    expect(changes().at(-1)).toEqual({ kind: "config", key: ZONE, value: "Europe/Sofia" });
    expect(barLine()?.startsWith(settingLabel(REPO))).toBe(true);
  });
});

describe("an accepted runtime of a role", () => {
  it.each(["held back", "failing"])("leaves the bar and the row at once with the next read %s, and comes back on an edit", async (how) => {
    await open("/settings?section=roles");
    rowOf(MANAGER).closest("details")!.open = true;
    type(MANAGER, "second");
    if (how === "failing") for (const read of ["GET /api/settings", "GET /api/roles", "GET /api/admin/config"]) server.routes[read] = fail(500, "down");
    else hold("GET /api/settings");
    await save();
    expect(resultOf(MANAGER)?.textContent).toMatch(/^Ran: /);
    expect(barLine()).toBeUndefined();
    expect(rowOf(MANAGER).querySelector(".pending")).toBeNull();
    expect(field(MANAGER).value).toBe("second");
    expect(document.activeElement).toBe(field(MANAGER));
    type(MANAGER, "");
    expect(barLine()).toBe("Manager runtime: second to Default (claude-code)");
    await click(barButton("Undo"));
    expect(field(MANAGER).value).toBe("second");
  });
});

describe("what an accepted change says once the bar goes", () => {
  it("is on its row while that shows, and in the hidden line", async () => {
    await open();
    type(WORKERS, "4");
    await save();
    expect(barLine()).toBeUndefined();
    expect(barSpoken()).toBe("Ran: klyro config set maxWorkingSessions 4");
    expect(toasts()).toEqual([]);
    expect(document.activeElement).toBe(field(WORKERS));
  });

  it("is a toast in another section, where the heading takes the focus", async () => {
    await open();
    type(WORKERS, "4");
    await tab("History");
    await save();
    expect(toasts()).toEqual(["Ran: klyro config set maxWorkingSessions 4"]);
    expect(barSpoken()).toBe("");
    expect(document.activeElement).toBe(heading());
  });

  it("leaves Undo's focus on the heading there too", async () => {
    await open();
    type(WORKERS, "4");
    await tab("History");
    await click(barButton("Undo"));
    expect(document.activeElement).toBe(heading());
    expect(field(WORKERS).value).toBe("3");
  });
});

describe("the page around the bar", () => {
  it("takes a change out with a row that leaves the page", async () => {
    await open("/settings?section=roles");
    const row = "sessions.manager.autoCompactPercent";
    type(row, "60");
    expect(barLine()).toContain("to 60");
    const { manager } = VIEW.settings;
    server.routes["GET /api/settings"] = { ...VIEW, settings: { ...VIEW.settings, manager: { ...manager, choices: { ...manager.choices, autoCompact: false } } } };
    await act(async () => changed());
    await waitFor(() => expect(barLine()).toBeUndefined());
  });

  it("says a change once in the hidden line while the owner types", async () => {
    await open();
    const heard: string[] = [];
    const observer = new MutationObserver(() => heard.push(barSpoken() ?? ""));
    observer.observe(document.querySelector("[data-bar-status]")!, { childList: true, characterData: true, subtree: true });
    for (let n = 1; n <= 10; n++) await act(async () => type(ZONE, "Europe/Rome".slice(0, n)));
    expect(heard).toHaveLength(1);
    await act(async () => type(ZONE, "Europe/Rome"));
    await save();
    expect(heard.filter((text) => text.startsWith("Ran: "))).toEqual(["Ran: klyro config set timeZone Europe/Rome"]);
    observer.disconnect();
  });

  it("shows markup in a value as text, in the bar and its list", async () => {
    await open();
    type(ZONE, XSS);
    type("snapshots.dir", `/${XSS}`);
    expect([barLine(), barCommand()].join()).toContain(XSS);
    expect(barList().map((b) => b.textContent).join()).toContain(XSS);
    expect(document.querySelector(".setting-bar b")).toBeNull();
  });

  it("keeps the bar above a phone's navigation and the page's scroll clear of both, until the bar goes", async () => {
    const height = (element: Element) => (element.matches("header.side") ? 60 : element.matches(".setting-bar") ? 100 : 0);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { height: height(this), width: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const root = document.documentElement.style;
    await open("/settings?section=general", { narrow: true });
    type(WORKERS, "4");
    expect(document.querySelector<HTMLElement>(".setting-bar")?.style.bottom).toBe("60px");
    expect(root.scrollPaddingBottom).toBe("160px");
    type(WORKERS, "3");
    expect(root.scrollPaddingBottom).toBe("");
    type(WORKERS, "4");
    cleanup();
    expect(root.scrollPaddingBottom).toBe("");
  });
});

describe("reduce", () => {
  const change = (id: string, to = "2"): Change => ({ id, label: id, from: "1", to, command: `set ${id} ${to}`, busy: false, handle: { save: async () => undefined, undo: () => {}, row: { current: null } } });
  const put = (id: string, to?: string): Act => ({ kind: "put", change: change(id, to), edited: true });
  const drop = (id: string): Act => ({ kind: "drop", id, edited: false });
  const start = (id: string): Act => ({ kind: "start", id });
  const end = (id: string, done: { text: string; error: boolean } | undefined, rowShows = false): Act => ({ kind: "end", id, done, row: null, rowShows, fromSave: true });
  const RAN = { text: "Ran: x", error: false };
  const REFUSED = { text: "Not changed: x", error: true };
  const run = (...acts: Act[]): State => acts.reduce(reduce, EMPTY);
  /** What the owner sees and hears, and where the focus goes. */
  const seen = ({ changes, shown, saving, said, spoken, toast, swapped, focus }: State) => ({ ids: changes.map(({ id }) => id).join(), shown, saving, said: said?.text, spoken, toast: toast?.text, swapped: swapped !== undefined, to: focus?.to });
  type Seen = ReturnType<typeof seen>;
  const BASE: Seen = { ids: "a,b", shown: "b", saving: undefined, said: undefined, spoken: "b: 1 to 2", toast: undefined, swapped: false, to: undefined };
  /** What shows once `b` has gone. */
  const NEXT: Partial<Seen> = { ids: "a", shown: "a", spoken: "a: 1 to 2", swapped: true };

  it.each<[string, Act[], Partial<Seen>]>([
    ["shows the change edited last", [], {}],
    ["says no line again for another value of the same change", [put("b", "3")], {}],
    ["shows the chosen one", [{ kind: "choose", id: "a" }], { shown: "a", spoken: "a: 1 to 2" }],
    ["shows the first of the others when the shown one goes", [drop("b")], NEXT],
    ["ignores a change it does not have", [drop("c")], {}],
    ["keeps the saved one while another is edited", [start("b"), put("a", "3")], { saving: "b", spoken: "" }],
    ["shows the next after an accepted save", [start("b"), end("b", RAN)], { ...NEXT, said: "Ran: x", spoken: "Ran: x. Next: a: 1 to 2", to: "bar" }],
    ["keeps the change and its refusal", [start("b"), end("b", REFUSED)], { said: "Not changed: x", spoken: "Not changed: x", to: "save" }],
    ["says nothing after a declined question", [start("b"), end("b", undefined)], { spoken: "", to: "save" }],
    ["forgets a refusal with its change", [start("b"), end("b", REFUSED), drop("b")], { ...NEXT, to: "save" }],
    ["forgets a refusal at an edit", [start("b"), end("b", REFUSED), put("b", "3")], { spoken: "Not changed: x", to: "save" }],
    ["says a refusal in a toast when its row left meanwhile", [start("b"), drop("b"), end("b", REFUSED)], { ...NEXT, toast: "Not changed: x", to: "bar" }],
    ["gives the focus to the row on Undo", [{ kind: "undo", row: null }], { to: "row" }],
  ])("%s", (_, acts, want) => {
    expect(seen(run(put("a"), put("b"), ...acts))).toEqual({ ...BASE, ...want });
  });

  it("keeps the rules written at State through every five acts the page can send", () => {
    /** What the page can send in a state: the list, Save and Undo are off while a save runs, and only a running save ends. */
    const next = ({ changes, shown, saving }: State): Act[] => [
      ...["a", "b"].flatMap((id) => [put(id), { ...put(id), edited: false } as Act, drop(id), { ...drop(id), edited: true } as Act]),
      ...(saving !== undefined
        ? [end(saving, RAN), end(saving, RAN, true), end(saving, REFUSED), end(saving, undefined)]
        : [...changes.map(({ id }): Act => ({ kind: "choose", id })), ...(shown === undefined ? [] : [start(shown), { kind: "undo", row: null } as Act])]),
    ];
    const broken = new Set<string>();
    const check = (rule: string, holds: boolean) => void (holds || broken.add(rule));
    let steps = 0;
    const walk = (was: State, depth: number): void => {
      if (depth === 0) return;
      for (const act of next(was)) {
        const now = reduce(was, act);
        const ids = now.changes.map(({ id }) => id);
        steps++;
        check("shown is one of the changes", now.shown === undefined ? ids.length === 0 : ids.includes(now.shown));
        check("saving is the one shown, with nothing said", now.saving === undefined || (now.saving === now.shown && now.said === undefined));
        check("left only while saving", !now.left || now.saving !== undefined);
        check("said and toast are never both set", now.said === undefined || now.toast === undefined);
        if (now.shown !== was.shown) {
          check("a refusal goes with its change", now.said?.error !== true);
          const byOwner = act.kind === "choose" || (act.kind === "put" && act.edited);
          if (!byOwner && was.shown !== undefined) check("a swap gets a new number", now.swapped !== undefined && now.swapped !== was.swapped);
        }
        walk(now, depth - 1);
      }
    };
    walk(EMPTY, 5);
    expect([...broken]).toEqual([]);
    expect(steps).toBeGreaterThan(10_000);
  });

  it("leaves the last accepted change to its row, or says it in a toast when that does not show", () => {
    const last = (rowShows: boolean) => seen(run(put("a"), start("a"), end("a", RAN, rowShows)));
    expect(last(true)).toMatchObject({ ids: "", shown: undefined, spoken: "Ran: x", toast: undefined, to: "row" });
    expect(last(false)).toMatchObject({ ids: "", spoken: "", toast: "Ran: x", to: "row" });
  });
});
