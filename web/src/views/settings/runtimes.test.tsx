// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRole } from "../../../../src/runtimes/choices";
import type { RolesView, SettingsView } from "../../../../src/web/shared";
import { type ConfigField, type ConfigView, configCommand } from "../../../../src/web/shared-admin";
import { settingHelp } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { chosen, fill, optionsOf } from "../../test-select";
import { settingLabel } from "./SettingRow";
import { barCommand, barLine, saveKey, saveOf } from "./test-bar";
import { BLIND_PICK_MODEL, configView, helperRoles, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

type Entry = Readonly<Record<string, unknown>> & { readonly kind: string };
const ADDRESS = "http://127.0.0.1:8080/v1";
const FOUR: Readonly<Record<string, Entry>> = {
  second: { kind: "claude-code" },
  cx: { kind: "codex" },
  desk: { kind: "local-pi", local: { server: "openai-compatible", model: "tiny", baseUrl: ADDRESS } },
};
/** What names a runtime, by key; null names none. */
const NAMES = ["sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime", "sessions.agentRuntimes.klyro-code-reviewer"];

let entries: Record<string, Entry>;
let names: Record<string, string | null>;
let allowPreview: boolean;
/** The id of a runtime that runs workers alone, if there is one. */
let workerOnly: string | undefined;
/** The id of a runtime without an OS sandbox, if there is one. */
let unsandboxed: string | undefined;
let passkey: boolean;
let calls: Call[];
let routes: Record<string, unknown>;
/** The names the secret store has. */
let stored: string[];
let agree: boolean;
let confirm: ReturnType<typeof vi.fn>;

const field = (key: string, type: ConfigField["type"], value: unknown, more: Partial<ConfigField> = {}): ConfigField => ({ key, group: key.split(".")[0] ?? key, type, nullable: false, value: JSON.stringify(value), set: true, signed: true, ...more });

/** The config view the server answers for the runtimes and names it holds now. */
function view(): ConfigView {
  const base = configView({ runtimes: JSON.stringify(entries) }, passkey);
  const own = Object.entries(entries).flatMap(([id, { kind, ...entry }]) => {
    const key = (setting: string) => `runtimes.${id}.${setting}`;
    if (kind === "opencode") return [field(key("command"), "string", entry.command ?? "opencode", { default: '"opencode"' }), field(key("provider"), "object", entry.provider)];
    if (kind === "local-pi") return [field(key("local"), "object", entry.local)];
    const command = field(key("command"), "string", entry.command ?? (kind === "codex" ? "codex" : "claude"), { default: kind === "codex" ? '"codex"' : '"claude"' });
    if (kind === "codex") return [command, ...(entry.localModel === undefined ? [] : [field(key("localModel"), "object", entry.localModel)])];
    const modes = field(key("permissionMode"), "enum", entry.permissionMode ?? null, { nullable: true, default: "null", choices: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] });
    return [command, modes, field(key("plugin"), "boolean", entry.plugin ?? true, { default: "true" })];
  });
  const named = Object.entries(names).map(([key, id]) => field(key, "string", id, { nullable: key !== "defaultRuntime" }));
  return { ...base, fields: [...base.fields, ...own, ...named, { ...BLIND_PICK_MODEL, value: JSON.stringify(model) }] };
}
let model: string | null;

function settings(): SettingsView {
  const { settings: base } = SETTINGS_VIEW;
  const ids = ["claude-code", ...Object.keys(entries)];
  const sessionIds = ids.filter((id) => (entries[id]?.kind ?? "claude-code") === "claude-code");
  const roleIds = { manager: sessionIds, worker: ids.filter((id) => sessionIds.includes(id) || id === workerOnly), triage: sessionIds, "track-author": sessionIds.filter((id) => id !== unsandboxed) };
  const own = (role: SessionRole) => ({ ...base[role], runtime: names[`sessions.${role}.runtime`] ?? null });
  const roles = { manager: own("manager"), worker: { ...base.worker, ...own("worker"), allowPreviewRuntime: allowPreview }, triage: own("triage"), "track-author": own("track-author") };
  return { ...SETTINGS_VIEW, settings: { ...base, ...roles, runtimes: { ids, sessionIds, roleIds, helperIds: ids, default: names.defaultRuntime ?? "claude-code", blindPick: names["inbox.blindPickRuntime"] ?? null } } };
}
const roles = (): RolesView => ({ passkey, maxAdditions: 100, roles: helperRoles() });

/** Stores a posted change as the server does. */
function store(key: string, value: string): void {
  let parsed: unknown = value;
  try {
    parsed = JSON.parse(value);
  } catch {
    // plain text
  }
  const [group, id = "", setting] = key.split(".");
  if (key === "inbox.blindPickModel") model = parsed as string | null;
  else if (key === "sessions.worker.allowPreviewRuntime") allowPreview = parsed === true;
  else if (group !== "runtimes") names[key] = parsed as string | null;
  else if (setting !== undefined) entries[id] = { ...(entries[id] as Entry), [setting]: parsed };
  else if (parsed === null) delete entries[id];
  else entries[id] = parsed as Entry;
}

beforeEach(() => {
  entries = { ...FOUR };
  names = { defaultRuntime: "claude-code", ...Object.fromEntries(NAMES.map((key) => [key, null])) };
  workerOnly = undefined;
  unsandboxed = undefined;
  allowPreview = false;
  model = null;
  passkey = true;
  stored = ["mail", "opencode-key", "klyro-push-x"];
  calls = [];
  agree = true;
  confirm = vi.fn(() => agree);
  routes = {
    "GET /api/settings": () => settings(),
    "GET /api/roles": () => roles(),
    "GET /api/admin/remote": () => ({ enabled: false, login: null, localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: passkey }, full: false }),
    "GET /api/admin/config": () => view(),
    "GET /api/environments": () => namesAnswer(),
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/admin/config": ({ key, value }: { key: string; value: string }) => {
      store(key, value);
      return { command: configCommand(key, value), config: view() };
    },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  vi.stubGlobal("confirm", confirm);
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get: async () => ({ toJSON: () => ({ id: "cred" }) }) }, configurable: true });
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const namesAnswer = () => ({ version: "v", passkey: "registered", environments: [], bindings: [], stored });
const reads = () => calls.filter((c) => c.path === "/api/environments").length;

const card = (id: string): HTMLElement | null => document.getElementById(`runtime-${id}`)?.closest("section") ?? null;
const cardOf = (id: string) => {
  const found = card(id);
  if (found === null) throw new Error(`no runtime ${id}`);
  return found;
};
const rowOf = (key: string) => {
  const row = document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
};
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const press = saveKey;
const input = (key: string) => within(rowOf(key)).getByLabelText(settingLabel(key)) as HTMLInputElement;
const type = fill;
const resultOf = (key: string) => rowOf(key).querySelector('p.status')?.textContent;
const bodies = () => calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body]);
/** The two requests of one signed change. */
const once = (key: string, value: string) => [
  ["/api/admin/sign", { action: { kind: "config", key, value } }],
  ["/api/admin/config", { key, value, assertion: { id: "cred" } }],
];
const question = (key: string) => settingHelp(key)?.confirm?.text;
const form = () => screen.getByRole("form", { name: "Add a runtime" });
const formField = (name: string) => within(form()).getByLabelText(`New runtime ${name}`) as HTMLInputElement;
const addButton = () => within(form()).getByRole("button", { name: "Add runtime" }) as HTMLButtonElement;
const formStatus = () => form().querySelector('[role="status"]')?.textContent;
const removeOf = (id: string) => within(cardOf(id)).queryByRole("button", { name: `Remove the runtime ${id}`, hidden: true }) as HTMLButtonElement | null;
const options = (label: string) => optionsOf(screen.getByLabelText(label)).map((o) => o.value);

const labels = (label: string) => optionsOf(screen.getByLabelText(label)).map((o) => o.label);

async function open(path = "/settings?section=safety", remote = false) {
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => expect(card("claude-code")).not.toBeNull());
  await waitFor(() => expect(document.querySelector('[data-setting="defaultRuntime"]')).not.toBeNull());
}

describe("the runtimes in Safety", () => {
  it("shows each with its id, its kind and exactly its settings, claude-code first", async () => {
    await open();
    const shown = [...document.querySelectorAll<HTMLElement>(".setting-runtime")].map((section) => [
      section.querySelector("h4")?.textContent,
      [...section.querySelectorAll<HTMLElement>("[data-setting]")].map((row) => row.dataset.setting?.split(".")[2]),
    ]);
    expect(shown).toEqual([
      ["claude-code claude-code", ["plugin", "permissionMode", "command"]],
      ["second claude-code", ["plugin", "permissionMode", "command"]],
      ["cx codex", ["command"]],
      ["desk local-pi", ["local"]],
    ]);
    expect(within(cardOf("claude-code")).getByText(/always exists/)).toBeTruthy();
    expect(removeOf("claude-code")).toBeNull();
    expect(within(rowOf("runtimes.desk.local")).queryByRole("button", { name: /Reset/ })).toBeNull();
  });

  it("shows a codex runtime's local model as text, with the command that changes it", async () => {
    const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
    entries = { own: { kind: "codex", localModel } };
    await open();
    const row = rowOf("runtimes.own.localModel");
    expect(row.querySelector(".setting-value")?.textContent).toBe(JSON.stringify(localModel));
    expect(within(row).getByText(`klyro config set runtimes.own.localModel '${JSON.stringify(localModel)}'`)).toBeTruthy();
    expect(row.querySelectorAll("input, .k-select, button")).toHaveLength(0);
  });

  it("asks before the guard of the second one is turned off, then signs and posts it once", async () => {
    await open();
    const key = "runtimes.second.plugin";
    agree = false;
    await click(input(key));
    expect(confirm).not.toHaveBeenCalled();
    await press(key);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(bodies()).toEqual([]);
    agree = true;
    await press(key);
    expect(bodies()).toEqual(once(key, "false"));
    expect(resultOf(key)).toBe(`Ran: klyro config set ${key} false`);
    expect(resultOf("runtimes.claude-code.plugin")).toBe("");
  });

  const local = (value: object) => JSON.stringify(value);
  it.each([
    ["runtimes.second.permissionMode", () => type(input("runtimes.second.permissionMode"), "plan"), "plan"],
    ["runtimes.second.command", () => type(input("runtimes.second.command"), "/opt/claude"), "/opt/claude"],
    ["runtimes.cx.command", () => type(input("runtimes.cx.command"), "codex-next"), "codex-next"],
    ["runtimes.desk.local", () => type(screen.getByLabelText("desk: Local server model"), "big"), local({ server: "openai-compatible", model: "big", baseUrl: ADDRESS })],
    ["runtimes.desk.local", () => type(screen.getByLabelText("desk: Local server server"), "rec"), local({ server: "rec", model: "flint" })],
  ])("asks once for a change of %s, keeps the draft on a no, and signs and posts it once on a yes", async (key, change, value) => {
    await open();
    change();
    agree = false;
    await press(key);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(bodies()).toEqual([]);
    expect(barCommand()).toBe(configCommand(key, value));
    agree = true;
    await press(key);
    expect(bodies()).toEqual(once(key, value));
    expect(resultOf(key)).toBe(`Ran: ${configCommand(key, value)}`);
  });

  it.each([
    ["runtimes.second.permissionMode", { second: { kind: "claude-code", permissionMode: "plan" } }, "null"],
    ["runtimes.second.command", { second: { kind: "claude-code", command: "/opt/x" } }, "claude"],
    ["runtimes.cx.command", { cx: { kind: "codex", command: "/opt/x" } }, "codex"],
  ])("asks once for a Reset of %s too", async (key, saved, value) => {
    entries = { ...entries, ...saved };
    await open();
    await click(within(rowOf(key)).getByRole("button", { name: `Reset ${settingLabel(key)} to default` }));
    await press(key);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(bodies()).toEqual(once(key, value));
  });

  it("says only that a local server changed, and Undo or the saved model takes the bar away", async () => {
    const key = "runtimes.desk.local";
    const field = () => screen.getByLabelText("desk: Local server model") as HTMLInputElement;
    const gone = () => expect([barLine(), rowOf(key).querySelector(".pending"), bodies()]).toEqual([undefined, null, []]);
    const change = () => {
      type(field(), "big");
      expect([barLine(), barCommand()]).toEqual([`${settingLabel(key)}: changed`, configCommand(key, local({ server: "openai-compatible", model: "big", baseUrl: ADDRESS }))]);
      expect(rowOf(key).querySelector(".pending")?.textContent).toContain(settingHelp(key)?.when);
      expect(within(rowOf(key)).queryByRole("button", { name: "Save" })).toBeNull();
    };
    await open();
    change();
    await click(within(rowOf(key)).getByRole("button", { name: `Undo ${settingLabel(key)}` }));
    gone();
    expect(field().value).toBe("tiny");
    change();
    type(field(), "tiny");
    gone();
  });

  it("offers no Save for a local server the server would refuse", async () => {
    await open();
    type(screen.getByLabelText("desk: Local server address"), "http://example.com/v1");
    expect(saveOf("runtimes.desk.local")).toBeNull();
    expect(within(rowOf("runtimes.desk.local")).getByText(/^Must be an address on this machine/)).toBeTruthy();
  });

  it("shows markup and long names as text", async () => {
    const long = "x".repeat(160);
    entries = { second: { kind: "claude-code", command: "/opt/<img src=x>" }, desk: { kind: "local-pi", local: { server: "openai-compatible", model: long, baseUrl: ADDRESS } } };
    await open();
    expect(input("runtimes.second.command").value).toBe("/opt/<img src=x>");
    expect((screen.getByLabelText("desk: Local server model") as HTMLInputElement).value).toBe(long);
    type(formField("id"), "<img src=x>");
    expect(formField("id").value).toBe("<img src=x>");
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("opens at a row by its address and by a search, and at Safety alone for an id that is not configured", async () => {
    await open("/settings?setting=runtimes.second.command");
    const section = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    await waitFor(() => expect(document.activeElement).toBe(input("runtimes.second.command")));
    expect(section()).toBe("Safety");
    type(screen.getByLabelText("Find a setting"), "cx command");
    await click(screen.getByRole("link", { name: "cx: Command" }));
    expect(document.activeElement).toBe(input("runtimes.cx.command"));
    cleanup();
    await open("/settings?setting=runtimes.nope.command");
    expect(section()).toBe("Safety");
    expect(rowOf("runtimes.second.command").contains(document.activeElement)).toBe(false);
    expect(bodies()).toEqual([]);
  });

  it("shows no runtime, form or Remove while the config is not read", async () => {
    for (const answer of [() => new Promise(() => {}), fail(500, "no config")]) {
      routes["GET /api/admin/config"] = answer;
      at("/settings?section=safety");
      render(<App />);
      await screen.findByLabelText("Default runtime");
      expect(document.querySelector(".setting-runtime")).toBeNull();
      expect(screen.queryByRole("form", { name: "Add a runtime" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Remove the runtime/ })).toBeNull();
      cleanup();
    }
  });
});

describe("the form that adds a runtime", () => {
  const fillForm = (id: string, kind: string, more: Readonly<Record<string, string>> = {}) => {
    type(formField("id"), id);
    type(formField("kind"), kind);
    for (const [name, value] of Object.entries(more)) type(formField(name), value);
  };

  it.each([
    ["claude-code", {}, { kind: "claude-code" }, "claude"],
    ["claude-code", { command: "/opt/claude" }, { kind: "claude-code", command: "/opt/claude" }, "/opt/claude"],
    ["codex", {}, { kind: "codex" }, "codex"],
    ["local-pi", {}, { kind: "local-pi", local: { server: "rec", model: "flint" } }, "rec"],
    ["local-pi", { server: "openai-compatible", model: "m", address: ADDRESS }, { kind: "local-pi", local: { server: "openai-compatible", model: "m", baseUrl: ADDRESS } }, "pi"],
  ])("posts one signed %s entry as typed (%j), after one question", async (kind, more, entry, program) => {
    await open();
    fillForm("new-one", kind, more);
    agree = false;
    await click(addButton());
    const asked = String(confirm.mock.calls[0]?.[0]);
    expect(confirm).toHaveBeenCalledTimes(1);
    for (const text of [`the program ${program} as you`, "runs it at once to check it", "new-one", "Nothing uses it until a role, a helper agent, the default runtime or the blind pick names it"]) expect(asked).toContain(text);
    expect(asked.includes("klyro local-ask")).toBe(kind === "local-pi");
    expect(bodies()).toEqual([]);
    expect(formField("id").value).toBe("new-one");
    agree = true;
    await click(addButton());
    expect(bodies()).toEqual(once("runtimes.new-one", JSON.stringify(entry)));
    expect(formField("id").value).toBe("");
    expect(chosen(formField("kind"))).toBe("claude-code");
    expect(formField("command").value).toBe("");
    expect(cardOf("new-one").querySelectorAll("[data-setting]")).toHaveLength(kind === "claude-code" ? 3 : 1);
    // The lists of Roles have it too, with no event and no poll.
    await waitFor(() => expect(options("Blind pick runtime")).toContain("new-one"));
    expect(options("Worker runtime").includes("new-one")).toBe(kind === "claude-code");
  });

  it.each(["second", "claude-code", "Second", "2nd", "constructor"])("shows an error for the id %s and sends nothing", async (id) => {
    await open();
    fillForm(id, "codex");
    expect(formField("id").getAttribute("aria-invalid")).toBe("true");
    expect(addButton().disabled).toBe(true);
    await act(async () => void fireEvent.submit(form()));
    expect(confirm).not.toHaveBeenCalled();
    expect(bodies()).toEqual([]);
  });

  it("shows the server's refusal and keeps what was typed", async () => {
    await open();
    routes["POST /api/admin/config"] = fail(409, "a runtime with this id is there");
    fillForm("new-one", "codex", { command: "/opt/codex" });
    await click(addButton());
    expect(formStatus()).toBe("Not changed: a runtime with this id is there");
    expect([formField("id").value, chosen(formField("kind")), formField("command").value]).toEqual(["new-one", "codex", "/opt/codex"]);
    expect(card("new-one")).toBeNull();
  });
});

describe("an OpenCode runtime", () => {
  const PROVIDER = { api: "anthropic", model: "m-1", secret: "opencode-key" };
  const KEY = "runtimes.oc.provider";
  const LOOKS_LIKE_A_KEY = "This looks like an API key. Store it with klyro secret set <name>.";
  const COULD_NOT_READ = "Klyro could not read the names of the stored secrets. Type the name; klyro secret list in a terminal shows them.";
  const COULD_NOT_LIST = "Klyro could not list the stored secrets; klyro secret list says why.";
  const part = (name: string) => within(rowOf(KEY)).getByLabelText(`oc: Provider ${name}`) as HTMLInputElement;
  const parts = () => [chosen(part("provider")), part("model").value, chosen(part("key"))];
  const again = (within_: HTMLElement) => within(within_).getByRole("button", { name: /^Read the names again/ }) as HTMLButtonElement;
  const describedBy = (field: HTMLElement) => (field.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent).join("|");
  const said = () => document.querySelector('[role="status"][data-names-status]')?.textContent;
  const withCard = () => void (entries = { ...entries, oc: { kind: "opencode", provider: PROVIDER } });
  const settled = (field: () => HTMLInputElement) => waitFor(() => expect(field().disabled).toBe(false));
  const openForm = async () => {
    await open();
    type(formField("id"), "oc");
    type(formField("kind"), "opencode");
    await settled(() => formField("key"));
  };
  const openCard = async () => {
    withCard();
    await open();
    await settled(() => part("key"));
  };

  it("is offered in the form as every kind is, and only it has a provider, a model and a key", async () => {
    await open();
    expect(optionsOf(formField("kind")).map((o) => o.value)).toEqual(["claude-code", "codex", "local-pi", "opencode"]);
    const shown = () => ["command", "provider", "model", "key"].filter((name) => within(form()).queryByLabelText(`New runtime ${name}`) !== null);
    for (const kind of ["codex", "local-pi", "claude-code"]) {
      type(formField("kind"), kind);
      expect(shown(), kind).toEqual(kind === "local-pi" ? ["model"] : ["command"]);
    }
    expect(reads()).toBe(0);
    type(formField("kind"), "opencode");
    expect(shown()).toEqual(["command", "provider", "model", "key"]);
    expect(describedBy(formField("command"))).toContain("It must be OpenCode's own program file, not a script around it.");
    expect(chosen(formField("provider"))).toBe("anthropic");
    expect(formField("model").value).toBe("");
    expect(describedBy(formField("model"))).toBe("The model's id at that provider");
    expect(formField("key").disabled).toBe(true);
    expect(describedBy(formField("key"))).toContain("Klyro is reading the names of the stored secrets.");
    await settled(() => formField("key"));
    expect(optionsOf(formField("key")).map((o) => o.label)).toEqual(["Choose…", "mail", "opencode-key"]);
    expect(describedBy(formField("key"))).toBe("Never put the key itself here. Store it in a terminal with klyro secret set <name>.|Stored secrets to choose from: 2.");
    expect(said()).toBe("Stored secrets to choose from: 2.");
    // Another kind and back: the names stay.
    type(formField("kind"), "codex");
    type(formField("kind"), "opencode");
    expect(reads()).toBe(1);
  });

  it.each([
    ["", {}],
    ["/opt/opencode", { command: "/opt/opencode" }],
  ])("is added with one question and one signed entry, with the command %j", async (command, more) => {
    await openForm();
    type(formField("command"), command);
    type(formField("provider"), "openai");
    type(formField("model"), " m-2 ");
    type(formField("key"), "opencode-key");
    agree = false;
    await click(addButton());
    const asked = String(confirm.mock.calls[0]?.[0]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(asked).toContain(`the program ${command === "" ? "opencode" : command} as you, for the runtime oc,`);
    expect(asked).toContain("Once something uses it, what it sends goes to openai's API as the model m-2, is billed to the key stored as opencode-key, and no real OpenCode has run it.");
    expect(bodies()).toEqual([]);
    agree = true;
    await click(addButton());
    expect(bodies()).toEqual(once("runtimes.oc", JSON.stringify({ kind: "opencode", ...more, provider: { api: "openai", model: "m-2", secret: "opencode-key" } })));
    expect([formField("id").value, chosen(formField("kind"))]).toEqual(["", "claude-code"]);
    expect(parts()).toEqual(["openai", "m-2", "opencode-key"]);
    type(formField("kind"), "opencode");
    expect([formField("command").value, chosen(formField("provider")), formField("model").value, chosen(formField("key"))]).toEqual(["", "anthropic", "", ""]);
    expect(reads()).toBe(1);
  });

  it("cannot be added until each field is valid, and a refusal of the server keeps them all", async () => {
    await openForm();
    expect(addButton().disabled).toBe(true);
    type(formField("model"), "m-2");
    expect(addButton().disabled).toBe(true);
    type(formField("key"), "mail");
    expect(addButton().disabled).toBe(false);
    for (const [name, bad, good] of [["model", "a/b", "m-2"], ["model", "", "m-2"], ["key", "", "mail"], ["command", "a b", "/opt/oc"]] as const) {
      type(formField(name), bad);
      expect(addButton().disabled, `${name} ${bad}`).toBe(true);
      expect(formField(name).getAttribute("aria-invalid"), `${name} ${bad}`).toBe(bad === "" ? null : "true");
      type(formField(name), good);
      expect(addButton().disabled, `${name} ${good}`).toBe(false);
    }
    routes["POST /api/admin/config"] = fail(409, "no");
    await click(addButton());
    expect(formStatus()).toBe("Not changed: no");
    expect([formField("id").value, chosen(formField("kind")), formField("command").value, formField("model").value, chosen(formField("key"))]).toEqual(["oc", "opencode", "/opt/oc", "m-2", "mail"]);
  });

  it.each([
    ["a failed read", () => fail(500, "no"), COULD_NOT_READ],
    ["an answer without the names", () => ({ ...namesAnswer(), stored: undefined }), COULD_NOT_LIST],
    ["an answer that is not Klyro's", () => ({}), COULD_NOT_READ],
  ])("takes the key's name as text after %s", async (_, answer, line) => {
    const given = answer();
    routes["GET /api/environments"] = given;
    await openForm();
    const field = formField("key");
    expect(field.matches("input")).toBe(true);
    expect(describedBy(field)).toContain(line);
    expect(said()).toBe(line);
    type(formField("model"), "m-2");
    for (const [name, error] of [["Mail", /^Must be a secret's name/], ["klyro-push-x", /Klyro's own secrets/], ["sk-made-up", /^This looks like an API key/]] as const) {
      type(field, name);
      expect(describedBy(field).split("|").at(-1)).toMatch(error);
      expect(form().querySelector(".pending code")).toBeNull();
      await act(async () => void fireEvent.submit(form()));
    }
    expect(bodies()).toEqual([]);
    type(field, " mail ");
    await click(addButton());
    expect(bodies()).toEqual(once("runtimes.oc", JSON.stringify({ kind: "opencode", provider: { api: "anthropic", model: "m-2", secret: "mail" } })));
  });

  it("shows the empty choice alone while no secret is stored", async () => {
    stored = [];
    await openForm();
    expect(optionsOf(formField("key")).map((o) => o.label)).toEqual(["Choose…"]);
    expect(describedBy(formField("key"))).toContain("klyro secret set <name>");
  });

  it("reads the names again on a press, and keeps what was typed and picked", async () => {
    await openForm();
    type(formField("model"), "m-2");
    type(formField("key"), "mail");
    stored = ["later", "opencode-key"];
    await click(again(form()));
    expect(reads()).toBe(2);
    expect(optionsOf(formField("key")).map((o) => o.label)).toEqual(["Choose…", "mail (not stored)", "later", "opencode-key"]);
    expect([formField("id").value, formField("model").value, chosen(formField("key"))]).toEqual(["oc", "m-2", "mail"]);
    routes["GET /api/environments"] = fail(500, "no");
    await click(again(form()));
    expect(formField("key").value).toBe("mail");
    type(formField("key"), "typed");
    routes["GET /api/environments"] = () => namesAnswer();
    await click(again(form()));
    expect(optionsOf(formField("key")).map((o) => o.label)).toEqual(["Choose…", "typed (not stored)", "later", "opencode-key"]);
    expect(addButton().disabled).toBe(false);
  });

  it("reads the names once for two cards and the form, and again when Safety is shown again, where an older answer counts no more", async () => {
    withCard();
    entries = { ...entries, oc2: { kind: "opencode", provider: { ...PROVIDER, secret: "mail" } } };
    const answers: ((names: string[]) => void)[] = [];
    routes["GET /api/environments"] = () => new Promise((resolve) => answers.push((names) => resolve({ ...namesAnswer(), stored: names })));
    await open();
    type(formField("kind"), "opencode");
    expect(reads()).toBe(1);
    const tab = (name: string) => click(screen.getByRole("tab", { name }));
    await tab("Roles");
    await tab("Safety");
    expect(reads()).toBe(2);
    await act(async () => answers[1]?.(["new"]));
    await act(async () => answers[0]?.(["old"]));
    expect(optionsOf(formField("key")).map((o) => o.label)).toEqual(["Choose…", "new"]);
    expect(optionsOf(part("key")).map((o) => o.label)).toEqual(["Choose…", "opencode-key (not stored)", "new"]);
    expect(document.querySelectorAll("[data-names-status]")).toHaveLength(1);
  });

  it("reads no names before Safety shows", async () => {
    withCard();
    await open("/settings?section=roles");
    expect(reads()).toBe(0);
  });

  it.each([
    ["provider", "openai", "anthropic", { api: "openai" }],
    ["model", " m-2 ", " m-1", { model: "m-2" }],
    ["key", "mail", "opencode-key", { secret: "mail" }],
  ])("changes the %s on its card with one question, and saves the whole value", async (name, next, saved, changed) => {
    await openCard();
    expect(parts()).toEqual(["anthropic", "m-1", "opencode-key"]);
    expect(input("runtimes.oc.command").value).toBe("opencode");
    expect(within(rowOf(KEY)).queryByRole("button", { name: /Reset/ })).toBeNull();
    expect(saveOf(KEY)).toBeNull();
    type(part(name), next);
    expect(saveOf(KEY)).not.toBeNull();
    type(part(name), saved);
    expect(barLine()).toBeUndefined();
    type(part(name), next);
    await click(within(rowOf(KEY)).getByRole("button", { name: "Undo oc: Provider" }));
    expect([barLine(), parts()]).toEqual([undefined, ["anthropic", "m-1", "opencode-key"]]);
    type(part(name), next);
    const value = { ...PROVIDER, ...changed };
    await press(KEY);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(`${question(KEY)} It goes to ${value.api}'s API as the model ${value.model}, with the key stored as ${value.secret}.`);
    expect(bodies()).toEqual(once(KEY, JSON.stringify(value)));
    expect(resultOf(KEY)).toBe(`Ran: ${configCommand(KEY, JSON.stringify(value))}`);
  });

  it("sends nothing from its card after a no", async () => {
    await openCard();
    type(part("model"), "m-2");
    agree = false;
    await press(KEY);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(bodies()).toEqual([]);
    expect(part("model").value).toBe("m-2");
  });

  it("keeps a saved name that is not stored when only the model changes", async () => {
    stored = ["mail"];
    await openCard();
    expect(optionsOf(part("key")).map((o) => o.label)).toEqual(["Choose…", "opencode-key (not stored)", "mail"]);
    type(part("model"), "m-2");
    await press(KEY);
    expect(bodies()).toEqual(once(KEY, JSON.stringify({ ...PROVIDER, model: "m-2" })));
  });

  it("refuses a text that starts as an API key does, and shows no command with it", async () => {
    const pasted = "sk-made-up";
    routes["GET /api/environments"] = fail(500, "no");
    withCard();
    await open();
    await waitFor(() => expect(part("key").matches("input")).toBe(true));
    for (const name of ["model", "key"]) {
      type(part(name), pasted);
      expect(describedBy(part(name)).split("|").at(-1)).toBe(LOOKS_LIKE_A_KEY);
      expect([barCommand(), saveOf(KEY)]).toEqual([undefined, null]);
      type(part(name), name === "model" ? "m-1" : "opencode-key");
    }
    type(formField("id"), "new-one");
    type(formField("kind"), "opencode");
    type(formField("key"), "mail");
    type(formField("model"), pasted);
    expect(describedBy(formField("model"))).toContain(LOOKS_LIKE_A_KEY);
    expect(addButton().disabled).toBe(true);
    await act(async () => void fireEvent.submit(form()));
    expect([...document.querySelectorAll("code")].filter((code) => code.textContent?.includes(pasted))).toEqual([]);
    expect(bodies()).toEqual([]);
  });

  it("is text on the Tailscale page, which has no form and reads no names", async () => {
    withCard();
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    routes["GET /api/admin/remote"] = { enabled: true, login: null, localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: true }, full: true };
    await open(undefined, true);
    await waitFor(() => expect(within(rowOf(KEY)).getByText("Change this on Klyro's Mac.")).toBeTruthy());
    expect(rowOf(KEY).querySelector(".setting-value")?.textContent).toBe(JSON.stringify(PROVIDER));
    expect(rowOf(KEY).querySelectorAll("input, .k-select, button")).toHaveLength(0);
    expect(screen.queryByRole("form", { name: "Add a runtime" })).toBeNull();
    expect(reads()).toBe(0);
  });
});

describe("removing a runtime", () => {
  it("lists what names it with links, and cannot be pressed", async () => {
    const using = ["defaultRuntime", "sessions.worker.runtime", "inbox.blindPickRuntime", "sessions.agentRuntimes.klyro-code-reviewer"];
    for (const key of using) names[key] = "second";
    await open();
    const links = within(cardOf("second").querySelector(".setting-remove") as HTMLElement).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")]).sort()).toEqual(using.map((key) => [settingLabel(key), `/settings?setting=${key}`]).sort());
    expect(removeOf("second")?.disabled).toBe(true);
    await click(removeOf("second") as HTMLElement);
    expect(confirm).not.toHaveBeenCalled();
    expect(bodies()).toEqual([]);
    expect(removeOf("cx")?.disabled).toBe(false);
    await click(links.find((a) => a.textContent === settingLabel("defaultRuntime")) as HTMLElement);
    expect(document.activeElement).toBe(input("defaultRuntime"));
  });

  it.each(["second", "cx", "desk"])("asks once, posts null once and shows %s no more", async (id) => {
    await open();
    agree = false;
    await click(removeOf(id) as HTMLElement);
    expect(String(confirm.mock.calls[0]?.[0])).toContain(`Remove the runtime ${id}? Its settings are gone.`);
    expect(String(confirm.mock.calls[0]?.[0]).includes("klyro local-ask")).toBe(id === "desk");
    expect(bodies()).toEqual([]);
    agree = true;
    await click(removeOf(id) as HTMLElement);
    expect(bodies()).toEqual(once(`runtimes.${id}`, "null"));
    expect(card(id)).toBeNull();
    expect(screen.getByText(`Ran: klyro config set runtimes.${id} null`)).toBe(document.activeElement);
    await waitFor(() => expect(options("Blind pick runtime")).not.toContain(id));
  });

  it("shows why the server refused, and keeps the runtime", async () => {
    await open();
    routes["POST /api/admin/config"] = fail(400, "defaultRuntime names it");
    await click(removeOf("second") as HTMLElement);
    expect(cardOf("second").querySelector(".setting-remove .status")?.textContent).toBe("Not changed: defaultRuntime names it");
  });

  it("is off as soon as a role was given the runtime on this page", async () => {
    await open("/settings?section=roles");
    type(screen.getByLabelText("Worker runtime"), "second");
    await press("sessions.worker.runtime");
    await waitFor(() => expect(removeOf("second")?.disabled).toBe(true));
  });
});

it("says that a passkey is needed and sends nothing while there is none", async () => {
  passkey = false;
  await open();
  type(formField("id"), "new-one");
  await click(addButton());
  expect(formStatus()).toMatch(/^Not changed: runtimes\.new-one needs your passkey/);
  await click(removeOf("second") as HTMLElement);
  expect(cardOf("second").querySelector(".setting-remove .status")?.textContent).toMatch(/needs your passkey/);
  for (const [key, value] of [["runtimes.second.command", "/opt/x"], ["defaultRuntime", "second"]] as const) {
    type(input(key), value);
    await press(key);
    expect(resultOf(key), key).toMatch(/needs your passkey/);
  }
  expect(bodies()).toEqual([]);
});

describe("the preview switch", () => {
  const KEY = "sessions.worker.allowPreviewRuntime";
  const control = () => screen.getByRole("switch", { name: settingLabel(KEY) });

  it("stands right after the worker's runtime, also while the worker runs on Claude Code, and in no other role", async () => {
    await open("/settings?section=roles");
    const rows = [...document.querySelectorAll("[data-setting]")].map((row) => row.getAttribute("data-setting"));
    expect(rows[rows.indexOf("sessions.worker.runtime") + 1]).toBe(KEY);
    expect(rows.filter((key) => key?.endsWith("allowPreviewRuntime"))).toEqual([KEY]);
  });

  it("asks before it goes on and sends the signed change, and goes off without a question", async () => {
    await open("/settings?section=roles");
    await click(control());
    agree = false;
    await press(KEY);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(KEY));
    expect(bodies()).toEqual([]);
    agree = true;
    await press(KEY);
    expect(bodies()).toEqual(once(KEY, "true"));
    await waitFor(() => expect(resultOf(KEY)).toBe(`Ran: klyro config set ${KEY} true`));
    confirm.mockClear();
    await click(control());
    await press(KEY);
    expect(confirm).not.toHaveBeenCalled();
    expect(allowPreview).toBe(false);
  });
});

describe("the default runtime", () => {
  const KEY = "defaultRuntime";

  it("offers only runtimes that run sessions, asks once and shows its result on the row", async () => {
    await open("/settings?section=roles");
    expect(options("Default runtime")).toEqual(["claude-code", "second"]);
    type(input(KEY), "second");
    agree = false;
    await press(KEY);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(KEY));
    expect(bodies()).toEqual([]);
    agree = true;
    await press(KEY);
    expect(bodies()).toEqual(once(KEY, "second"));
    expect(resultOf(KEY)).toBe("Ran: klyro config set defaultRuntime second");
    await waitFor(() => expect(saveOf(KEY)).toBeNull());
  });

  it("shows and explains a saved one that runs no sessions, and sends nothing by itself", async () => {
    names[KEY] = "cx";
    await open("/settings?section=roles");
    expect(chosen(input(KEY))).toBe("cx");
    expect(options("Default runtime")).toEqual(["cx", "claude-code", "second"]);
    expect(within(rowOf(KEY)).getByText(/^cx runs no sessions, so/)).toBeTruthy();
    expect(saveOf(KEY)).toBeNull();
    expect(bodies()).toEqual([]);
  });

  it("shows and explains a saved one that runs workers alone", async () => {
    workerOnly = "cx";
    names[KEY] = "cx";
    await open("/settings?section=roles");
    expect(chosen(input(KEY))).toBe("cx");
    expect(labels("Default runtime")).toEqual(["cx (runs only worker sessions)", "claude-code", "second"]);
    expect(within(rowOf(KEY)).getByText("cx runs only worker sessions, so the other roles cannot start on it. Pick another runtime.")).toBeTruthy();
  });

  it("shows the server's refusal and keeps the draft", async () => {
    await open("/settings?section=roles");
    routes["POST /api/admin/config"] = fail(400, "second is gone");
    type(input(KEY), "second");
    await press(KEY);
    expect(resultOf(KEY)).toBe("Not changed: second is gone");
    expect(chosen(input(KEY))).toBe("second");
  });
});

describe("a session role's runtime", () => {
  it("offers one that runs workers alone to the worker, and not to the manager, the triage or as the default", async () => {
    workerOnly = "cx";
    await open("/settings?section=roles");
    expect(options("Worker runtime")).toEqual(["", "claude-code", "second", "cx"]);
    for (const label of ["Manager runtime", "Triage runtime", "Track author runtime"]) expect(options(label)).toEqual(["", "claude-code", "second"]);
    expect(options("Default runtime")).toEqual(["claude-code", "second"]);
  });

  it("keeps a saved one that cannot run the role selected, and says so", async () => {
    workerOnly = "cx";
    names["sessions.manager.runtime"] = "cx";
    await open("/settings?section=roles");
    expect(labels("Manager runtime")).toEqual(["Default (claude-code)", "cx (cannot run manager sessions)", "claude-code", "second"]);
    expect(chosen(input("sessions.manager.runtime"))).toBe("cx");
    expect(saveOf("sessions.manager.runtime")).toBeNull();
    expect(bodies()).toEqual([]);
  });

  it("shows a track author's saved one that has no sandbox, and offers it no more, while the default row stays as it is", async () => {
    unsandboxed = "second";
    names["sessions.track-author.runtime"] = "second";
    await open("/settings?section=roles");
    expect(labels("Track author runtime")).toEqual(["Default (claude-code)", "second (cannot run track-author sessions)", "claude-code"]);
    expect(options("Default runtime")).toEqual(["claude-code", "second"]);
  });

  it("signs and posts a change of the track author's", async () => {
    const key = "sessions.track-author.runtime";
    await open("/settings?section=roles");
    type(input(key), "second");
    await press(key);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(bodies()).toEqual(once(key, "second"));
  });
});

describe("the blind pick's model", () => {
  const KEY = "inbox.blindPickModel";

  it("posts null once emptied, and refuses what the server would not read as a name", async () => {
    model = "opus";
    await open("/settings?section=roles");
    for (const value of ["123", "true"]) {
      type(input(KEY), value);
      expect(within(rowOf(KEY)).getByText("Must be a model name, such as opus.")).toBeTruthy();
      expect(saveOf(KEY)).toBeNull();
    }
    type(input(KEY), "");
    await press(KEY);
    expect(bodies()).toEqual(once(KEY, "null"));
  });

  it("is a choice when the server gives choices, and needs no passkey to exist", async () => {
    passkey = false;
    routes["GET /api/admin/config"] = () => {
      const now = view();
      return { ...now, fields: now.fields.map((f) => (f.key === KEY ? { ...f, type: "enum", choices: ["m1", "m2"] } : f)) };
    };
    await open("/settings?section=roles");
    expect(options("Blind pick model")).toEqual(["", "m1", "m2"]);
    type(input(KEY), "m2");
    await press(KEY);
    expect(bodies()).toEqual([["/api/admin/config", { key: KEY, value: "m2" }]]);
  });
});
