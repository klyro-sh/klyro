// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { RolesView, SettingsView } from "../../../../src/web/shared";
import { RUNTIME_SETTINGS, settingHelp, SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at } from "../../test-fetch";
import { fill } from "../../test-select";
import { settingLabel, splitHelp } from "./SettingRow";
import { saveKey } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { configView, helperRoles, SETTINGS_DEFAULTS, SETTINGS_VIEW as NO_TRACK } from "./test-defaults";
import { APPLIES, CHANGED, describedBy, moreOf, outside } from "./test-row";

const server = useConfigServer();
const SETTINGS_VIEW: SettingsView = { ...NO_TRACK, tracks: [{ ref: "o/r#1", switches: SETTINGS_DEFAULTS.switches, looser: [] }] };
const MERGE = "track.autoMerge";
const GATE = "gates.autoMerge";
const WORKERS = "maxWorkingSessions";
const sentence = (key: string) => splitHelp(settingHelp(key)!.what)[0];
const type = (label: string, value: string) => fill(screen.getByLabelText(label), value);
const posted = () => server.calls.filter((c) => c.body !== undefined);
const roles: RolesView = { roles: helperRoles(), maxAdditions: 4000, passkey: true };

/** Opens the page with other answers of GET /settings and GET /roles. */
async function reopen(path: string, { settings = SETTINGS_VIEW, remote = false }: { settings?: SettingsView; remote?: boolean } = {}) {
  await server.open(path);
  cleanup();
  Object.assign(server.routes, { "GET /api/settings": settings, "GET /api/roles": roles, "GET /api/decisions": { decisions: [], passkey: true, remote, full: true } });
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => rowOf("runner.intervalMinutes"));
  await waitFor(() => rowOf("defaultRuntime"));
}

describe("the first sentence of the help", () => {
  const keys = [...Object.keys(SETTINGS_HELP), ...RUNTIME_SETTINGS.map((name) => `runtimes.second.${name}`)];
  it.each(keys)("of %s ends with a full stop, and the rest follows it", (key) => {
    const { what } = settingHelp(key)!;
    const [first, rest] = splitHelp(what);
    expect(first.endsWith(".")).toBe(true);
    expect(first).not.toContain(". ");
    expect(rest === "" ? first : `${first} ${rest}`).toBe(what);
    // A cut at an abbreviation, such as "e.g. ", is not the end of a sentence.
    expect(first).not.toMatch(/(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|no|v?\d+)\.$/i);
  });

  it("has at most 120 characters in every entry, also for the longest runtime id", () => {
    const all = [...Object.keys(SETTINGS_HELP), ...RUNTIME_SETTINGS.map((name) => `runtimes.${"r".repeat(32)}.${name}`)];
    const long = all.filter((key) => sentence(key).length > 120).map((key) => `${key}: ${sentence(key).length}`);
    expect(long).toEqual([]);
  });

  it("is the whole when no full stop has a space after it", () => {
    expect(splitHelp("Runs build.ts")).toEqual(["Runs build.ts", ""]);
  });
});

describe("what shows without a press", () => {
  it("is the first sentence of the help, and the form of the away hours stands only under More", async () => {
    await server.open("/settings?section=general");
    const row = rowOf("awayHours");
    const form = "The window is { start, end } in 24-hour time.";
    expect(outside(row)).toContain("A daily window in which sessions treat you as away after 30 minutes without a prompt from you.");
    expect(outside(row)).not.toContain(form);
    expect(moreOf(row).textContent).toContain(form);
  });

  it("is that a setting was changed, for a changed one only", async () => {
    await server.open("/settings?section=housekeeping", { values: { "janitor.docker": "false" } });
    expect(outside(rowOf("janitor.docker"))).toContain(CHANGED);
    expect(outside(rowOf("janitor.enabled"))).not.toContain(CHANGED);
  });

  it("is that a gate is looser than its default, in words of its own look", async () => {
    const view = configView({ [GATE]: "true" });
    await server.open("/settings?section=safety", { view: { ...view, fields: view.fields.map((f) => (f.key === GATE ? { ...f, looser: true } : f)) } });
    expect(outside(rowOf(GATE))).toContain("looser than default");
    expect(within(rowOf(GATE)).getByText("looser than default").classList.contains("setting-looser")).toBe(true);
    expect(outside(rowOf("gates.requireSignature"))).not.toContain("looser");
  });

  it.each([
    ["gates", "looser than default, from gates.autoMerge"],
    ["track", "looser than default, set on this track"],
  ] as const)("is what loosens a track's gate (%s), which also describes its switch", async (from, text) => {
    const track = SETTINGS_VIEW.tracks[0]!;
    await reopen("/settings?section=tracks", { settings: { ...SETTINGS_VIEW, tracks: [{ ...track, switches: { ...track.switches, autoMerge: true }, looser: [{ name: "autoMerge", from }] }] } });
    expect(outside(rowOf(MERGE))).toContain(text);
    const described = describedBy(screen.getByLabelText(settingLabel(MERGE, track.ref)));
    expect(described[0]).toBe(sentence(MERGE));
    expect(described).toContain(text);
  });

  it("is the text of the option a select shows, also while it is a draft", async () => {
    const key = "gates.messagePeople";
    await server.open("/settings?section=safety");
    for (const { value, text } of SETTINGS_HELP[key]!.options!) {
      type(settingLabel(key), value);
      expect(outside(rowOf(key))).toContain(text);
      expect(describedBy(screen.getByLabelText(settingLabel(key)))).toContain(text);
    }
  });

  it.each([false, true])("is that the default runtime runs no sessions (over Tailscale: %s)", async (remote) => {
    const { settings } = SETTINGS_VIEW;
    await reopen("/settings?section=roles", { remote, settings: { ...SETTINGS_VIEW, settings: { ...settings, runtimes: { ...settings.runtimes, default: "pi" } } } });
    expect(outside(rowOf("defaultRuntime"))).toContain("pi runs no sessions, so no session can start on it.");
  });

  it("is the text of a value that is a choice, on a row that only shows it", async () => {
    await reopen("/settings?section=safety", { remote: true });
    const key = "sessions.sandbox.whenUnavailable";
    expect(rowOf(key).querySelector(".k-select")).toBeNull();
    expect(outside(rowOf(key))).toContain(SETTINGS_HELP[key]!.options!.find((o) => o.value === "refuse")!.text);
  });

  it("is the unit of a number, which describes its field, and not its range", async () => {
    await server.open("/settings?section=housekeeping");
    for (const [key, unit] of [["github.searchSpacingMs", "milliseconds"], ["janitor.warnGb", "GB"]] as const) {
      expect(rowOf(key).querySelector(".setting-control .setting-unit")?.textContent).toBe(unit);
      expect(describedBy(screen.getByLabelText(settingLabel(key)))).toContain(unit);
      expect(outside(rowOf(key))).not.toContain("Range");
    }
  });

});

describe("a pending change", () => {
  it.each([
    ["github.checksApp.id", "safety", "12345", []],
    ["inbox.port", "access", "7000", [APPLIES.restart]],
  ] as const)("of %s shows its warning beside Undo, and only then", async (key, section, draft, applies) => {
    await server.open(`/settings?section=${section}`);
    const texts = [SETTINGS_HELP[key]!.when, ...applies];
    for (const text of texts) expect(outside(rowOf(key))).not.toContain(text);
    type(settingLabel(key), draft);
    for (const text of texts) expect(outside(rowOf(key))).toContain(text);
    expect(posted()).toEqual([]);
  });

  it("of a switch shows its warning, when it applies unless that is at once, and Undo, and only then", async () => {
    await server.open("/settings?section=safety");
    for (const [key, applies] of [["sessions.sandbox.enabled", APPLIES["next-session"]], [GATE, undefined]] as const) {
      const texts = [SETTINGS_HELP[key]!.when, ...(applies === undefined ? [] : [applies])];
      const box = screen.getByLabelText(settingLabel(key)) as HTMLInputElement;
      const saved = box.checked;
      for (const text of [...texts, "Undo"]) expect(outside(rowOf(key)), key).not.toContain(text);
      await click(box);
      for (const text of texts) expect(outside(rowOf(key)), key).toContain(text);
      expect(outside(rowOf(key)), key).not.toContain(APPLIES.now);
      await click(within(rowOf(key)).getByRole("button", { name: `Undo ${settingLabel(key)}` }));
      expect(box.checked, key).toBe(saved);
      expect(outside(rowOf(key)), key).not.toContain("Undo");
    }
    expect(posted()).toEqual([]);
  });

  it("comes from one press on plus, which sends nothing until Save", async () => {
    await server.open("/settings");
    server.routes["POST /api/settings"] = { command: "x", settings: SETTINGS_VIEW };
    const field = screen.getByLabelText(settingLabel(WORKERS)) as HTMLInputElement;
    expect(field.value).toBe("3");
    await click(within(rowOf(WORKERS)).getByRole("button", { name: "Increase Most workers at once" }));
    expect(field.value).toBe("4");
    expect(posted()).toEqual([]);
    await saveKey(WORKERS);
    expect(posted().filter((c) => c.path === "/api/settings").map((c) => c.body)).toMatchObject([{ kind: "config", key: WORKERS, value: "4" }]);
  });
});

describe("the descriptions and names of controls", () => {
  it("put an error in the description of its own field", async () => {
    await server.open("/settings");
    type("Most workers at once", "21");
    expect(describedBy(screen.getByLabelText("Most workers at once"))).toContain("Must be a whole number from 1 to 20.");
    type("Linear team mapping prefix", "app");
    const errors = (name: string) => describedBy(screen.getByLabelText(`Linear team mapping ${name}`)).filter((text) => text.startsWith("Must be"));
    expect(errors("prefix")).toHaveLength(1);
    expect(errors("workspace")).toEqual([]);
  });

  it.each([["sessions.sandbox.writable", "safety"], ["providers.linear", "general"]])("describe the group of %s with its sentence, and none of its fields", async (key, section) => {
    await server.open(`/settings?section=${section}`);
    expect(describedBy(within(rowOf(key)).getByRole("group", { name: settingLabel(key) }))[0]).toBe(sentence(key));
    const fields = [...rowOf(key).querySelectorAll("input, .k-select")];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(describedBy(field)).not.toContain(sentence(key));
  });

  it("describe away hours on their switch only", async () => {
    await server.open("/settings");
    expect(describedBy(screen.getByLabelText("Away hours"))[0]).toBe(sentence("awayHours"));
    expect(describedBy(screen.getByLabelText("Away from"))).toEqual([]);
  });

  it("leave the track and the helper agent to the heading above", async () => {
    await reopen("/settings?section=roles");
    const track = SETTINGS_VIEW.tracks[0]!.ref;
    const name = (label: string) => screen.getAllByLabelText(label)[0]!.closest(".setting-row")?.querySelector(".setting-name")?.textContent;
    expect(name(`${track} Auto merge`)).toBe("Auto merge");
    expect(name("klyro-code-reviewer Model")).toBe("Model");
    expect(name("Code reviewer runtime")).toBe("Runtime");
  });
});

describe("a setting's address", () => {
  it.each([MERGE, "sessions.worker.model"])("focuses the control of %s in its open card, and leaves More closed", async (key) => {
    await reopen(`/settings?setting=${key}`);
    const row = rowOf(key);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(settingLabel(key, row.dataset.scope))));
    expect(row.closest("details")?.open).toBe(true);
    expect(moreOf(row).open).toBe(false);
    act(() => void moreOf(row).querySelector("summary")!.click());
    expect(posted()).toEqual([]);
  });
});

describe("the outline around a row", () => {
  const found = () => [...document.querySelectorAll<HTMLElement>("[data-found]")].map((row) => row.dataset.setting);
  const control = () => screen.getByLabelText(settingLabel(WORKERS));
  const arrive = async () => {
    await server.open(`/settings?setting=${WORKERS}`);
    await waitFor(() => expect(found()).toEqual([WORKERS]));
  };

  it("is not there for a setting the owner goes to and changes", async () => {
    await server.open("/settings?section=general");
    await waitFor(() => rowOf(WORKERS));
    fireEvent.pointerDown(control());
    act(() => control().focus());
    type(settingLabel(WORKERS), "5");
    expect(document.activeElement).toBe(control());
    expect(found()).toEqual([]);
  });

  it.each([
    ["a press in the row", () => fireEvent.pointerDown(control())],
    ["a key in the row", () => fireEvent.keyDown(control(), { key: "ArrowUp" })],
    ["the focus leaving it", () => act(() => control().blur())],
  ])("goes from the row a link led to with %s", async (_, use) => {
    await arrive();
    expect(document.activeElement).toBe(control());
    use();
    expect(found()).toEqual([]);
  });
});
