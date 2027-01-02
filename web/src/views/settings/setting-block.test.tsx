// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../../../../src/web/shared";
import type { IdentityView, RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { storeToken } from "../../session";
import { at, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { ACCESS_GROUPS, GENERAL_GROUPS, HOUSEKEEPING_GROUPS, SAFETY_GROUPS, type SettingGroup } from "./areas";
import { barButton, saveKey } from "./test-bar";
import { click, rowOf } from "./test-config-server";
import { configView, helperRoles, SETTINGS_VIEW } from "./test-defaults";
import { CHANGED, describedBy } from "./test-row";

configure({ asyncUtilTimeout: 10_000 });

const IDENTITY: IdentityView = { signIn: true, passkey: true, signedIn: true, recovery: "" };
const REMOTE: RemoteView = { enabled: false, login: null, localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: true }, full: false };
const { switches } = SETTINGS_VIEW.defaults;
const TRACKS: SettingsView["tracks"] = [
  { ref: "o/r#1", switches, looser: [] },
  { ref: "o/r#2", switches: { ...switches, autoMerge: true, readyFloor: 5 }, looser: [{ name: "autoMerge", from: "track" }] },
];

let routes: Record<string, unknown> = {};
beforeEach(() => {
  stubStorage();
  stubPasskey();
  stubFetch(() => routes, () => []);
  vi.stubGlobal("confirm", vi.fn(() => true));
  storeToken("fake-test-token");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

/** Opens a tab of the page on a server that keeps the settings of General it is sent; answers the tab. */
async function open(section: string, settings: Partial<SettingsView["settings"]> = {}): Promise<HTMLElement> {
  let view: SettingsView = { ...SETTINGS_VIEW, settings: { ...SETTINGS_VIEW.settings, ...settings }, tracks: TRACKS };
  routes = {
    "GET /api/identity": IDENTITY,
    "GET /api/settings": view,
    "GET /api/roles": { roles: helperRoles(), maxAdditions: 4000, passkey: true },
    "GET /api/admin/remote": REMOTE,
    "GET /api/admin/config": configView(),
    "GET /api/admin/devices": { devices: [], clients: [], keys: [] },
    "POST /api/settings": ({ key, value }: { key: string; value: string }) => {
      view = { ...view, settings: { ...view.settings, [key]: typeof SETTINGS_VIEW.settings[key as "timeZone"] === "number" ? Number(value) : value } };
      return { command: "klyro config set", settings: view };
    },
  };
  at(`/settings?section=${section}`);
  render(<App />);
  await waitFor(() => rowOf("runner.intervalMinutes"));
  await screen.findByLabelText("klyro-brief-reviewer additions");
  // The clients are read only while Access is open.
  if (section === "access") await screen.findByRole("heading", { name: "Approved clients" });
  await screen.findByText(REMOTE.localUrl);
  return document.querySelector<HTMLElement>(".settings-body > div:not([hidden])")!;
}

/** The elements of a tab that have the look of a block, in their order. */
const blocksOf = (tab: HTMLElement) => [...tab.querySelectorAll<HTMLElement>(".setting-block")];
/** A block's heading, and the line under it. */
function headOf(block: HTMLElement): readonly [name: string | null | undefined, about: string | undefined] {
  const heading = block.querySelector(":scope > .setting-block-head > h3, :scope > h2, :scope > .setting-track > summary > strong") ?? block.querySelector(":scope > summary");
  const next = (heading?.closest(".setting-block-head") ?? heading)?.nextElementSibling;
  return [heading?.textContent, next?.matches("p.muted.small") === true && heading?.matches("h2, h3") === true ? (next.textContent ?? undefined) : undefined];
}
const lines = (groups: readonly SettingGroup[]) => groups.map(({ title, about }) => [title, about]);
const block = (title: string) => screen.getByRole("group", { name: `Settings: ${title}` });
const badge = (title: string) => block(title).querySelector(".setting-block-head > .k-badge")?.textContent;
const summaryOf = (key: string, scope?: string) => {
  const row = [...document.querySelectorAll<HTMLElement>(`[data-setting="${key}"]`)].find((r) => scope === undefined || r.dataset.scope === scope);
  const details = row!.closest<HTMLDetailsElement>("details")!;
  return { details, badges: () => [...details.querySelectorAll(":scope > summary > .k-badge")].map((b) => b.textContent) };
};

describe("the blocks of Settings", () => {
  it.each([
    ["general", [["Basics", "This page's look, how much runs at once, and when you are away."], ...lines(GENERAL_GROUPS), ["Config file", undefined]]],
    ["roles", [["Sessions", "The roles Klyro starts sessions for, and the blind pick."], ["Helper agents", "The agents a session calls for one task."]]],
    ["tracks", [["o/r#1", undefined], ["o/r#2", undefined]]],
    ["safety", lines(SAFETY_GROUPS)],
    ["housekeeping", lines(HOUSEKEEPING_GROUPS)],
    [
      "access",
      [
        ["Sign-in", undefined],
        ["Signed-in devices", "Each browser that signed in with a passkey and a one-time code. Browsers that share a synced passkey show as one device."],
        ["Approved clients", "The programs you approved to use Klyro."],
        ["Passkey", "What proves that a risky answer or change is yours."],
        ["Remote access", "Reach Klyro from your phone and other devices on your tailnet."],
        ...lines(ACCESS_GROUPS),
      ],
    ],
  ])("are on %s one per group, each with its line", async (section, expected) => {
    const tab = await open(section);
    expect(blocksOf(tab).map(headOf)).toEqual(expected);
  });

  it.each(["general", "roles", "tracks", "safety", "housekeeping", "access"])("are on %s groups named Settings: and their heading, at the level of today", async (section) => {
    const tab = await open(section, { maxWorkingSessions: 7 });
    for (const element of blocksOf(tab)) {
      if (element.tagName === "SECTION") {
        if (section === "access") expect(element.querySelector(":scope > h2")).not.toBeNull();
        continue;
      }
      if (element.tagName === "DETAILS") continue;
      const heading = element.querySelector(":scope > .setting-block-head > h3");
      expect(element.getAttribute("role")).toBe("group");
      expect(element.getAttribute("aria-label")).toBe(`Settings: ${heading?.textContent}`);
      expect(heading?.children).toHaveLength(0);
      expect(document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent).toBe(headOf(element)[1]);
    }
  });

  it.each([
    ["Janitor", "janitor.enabled"],
    ["Memory digest", "memoryDigest.enabled"],
    ["Release reminder", "releaseReminder.repo"],
    ["Lookout", "lookout.enabled"],
  ])("leave the label %s to the control in the group", async (label, key) => {
    await open("housekeeping");
    const control = screen.getByLabelText(label);
    expect(control.getAttribute("role")).not.toBe("group");
    expect(rowOf(key).contains(control)).toBe(true);
    expect(block(label).contains(control)).toBe(true);
  });
});

describe("what is changed", () => {
  it("is counted beside the heading, without a draft, and one less after a saved reset", async () => {
    await open("general", { maxWorkingSessions: 7, timeZone: "Europe/Sofia" });
    expect(badge("Basics")).toBe("2 changed");
    expect(badge("Runner")).toBeUndefined();
    await click(within(rowOf("maxWorkingSessions")).getByRole("button", { name: /^Reset /, hidden: true }));
    expect(badge("Basics")).toBe("2 changed");
    await saveKey("maxWorkingSessions");
    await waitFor(() => expect(badge("Basics")).toBe("1 changed"));
    await click(within(rowOf("timeZone")).getByRole("button", { name: /^Reset /, hidden: true }));
    await saveKey("timeZone");
    await waitFor(() => expect(badge("Basics")).toBeUndefined());
  });

  it("does not count a draft of a setting at its default", async () => {
    await open("general");
    fireEvent.change(within(rowOf("timeZone")).getByLabelText("Time zone"), { target: { value: "Europe/Sofia" } });
    expect(barButton("Undo")).toBeTruthy();
    expect(badge("Basics")).toBeUndefined();
  });

  it("is said on a row in a line of its own class, which describes its control", async () => {
    await open("general", { timeZone: "Europe/Sofia" });
    const line = within(rowOf("timeZone")).getByText(CHANGED);
    expect(line.classList.contains("setting-changed")).toBe(true);
    expect(describedBy(within(rowOf("timeZone")).getByLabelText("Time zone"))).toContain(CHANGED);
    expect(rowOf("maxWorkingSessions").querySelector(".setting-changed")).toBeNull();
  });

  it("is counted in a closed role's line, before what the role does, and in its block", async () => {
    await open("roles", { manager: { ...SETTINGS_VIEW.settings.manager, model: "opus" } });
    const manager = summaryOf("sessions.manager.model");
    expect(manager.details.open).toBe(false);
    expect(manager.badges()).toEqual(["1 changed"]);
    expect(manager.details.querySelector("summary")?.lastElementChild?.classList.contains("setting-does")).toBe(true);
    expect(summaryOf("sessions.worker.model").badges()).toEqual([]);
    expect(badge("Sessions")).toBe("1 changed");
    expect(badge("Helper agents")).toBeUndefined();
  });

  it("is counted in a track's line, after a looser gate, closed and open", async () => {
    await open("tracks");
    const loose = summaryOf("track.autoMerge", "o/r#2");
    expect(loose.details.open).toBe(false);
    expect(loose.badges()).toEqual(["looser than default", "2 changed"]);
    expect(loose.details.querySelector("summary > .k-badge")?.classList.contains("k-badge-warn")).toBe(true);
    act(() => void (loose.details.open = true));
    expect(loose.badges()).toEqual(["looser than default", "2 changed"]);
    expect(summaryOf("track.autoMerge", "o/r#1").badges()).toEqual([]);
  });
});
