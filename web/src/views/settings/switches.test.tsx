// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// A switch, of a track or of the config, is a draft until the bar's Save, with its question and its signature then.
import { cleanup, fireEvent, getConfig, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SettingsView, SwitchKey } from "../../../../src/web/shared";
import { switchChangeSigned } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, fail } from "../../test-fetch";
import { settingLabel } from "./SettingRow";
import { barButton, barCommand, barError, barLine, flipKey, saveKey, saveOf } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { SETTINGS_DEFAULTS, SETTINGS_VIEW } from "./test-defaults";
import { CHANGED } from "./test-row";

const server = useConfigServer();
const TRACK = "o/r#1";
const WORKERS = "maxWorkingSessions";
const SWITCHES = SETTINGS_DEFAULTS.switches;

interface Setup {
  readonly switches?: Partial<typeof SWITCHES>;
  readonly values?: Readonly<Record<string, string>>;
  readonly remote?: boolean;
  readonly passkey?: boolean;
}

/** Opens the page on a server that also stores a track's switches. */
async function open(path: string, { switches = {}, values = {}, remote = false, passkey = true }: Setup = {}) {
  await server.open("/settings", { values, passkey });
  cleanup();
  server.calls.length = 0;
  const viewOf = (now: typeof SWITCHES): SettingsView => ({ ...SETTINGS_VIEW, tracks: [{ ref: TRACK, switches: now, looser: now.autoMerge ? [{ name: "autoMerge", from: "track" }] : [] }] });
  let view = viewOf({ ...SWITCHES, ...switches });
  Object.assign(server.routes, {
    "GET /api/settings": () => view,
    "GET /api/decisions": { decisions: [], passkey: true, remote, full: true },
    "POST /api/sign/challenge": { challenge: "abc" },
    "POST /api/settings": ({ name, value }: { name: string; value: string }) => {
      view = viewOf({ ...view.tracks[0]!.switches, [name]: JSON.parse(value) });
      return { command: `klyro track set ${TRACK} ${name} ${value}`, settings: view };
    },
  });
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => rowOf("runner.intervalMinutes"));
  await waitFor(() => rowOf("track.autoMerge"));
  // The answer that says whether a passkey is registered is in.
  if (!remote) await screen.findByText("http://localhost:6767/inbox");
}

const TRACKS = "/settings?section=tracks";
const HOUSEKEEPING = "/settings?section=housekeeping";
const box = (key: string, scope?: string) => screen.getByLabelText(settingLabel(key, scope), { selector: ":not([role=group])" }) as HTMLInputElement;
const sent = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const resetOf = (key: string, scope?: string) => within(rowOf(key)).getByRole("button", { name: `Reset ${settingLabel(key, scope)} to default`, hidden: true });
const question = (key: string) => SETTINGS_HELP[key]!.confirm!.text;
const ASSERTION = { id: "fake-assertion" };

it("waits up to 10 seconds for a slow page, as useConfigServer sets for every suite that calls it", () => {
  expect(getConfig().asyncUtilTimeout).toBe(10_000);
});

describe("a press on a switch", () => {
  it("of a track sends nothing and shows its change with its command; Save then sends it, and the row says so", async () => {
    await open(TRACKS);
    await click(box("track.paused", TRACK));
    expect(box("track.paused", TRACK).checked).toBe(true);
    expect([barLine(), barCommand()]).toEqual([`${settingLabel("track.paused", TRACK)}: Off to On`, `klyro track set ${TRACK} paused true`]);
    expect(sent()).toEqual([]);
    await saveKey("track.paused", TRACK);
    expect(sent()).toEqual([["/api/settings", { kind: "switch", track: TRACK, name: "paused", value: "true" }]]);
    expect(rowOf("track.paused").querySelector("p.status")?.textContent).toBe(`Ran: klyro track set ${TRACK} paused true`);
    expect(barLine()).toBeUndefined();
  });

  it("of the config sends nothing and shows its change with its command; Save then sends it", async () => {
    await open(HOUSEKEEPING, { passkey: false });
    await click(box("janitor.docker"));
    expect(box("janitor.docker").checked).toBe(false);
    expect([barLine(), barCommand()]).toEqual([`${settingLabel("janitor.docker")}: On to Off`, "klyro config set janitor.docker false"]);
    expect(sent()).toEqual([]);
    await saveKey("janitor.docker");
    expect(sent()).toEqual([["/api/admin/config", { key: "janitor.docker", value: "false" }]]);
  });

  it.each([["track.autoMerge", TRACK, TRACKS], ["janitor.docker", undefined, HOUSEKEEPING]] as const)("back takes the change of %s away", async (key, scope, path) => {
    await open(path);
    await click(box(key, scope));
    expect(barLine()).toBeDefined();
    await click(box(key, scope));
    expect(barLine()).toBeUndefined();
    expect(sent()).toEqual([]);
  });

  it("after a changed number brings the switch into the bar, and Save sends only that", async () => {
    await open(TRACKS);
    fireEvent.change(box(WORKERS), { target: { value: "4" } });
    await click(box("track.paused", TRACK));
    expect(barCommand()).toBe(`klyro track set ${TRACK} paused true`);
    await saveKey("track.paused", TRACK);
    expect(sent()).toEqual([["/api/settings", { kind: "switch", track: TRACK, name: "paused", value: "true" }]]);
    expect(barLine()).toBe(`${settingLabel(WORKERS)}: 3 to 4`);
  });
});

describe("a loosening switch", () => {
  it.each([
    ["track.autoMerge", TRACK, TRACKS, `${TRACK}: `],
    ["sessions.sandbox.enabled", undefined, "/settings?section=safety", ""],
  ] as const)("%s asks its question at Save and not before, and a no leaves the draft and sends nothing", async (key, scope, path, prefix) => {
    await open(path);
    server.agree = false;
    await click(box(key, scope));
    expect(server.confirm).not.toHaveBeenCalled();
    const drafted = box(key, scope).checked;
    await saveKey(key, scope);
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(prefix + question(key));
    expect(sent()).toEqual([]);
    expect(box(key, scope).checked).toBe(drafted);
    expect(saveOf(key, scope)).not.toBeNull();
  });
});

describe("the signature of a switch", () => {
  const change = (name: SwitchKey, value: string) => ({ kind: "switch", track: TRACK, name, value });
  const GATES = (["autoMerge", "requireSignature", "qualityGate"] as const).flatMap((name) => (["true", "false"] as const).map((value) => ({ name, value })));

  it.each(GATES)("of a track, set to $name $value, is there on the localhost page only where switchChangeSigned says so", async ({ name, value }) => {
    await open(TRACKS, { switches: { [name]: value === "false" } });
    await flipKey(`track.${name}`, TRACK);
    const posted = change(name, value);
    expect(sent()).toEqual(
      switchChangeSigned(name, value)
        ? [["/api/admin/sign", { action: posted }], ["/api/settings", { ...posted, assertion: ASSERTION }]]
        : [["/api/settings", posted]],
    );
  });

  it("covers both kinds of track change in the cases above", () => {
    expect(new Set(GATES.map(({ name, value }) => switchChangeSigned(name, value)))).toEqual(new Set([true, false]));
  });

  it.each(["true", "false"])("of the config, set to %s, is there on the localhost page over exactly the change", async (value) => {
    await open(HOUSEKEEPING, { values: { "updates.auto": value === "true" ? "false" : "true" } });
    await flipKey("updates.auto");
    expect(sent()).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key: "updates.auto", value } }],
      ["/api/admin/config", { key: "updates.auto", value, assertion: ASSERTION }],
    ]);
  });

  it.each(["true", "false"])("is there over Tailscale for a track's and for the config's, set to %s", async (value) => {
    const saved = value === "false";
    await open(TRACKS, { remote: true, switches: { autoMerge: saved }, values: { "updates.auto": String(saved) } });
    await flipKey("track.autoMerge", TRACK);
    await flipKey("updates.auto");
    const config = { key: "updates.auto", value };
    expect(sent()).toEqual([
      ["/api/sign/challenge", { action: { kind: "settings", change: change("autoMerge", value) } }],
      ["/api/settings", { ...change("autoMerge", value), assertion: ASSERTION }],
      ["/api/sign/challenge", { action: { kind: "settings", change: { kind: "config", ...config } } }],
      ["/api/admin/config", { ...config, assertion: ASSERTION }],
    ]);
  });
});

describe("what follows from the saved value", () => {
  it("changes only once the server has accepted: paused, a looser gate and the mark of a changed setting", async () => {
    await open(TRACKS);
    const paused = () => document.querySelector(".setting-track summary")!.textContent!.includes("paused");
    const row = () => rowOf("track.autoMerge").textContent;
    await click(box("track.paused", TRACK));
    expect(paused()).toBe(false);
    await saveKey("track.paused", TRACK);
    expect(paused()).toBe(true);
    await click(box("track.autoMerge", TRACK));
    for (const text of ["looser than default", CHANGED]) expect(row()).not.toContain(text);
    await saveKey("track.autoMerge", TRACK);
    for (const text of ["looser than default, set on this track", CHANGED]) expect(row()).toContain(text);
  });
});

describe("a refused switch", () => {
  it.each([
    ["track.paused", TRACK, TRACKS, "POST /api/settings"],
    ["janitor.docker", undefined, HOUSEKEEPING, "POST /api/admin/config"],
  ] as const)("%s stays as a draft, with the refusal in its row and in the bar", async (key, scope, path, route) => {
    await open(path);
    server.routes[route] = fail(409, "the server says no");
    await click(box(key, scope));
    const drafted = box(key, scope).checked;
    await saveKey(key, scope);
    expect(box(key, scope).checked).toBe(drafted);
    expect(rowOf(key).querySelector("p.status.error")?.textContent).toBe("Not changed: the server says no");
    expect(barError()).toBe("Not changed: the server says no");
    expect(barButton("Save").disabled).toBe(false);
  });
});

describe("Reset of a switch", () => {
  it.each([
    ["track.paused", TRACK, TRACKS],
    ["janitor.docker", undefined, HOUSEKEEPING],
  ] as const)("%s makes a draft and sends nothing, and Undo brings the saved value back", async (key, scope, path) => {
    await open(path, { switches: { paused: true }, values: { "janitor.docker": "false" } });
    const saved = box(key, scope).checked;
    await click(resetOf(key, scope));
    expect(box(key, scope).checked).toBe(!saved);
    expect(saveOf(key, scope)).not.toBeNull();
    expect(sent()).toEqual([]);
    await click(barButton("Undo"));
    expect(box(key, scope).checked).toBe(saved);
    expect(barLine()).toBeUndefined();
  });
});
