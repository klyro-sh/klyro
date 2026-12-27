// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The Linear API key's row, in the whole Settings page: its state, Save and Remove, and where a typed key must not stay.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type LinearKeyStatus, type LinearKeyView, LINEAR_KEY_RULE } from "../../../../src/web/shared-linear-key";
import { App } from "../../App";
import { at, fail } from "../../test-fetch";
import { dismissed, flush, stubPasskey } from "../../test-passkey";
import { barList } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { configView, SETTINGS_VIEW } from "./test-defaults";

const server = useConfigServer();
const PATH = "/api/admin/linear-key";
const KEY = "fixture+typed/value=1";
// printf %s 'fixture+typed/value=1' | shasum -a 256
const DIGEST = "367d5e1ab35627ff663c44e5cd78f296be867d8271b8dbfc933551754c6fd555";
const TRACKS = ["linear:example:owner/app:APP-1"];

/** The row; it has no address, so its name finds it. */
const row = () => screen.getByText("Linear API key", { selector: ".setting-name" }).closest<HTMLElement>(".setting-row")!;
const field = () => within(row()).queryByLabelText<HTMLInputElement>("New Linear API key");
const button = (name: "Save" | "Remove") => within(row()).queryByRole<HTMLButtonElement>("button", { name: `${name} the Linear API key`, hidden: true });
const result = () => row().querySelector('[role="status"]')?.textContent;
const type = (value: string) => fireEvent.change(field()!, { target: { value } });
const reads = () => server.calls.filter((c) => c.path === PATH && c.body === undefined).length;
const sent = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
/** Until the change ended: the digest is worked out off the main thread, so no count of ticks is enough. */
const settled = () => waitFor(() => expect(field()!.disabled).toBe(false), { timeout: 10_000 });
const press = async (name: "Save" | "Remove") => {
  await click(button(name)!);
  await settled();
};
const signedSet = [
  ["/api/admin/sign", { action: { kind: "admin", action: { id: "linear-key-set", digest: DIGEST } } }],
  [PATH, { action: "linear-key-set", value: KEY, assertion: { id: "fake-assertion" } }],
];
const signedRemove = [
  ["/api/admin/sign", { action: { kind: "admin", action: { id: "linear-key-remove" } } }],
  [PATH, { action: "linear-key-remove", assertion: { id: "fake-assertion" } }],
];

/** Opens Settings on a server that keeps whether a key is set. */
async function open({ path = "/settings", passkey = true, status = { state: "none" }, ...rest }: { path?: string; passkey?: boolean; status?: LinearKeyStatus } & Partial<Omit<LinearKeyView, "status">> = {}) {
  let now = status;
  await server.open(path, { passkey });
  server.routes[`GET ${PATH}`] = () => ({ status: now, tracker: "github", tracks: [], ...rest });
  server.routes[`POST ${PATH}`] = ({ action }: { action: string }) => {
    now = { state: action === "linear-key-set" ? "set" : "none" };
    return { command: action === "linear-key-set" ? "klyro linear key set" : "klyro linear key remove", status: now };
  };
  // The page read the state from the helper's own route first.
  const tab = (name: string) => act(async () => void fireEvent.click(screen.getByRole("tab", { name })));
  await tab("Roles");
  await tab("General");
  await flush();
  server.calls.length = 0;
}

describe("the Linear API key's row", () => {
  it.each([
    [{ state: "set" }, "A Linear API key is set.", true],
    [{ state: "none" }, "No Linear API key is set.", false],
    [{ state: "problem", message: "linear.key must be a regular file only you can read." }, "linear.key must be a regular file only you can read.", true],
  ] as Array<[LinearKeyStatus, string, boolean]>)("shows the state %o, and Remove while there is a file", async (status, text, removable) => {
    await open({ status });
    expect(row().querySelector(".setting-text")?.textContent).toContain(text);
    expect(button("Remove") !== null).toBe(removable);
    expect(row().querySelector(".setting-more")?.textContent).toContain("klyro linear key set");
    // Above the team mapping, in Providers.
    expect(row().compareDocumentPosition(rowOf("providers.linear")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row().closest(".setting-list")?.querySelector("h3")?.textContent).toBe("Providers");
  });

  it("has a password field outside any form that asks a browser to keep nothing", async () => {
    await open();
    expect([field()!.type, field()!.autocomplete, field()!.closest("form")]).toEqual(["password", "new-password", null]);
  });

  it("signs the digest, sends the value once, empties the field and reads the state again", async () => {
    await open();
    expect(button("Save")!.disabled).toBe(true);
    type(` ${KEY} `);
    await press("Save");
    expect(sent()).toEqual(signedSet);
    expect(field()!.value).toBe("");
    expect(result()).toBe("Ran: klyro linear key set");
    expect(reads()).toBe(1);
    expect(row().textContent).toContain("A Linear API key is set.");
  });

  it("shows the warning of a change that counts", async () => {
    await open();
    server.routes[`POST ${PATH}`] = { command: "klyro linear key set", status: { state: "set" }, warning: "The change is made, but settings.log has no line for it: EACCES" };
    type(KEY);
    await press("Save");
    expect(result()).toBe("Ran: klyro linear key set. The change is made, but settings.log has no line for it: EACCES");
    expect(field()!.value).toBe("");
  });

  it.each(["two words", "a".repeat(513), "é", "  "])("refuses %j before it asks for the passkey", async (value) => {
    await open();
    const { get } = stubPasskey();
    type(value);
    await press("Save");
    expect(row().querySelector(".k-error")?.textContent).toBe(LINEAR_KEY_RULE);
    expect(get).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it.each([
    ["a refusal", () => void (server.routes[`POST ${PATH}`] = fail(409, "linear.key is a folder")), /^Not changed: linear\.key is a folder$/],
    ["a server error", () => void (server.routes[`POST ${PATH}`] = fail(500, "ENOSPC")), /^It is not clear whether the key was changed: ENOSPC$/],
    ["a closed prompt", () => void stubPasskey().get.mockRejectedValue(dismissed()), /^Not changed: The operation either timed out/],
  ])("says what came of %s, with the key in no text, and reads the state again", async (_, breaks, text) => {
    await open();
    breaks();
    type(KEY);
    await press("Save");
    expect(result()).toMatch(text);
    expect(document.body.textContent).not.toContain(KEY);
    expect(reads()).toBe(1);
  });

  it("is never one of the page's unsaved changes", async () => {
    await open();
    type(KEY);
    expect(barList()).toEqual([]);
    const leaving = new Event("beforeunload", { cancelable: true });
    dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
  });

  it.each([
    ["linear", TRACKS, `Registered Linear tracks: ${TRACKS[0]}.`],
    ["linear", null, "The registered tracks cannot be read"],
    [null, TRACKS, "The settings cannot be read, so Linear may be the tracker."],
  ])("asks before Remove while the tracker is %s with the tracks %j, and a no sends nothing", async (tracker, tracks, text) => {
    await open({ status: { state: "set" }, tracker, tracks });
    server.agree = false;
    await press("Remove");
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(text));
    expect([reads(), sent()]).toEqual([1, []]);
    server.agree = true;
    await press("Remove");
    expect(sent()).toEqual(signedRemove);
    expect(result()).toBe("Ran: klyro linear key remove");
    expect(button("Remove")).toBeNull();
  });

  it("removes without a question while GitHub is the tracker", async () => {
    await open({ status: { state: "set" } });
    await press("Remove");
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual(signedRemove);
  });

  it("removes nothing when the state cannot be read again", async () => {
    await open({ status: { state: "set" } });
    server.routes[`GET ${PATH}`] = fail(500, "no answer");
    await press("Remove");
    expect(result()).toBe("Not changed: no answer");
    expect(sent()).toEqual([]);
  });

  it("with no passkey shows the state and both commands, and no control", async () => {
    await open({ passkey: false, status: { state: "set" } });
    const text = row().querySelector(".setting-text")?.textContent;
    for (const part of ["A Linear API key is set.", "klyro linear key set", "klyro linear key remove"]) expect(text).toContain(part);
    expect([field(), button("Save"), button("Remove")]).toEqual([null, null, null]);
  });

  it("names the command where the browser has no way to make the digest", async () => {
    vi.stubGlobal("crypto", {});
    await open({ status: { state: "set" } });
    expect(row().querySelector(".setting-text")?.textContent).toContain("This browser cannot sign a key on this page. Run klyro linear key set instead.");
    expect([field(), button("Save")]).toEqual([null, null]);
    expect(button("Remove")).not.toBeNull();
  });
});

describe("a hidden General", () => {
  const tab = (name: string) => act(async () => void fireEvent.click(screen.getByRole("tab", { name })));
  const search = (text: string) => act(async () => void fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: text } }));

  it("empties the field at another tab, and reads the state only when it shows again", async () => {
    await open();
    type(KEY);
    await tab("Safety");
    expect(field()!.value).toBe("");
    await tab("Tracks");
    await flush();
    expect(reads()).toBe(0);
    await tab("General");
    await flush();
    expect([field()!.value, reads()]).toEqual(["", 1]);
  });

  it("empties the field at a search, and reads the state again after it", async () => {
    await open();
    type(KEY);
    await search("sandbox");
    expect(field()!.value).toBe("");
    expect(reads()).toBe(0);
    await search("");
    await flush();
    expect([field()!.value, reads()]).toEqual(["", 1]);
  });

  it("reads nothing after a change that ends while it is hidden", async () => {
    await open();
    let answer = (_: unknown) => {};
    server.routes[`POST ${PATH}`] = () => new Promise((resolve) => (answer = resolve));
    type(KEY);
    await click(button("Save")!);
    await waitFor(() => expect(sent()).toEqual(signedSet), { timeout: 10_000 });
    await tab("Safety");
    await act(async () => answer({ command: "klyro linear key set", status: { state: "set" } }));
    await settled();
    expect(reads()).toBe(0);
  });
});

it("on the Tailscale page says where to change it, and asks the server nothing", async () => {
  server.routes = {
    "GET /api/decisions": { decisions: [], passkey: false, remote: true, full: true },
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/config": configView(),
  };
  at("/settings");
  render(<App remote />);
  await waitFor(() => rowOf("providers.linear"));
  await flush();
  expect(row().querySelector(".setting-text")?.textContent).toContain("Change this on Klyro's Mac.");
  expect(row().querySelectorAll("input, button")).toHaveLength(0);
  expect(server.calls.filter((c) => c.path === PATH)).toEqual([]);
});
