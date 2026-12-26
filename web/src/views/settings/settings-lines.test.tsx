// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleView, RolesView, SettingsView } from "../../../../src/web/shared";
import { ACCESS_TEXT, BLIND_PICK, ROLE_HELP, roleHelpParts } from "../../../../src/web/shared-role-help";
import { App } from "../../App";
import { at, type Call, stubFetch } from "../../test-fetch";
import { choose } from "../../test-select";
import { CHOICES, configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const MARKUP = '<img src="x">';
const switches = SETTINGS_VIEW.tracks[0]?.switches ?? SETTINGS_VIEW.defaults.switches;
const tracks: SettingsView["tracks"] = [
  { ref: "o/r#1", switches: { ...switches, paused: false }, looser: [] },
  { ref: "o/r#2", switches: { ...switches, paused: true }, looser: [] },
];
const role = (over: Partial<RoleView>): RoleView => ({ name: "manager", kind: "session", model: null, choices: CHOICES, shipped: "Ship it.", additions: "", ...over }) as RoleView;
const rolesView: RolesView = {
  roles: [
    role({}),
    role({ name: "worker", additions: "Rebase often." }),
    role({ name: "klyro-code-reviewer", kind: "agent", runtime: "second", model: "sonnet", shippedModel: "opus", tools: "Read" }),
    // The server gives a runtime only to the helpers of the catalogue.
    role({ name: MARKUP, kind: "agent", model: "sonnet", shippedModel: "haiku", tools: "Read", additions: "Be brief." }),
  ],
  maxAdditions: 4000,
  passkey: false,
};
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const log: SettingsView["log"] = [
  { at: minutesAgo(2), by: "page", command: "klyro track set o/r#1 qualityGate true", note: "a gate" },
  { at: minutesAgo(10), by: "remote", command: `klyro config set timeZone ${MARKUP}` },
  { at: minutesAgo(180), by: "cli", command: "klyro config set maxWorkingSessions 3" },
  ...Array.from({ length: 27 }, (_, i) => ({ at: minutesAgo(300), by: "cli" as const, command: `klyro config set maxWorkingSessions ${i + 1}` })),
];

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/settings": { ...SETTINGS_VIEW, tracks, log } satisfies SettingsView,
    "GET /api/roles": rolesView,
    "GET /api/admin/config": configView(),
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: MARKUP, set: true }] },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(section: string): Promise<HTMLElement> {
  at(`/settings?section=${section}`);
  render(<App />);
  await screen.findByLabelText(`${MARKUP} additions`);
  await waitFor(() => expect(document.querySelector(".setting-track strong")?.textContent).toBe(MARKUP));
  await waitFor(() => expect(document.querySelector(".setting-file")).not.toBeNull());
  return document.querySelector<HTMLElement>(".settings-body > div:not([hidden])")!;
}
const summary = (details: Element) => [...details.querySelector(":scope > summary")!.children].map((part) => part.textContent);

describe("the sections of Settings without boxes", () => {
  it.each(["general", "roles", "tracks", "safety", "housekeeping", "access", "history"])("%s has no card", async (id) => {
    const section = await open(id);
    expect(section.textContent).not.toBe("");
    expect(section.querySelector(".card, .k-card")).toBeNull();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("opens General with the theme, above the first setting and under no heading of its own", async () => {
    const general = await open("general");
    const rows = [...general.querySelectorAll(".setting-row")];
    expect(rows[0]?.contains(within(general).getByRole("combobox", { name: "Theme" }))).toBe(true);
    expect(rows[1]?.getAttribute("data-setting")).toBe("maxWorkingSessions");
    expect(within(general).queryByRole("heading", { name: "Appearance" })).toBeNull();
    for (const theme of ["light", "system"]) choose(within(general).getByRole("combobox", { name: "Theme" }), theme);
    expect(calls.some((c) => c.body !== undefined)).toBe(false);
  });

  it("has a details per track, with its name, ref and pause on the line, and only the first one open", async () => {
    const section = await open("tracks");
    const all = [...section.querySelectorAll<HTMLDetailsElement>("details.setting-track")];
    expect(all.map(summary)).toEqual([[MARKUP, "o/r#1"], ["o/r#2", "paused"]]);
    expect(all.map((d) => d.open)).toEqual([true, false]);
    expect(all.map((d) => d.closest("section")?.getAttribute("aria-label"))).toEqual(["Track o/r#1", "Track o/r#2"]);
  });

  it("has a closed details per role, with what it runs on and its prompt additions on the line", async () => {
    const section = await open("roles");
    const all = [...section.querySelectorAll<HTMLDetailsElement>("details.setting-role")];
    const lines = all.map(summary);
    expect(lines.map(([name]) => name)).toEqual(["manager", "worker", "triage", "Blind pick", "klyro-code-reviewer", MARKUP]);
    expect(lines.map((line) => line.includes("prompt additions"))).toEqual([false, true, false, false, false, true]);
    expect(lines[0]?.[1]).toContain("claude-code, ");
    expect(lines[4]?.[1]).toBe("second, sonnet");
    expect(lines[5]?.[1]).toBe("sonnet");
    expect(lines[1]?.slice(2)).toEqual(["prompt additions", ROLE_HELP.worker?.does]);
    // A helper the catalogue does not know has no text and no list.
    expect(lines[5]?.slice(2)).toEqual(["prompt additions"]);
    expect(all[5]?.querySelector(".k-facts")).toBeNull();
    expect(all.some((d) => d.open)).toBe(false);
  });

  it("says on each closed line what the role does, and begins the open one with the four parts", async () => {
    const helpers = Object.keys(ROLE_HELP).filter((name) => name.startsWith("klyro-"));
    routes["GET /api/roles"] = { ...rolesView, roles: [...rolesView.roles.filter((r) => r.name !== "klyro-code-reviewer"), ...helpers.map((name) => role({ name, kind: "agent" }))] };
    const section = await open("roles");
    const detailsOf = new Map([...section.querySelectorAll<HTMLDetailsElement>("details.setting-role")].map((d) => [d.querySelector("summary strong")?.textContent, d]));
    for (const [name, help] of Object.entries(ROLE_HELP)) {
      const details = detailsOf.get(name === BLIND_PICK ? "Blind pick" : name);
      expect(details?.querySelector("summary")?.lastElementChild?.textContent, name).toBe(help.does);
      const about = details?.querySelector("summary + .k-facts");
      const facts = [...(about?.querySelectorAll(".k-fact") ?? [])].map((fact) => [...fact.children].map((part) => part.textContent));
      expect(facts, name).toEqual(roleHelpParts(help).map(({ label, text, example }) => [label, example === undefined ? text : `${text} Example: ${example}`]));
      expect(facts.map(([label]) => label)).toEqual(["Who starts it", "What it may do", "Model", "Prompt additions"]);
    }
    expect(detailsOf.get("klyro-editor")?.textContent).toContain(ACCESS_TEXT["edits-files"]);
    expect(within(section).getByRole("heading", { name: "Small tickets", hidden: true }).nextElementSibling?.textContent).toBe(`${ROLE_HELP.worker?.small} Empty uses the worker's.`);
  });

  it.each([
    ["track.qualityGate", "o/r#2", "o/r#2 Quality gate", "setting-track"],
    ["sessions.worker.model", undefined, "Worker model", "setting-role"],
    ["sessions.agentRuntimes.klyro-code-reviewer", undefined, "Code reviewer runtime", "setting-role"],
    ["sessions.agents", MARKUP, `${MARKUP} Model`, "setting-role"],
  ])("opens and focuses %s at its address", async (setting, scope, label, kind) => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
    try {
      at(`/settings?setting=${setting}${scope === undefined ? "" : `&in=${encodeURIComponent(scope)}`}`);
      render(<App />);
      const control = await screen.findByLabelText(label);
      await waitFor(() => expect(document.activeElement).toBe(control));
      expect(control.closest<HTMLDetailsElement>(`details.${kind}`)?.open).toBe(true);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      else Object.defineProperty(Element.prototype, "scrollIntoView", original);
    }
  });

  it("lists every change in the answer's order, each with its command, its note, who made it and when", async () => {
    const section = await open("history");
    const items = [...section.querySelectorAll("li")];
    expect(items.map((li) => li.querySelector("code")?.textContent)).toEqual(log.map((entry) => entry.command));
    const parts = (i: number) => [...items[i]!.children].map((part) => part.textContent);
    expect(parts(0)).toEqual([log[0]!.command, "a gate", expect.stringMatching(/^from this page, 2/)]);
    expect(parts(1)).toEqual([log[1]!.command, expect.stringMatching(/^over Tailscale, 10/)]);
    expect(parts(2)).toEqual([log[2]!.command, expect.stringMatching(/^from the terminal, 3/)]);
    expect(section.querySelector(".log")).toBeNull();
  });

  it("names both paths of the config file in a list of facts, each with Copy", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn() }, configurable: true });
    const section = await open("advanced").finally(() => Reflect.deleteProperty(navigator, "clipboard"));
    const view = configView();
    const facts = [...section.querySelectorAll(".setting-config .k-fact")].map((fact) => [...fact.children].map((part) => part.textContent));
    expect(facts).toEqual([["Config file", `${view.configFile}Copy`], ["State folder", `${view.stateDir}Copy`]]);
    expect(section.textContent).toContain("The same as klyro config path.");
  });
});
