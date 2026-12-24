// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const RUNNER = "runner.intervalMinutes";

const remoteView = (registered: boolean): RemoteView => ({
  enabled: false,
  login: null,
  localUrl: "http://localhost:6767/inbox",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: false,
});
const signInOff = { signIn: false, passkey: true, signedIn: false, recovery: "" };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let agree = true;
let confirm: ReturnType<typeof vi.fn>;

function asJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return JSON.stringify(value);
  }
}

beforeEach(() => {
  calls = [];
  agree = true;
  confirm = vi.fn(() => agree);
  stubFetch(
    () => routes,
    () => calls,
  );
  vi.stubGlobal("confirm", confirm);
  stubPasskey();
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const findRow = (key: string) => document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
function rowOf(key: string): HTMLElement {
  const row = findRow(key);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
}
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));

interface Setup {
  readonly path?: string;
  readonly values?: Readonly<Record<string, string>>;
  readonly passkey?: boolean;
  readonly view?: ConfigView;
}

/** Opens the page on a server that stores each value it is sent and answers the whole config. */
async function open({ path = "/settings?section=advanced", values = {}, passkey = true, view }: Setup = {}) {
  const saved: Record<string, string> = { ...values };
  routes = {
    "GET /api/identity": signInOff,
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/remote": remoteView(passkey),
    "GET /api/admin/config": view ?? configView(values, passkey),
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/admin/config": ({ key, value: text }: { key: string; value: string }) => {
      saved[key] = asJson(text);
      return { command: configCommand(key, text), config: configView(saved, passkey) };
    },
  };
  at(path);
  render(<App />);
  await waitFor(() => expect(findRow(RUNNER)).not.toBeNull());
  await screen.findByText("http://localhost:6767/inbox");
}

const part = () => screen.getByRole("heading", { level: 2, name: "Config file", hidden: true }).closest("section") as HTMLElement;
const text = () => part().querySelector("pre")?.textContent;

describe("the Config file section", () => {
  it("shows the file's text as the server sent it, both paths and how runtimes is changed, with no control", async () => {
    const file = '{\n  "version": 1,\n  "timeZone": "<img src=x>",\n  "gates": {}\n}';
    await open({ view: { ...configView(), configFile: "/home/o/config.json", stateDir: "/home/o/state", file } });
    expect(text()).toBe(file);
    for (const path of ["/home/o/config.json", "/home/o/state", "klyro config path"]) expect(within(part()).getByText(path)).toBeTruthy();
    expect(part().textContent).toContain("A key that is not in it has its default.");
    const help = SETTINGS_HELP.runtimes!;
    expect(within(part()).getByText(help.title)).toBeTruthy();
    expect(part().textContent).toContain(help.what);
    expect(part().textContent).toContain("Safety has a row for each setting of each runtime");
    expect(within(part()).getByText(configCommand("runtimes", '{"<id>":{"kind":"<kind>"}}'))).toBeTruthy();
    expect(part().querySelector("input, select, textarea, button")).toBeNull();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("shows {} for no file", async () => {
    await open();
    expect(text()).toBe("{}");
  });

  it("shows the error and no text when the read fails, also after one that worked", async () => {
    await open({ values: { timeZone: '"UTC"' } });
    expect(text()).toContain("UTC");
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await within(part()).findByText("config.json is broken")).toBeTruthy();
    expect(text()).toBeUndefined();
    cleanup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Config file" });
    expect(await within(part()).findByText("config.json is broken")).toBeTruthy();
    expect(text()).toBeUndefined();
  });

  it("shows the text of the answer to a change on another row, with no reload", async () => {
    await open();
    const reads = () => calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
    const before = reads();
    await click(screen.getByLabelText(SETTINGS_HELP["janitor.docker"]!.title));
    expect(text()).toBe('{\n  "janitor": {\n    "docker": false\n  }\n}');
    expect(reads()).toBe(before);
  });
});
