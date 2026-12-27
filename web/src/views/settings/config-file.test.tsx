// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configCommand } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, fail } from "../../test-fetch";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { splitHelp } from "./SettingRow";
import { barLine, flipKey } from "./test-bar";
import { configView, SETTINGS_VIEW } from "./test-defaults";
import { SECTIONS, sectionHref } from "./areas";
import { APPLIES, moreOf, outside } from "./test-row";

const server = useConfigServer();
const PATH = "/settings?section=advanced";
const summary = () => screen.getByText("Config file", { selector: "summary" });
const part = () => summary().parentElement as HTMLDetailsElement;
const text = () => part().querySelector("pre")?.textContent;
const tab = (name: string) => screen.getByRole("tab", { name, hidden: true });
const search = (value: string) => fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value } });
const readAgain = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
const writeText = vi.fn(async (_text: string) => {});
const clipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });
const copyButtons = () => within(part()).queryAllByRole("button", { hidden: true });

beforeEach(() => {
  writeText.mockReset();
  clipboard({ writeText });
});
afterEach(() => void Reflect.deleteProperty(navigator, "clipboard"));

describe("the part Config file of General", () => {
  it("shows the file's text as the server sent it, both paths and how runtimes is changed, with no control but Copy", async () => {
    const file = '{\n  "version": 1,\n  "timeZone": "<img src=x>",\n  "gates": {}\n}';
    await server.open(PATH, { view: { ...configView(), configFile: "/home/o/config.json", stateDir: "/home/o/state", file } });
    expect(text()).toBe(file);
    for (const path of ["/home/o/config.json", "/home/o/state", "klyro config path"]) expect(within(part()).getByText(path)).toBeTruthy();
    expect(part().textContent).toContain("A key that is not in it has its default.");
    const help = SETTINGS_HELP.runtimes!;
    expect(within(part()).getByText(help.title)).toBeTruthy();
    const [sentence, rest] = splitHelp(help.what);
    const row = within(part()).getByText(help.title).closest<HTMLElement>(".setting-row")!;
    expect(outside(row)).toContain(sentence);
    expect(outside(row)).toContain("klyro config set runtimes");
    const more = moreOf(row);
    expect(more.open).toBe(false);
    for (const text of [rest, help.when, `Default: ${help.default}`, APPLIES[help.takesEffect]]) expect(more.textContent).toContain(text);
    expect(more.querySelector("a")).toBeNull();
    expect(part().textContent).toContain("Safety has a row for each setting of each runtime");
    expect(within(part()).getByText(configCommand("runtimes", '{"<id>":{"kind":"<kind>"}}'))).toBeTruthy();
    expect(part().querySelector("input, .k-select, textarea, [role=switch]")).toBeNull();
    expect(copyButtons().map((b) => [b.textContent, b.getAttribute("aria-label"), b.closest("dd")?.querySelector("code")?.textContent])).toEqual([
      ["Copy", "Copy the path of the config file", "/home/o/config.json"],
      ["Copy", "Copy the path of the state folder", "/home/o/state"],
    ]);
    const shown = within(part()).getByText("Show the file", { selector: "summary" }).parentElement as HTMLDetailsElement;
    expect([shown.open, shown.contains(part().querySelector("pre"))]).toEqual([false, true]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("shows {} for no file", async () => {
    await server.open(PATH);
    expect(text()).toBe("{}");
  });

  it("copies the exact path, and says so or that it could not", async () => {
    await server.open(PATH, { view: { ...configView(), configFile: "/home/o/<b>my</b> config.json", stateDir: "/home/o/state" } });
    expect(within(part()).getByText("/home/o/<b>my</b> config.json").tagName).toBe("CODE");
    expect(part().querySelector("b")).toBeNull();
    const [file, folder] = copyButtons();
    await click(file!);
    expect(writeText.mock.calls).toEqual([["/home/o/<b>my</b> config.json"]]);
    expect(await screen.findByText("Copied", { selector: ".k-toast-good *" })).toBeTruthy();
    writeText.mockRejectedValueOnce(new Error("no"));
    await click(folder!);
    expect(writeText).toHaveBeenLastCalledWith("/home/o/state");
    expect(await screen.findByText("Could not copy", { selector: ".k-toast-bad *" })).toBeTruthy();
    expect(server.calls.filter((c) => c.body !== undefined)).toEqual([]);
  });

  it("has no Copy where the browser has no clipboard", async () => {
    clipboard(undefined);
    await server.open(PATH);
    expect(within(part()).getByText(configView().configFile)).toBeTruthy();
    expect(copyButtons()).toEqual([]);
  });

  it.each(["/settings", "/settings?section=general", "/settings?setting=runtimes", "/settings?section=nope"])("is closed at %s, and the last of General", async (path) => {
    await server.open(path);
    expect(part().open).toBe(false);
    const general = part().closest("section")!;
    expect(general.getAttribute("aria-labelledby")).toBe("general");
    expect(general.lastElementChild).toBe(part());
    expect(general.querySelector(".setting-list")?.previousElementSibling?.textContent).toBe("General");
    expect(document.activeElement).toBe(document.body);
  });

  it("stays open through another section, a search, a poll and a save, until the owner closes it", async () => {
    await server.open("/settings");
    await click(summary());
    // happy-dom may leave the toggle to the browser.
    part().open = true;
    const opened = part();
    const still = () => {
      expect(part()).toBe(opened);
      expect(opened.open).toBe(true);
    };
    await click(tab("Safety"));
    still();
    await click(tab("General"));
    still();
    search("merge");
    search("");
    still();
    await readAgain();
    still();
    await flipKey("janitor.docker");
    still();
    opened.open = false;
    await click(tab("Safety"));
    await click(tab("General"));
    expect(part().open).toBe(false);
  });

  it("keeps a draft in General and one in Safety as it opens and through a look at another section", async () => {
    await server.open("/settings");
    const zone = screen.getByLabelText("Time zone") as HTMLInputElement;
    fireEvent.change(zone, { target: { value: "Europe/Sofia" } });
    const guard = rowOf("runtimes.claude-code.command").querySelector("input")!;
    fireEvent.change(guard, { target: { value: "/opt/claude" } });
    search("runtimes");
    await click(within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: SETTINGS_HELP.runtimes!.title }));
    expect(part().open).toBe(true);
    await click(tab("Roles"));
    expect([zone.value, guard.value]).toEqual(["Europe/Sofia", "/opt/claude"]);
    expect([zone.isConnected, guard.isConnected]).toEqual([true, true]);
    expect(barLine()).toBeDefined();
    expect(server.calls.filter((c) => c.body !== undefined)).toEqual([]);
  });

  it("shows the text of the answer to a change on another row, with no reload", async () => {
    await server.open(PATH);
    const reads = () => server.calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
    const before = reads();
    await flipKey("janitor.docker");
    expect(text()).toBe('{\n  "janitor": {\n    "docker": false\n  }\n}');
    expect(reads()).toBe(before);
  });
});

describe("a config that cannot be read", () => {
  const BROKEN = "config.json is broken";
  const errors = () => screen.queryAllByText("Could not load the settings");
  const alerts = () => screen.getAllByRole("alert").map((a) => a.textContent);
  /** The error is once on the page, above the tabs, and in no section. */
  const expectOnce = () => {
    expect(errors()).toHaveLength(1);
    expect(errors()[0]!.closest("[role=alert]")?.textContent).toBe(`Could not load the settings${BROKEN}`);
    expect(screen.queryByText("Could not load")).toBeNull();
    const body = document.querySelector(".settings-body")!;
    expect(body.contains(errors()[0]!)).toBe(false);
    expect(errors()[0]!.compareDocumentPosition(document.querySelector(".k-tabs")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text()).toBeUndefined();
    expect(within(part()).queryByText("Show the file")).toBeNull();
  };
  const everywhere = async () => {
    for (const { label } of SECTIONS) {
      await click(tab(label));
      expectOnce();
    }
    search("merge");
    expectOnce();
    search("");
  };
  /** The first read of the config fails, and with `settings` that of the settings too. */
  async function openBroken(settings = false) {
    await server.open(PATH);
    cleanup();
    server.routes["GET /api/admin/config"] = fail(500, BROKEN);
    if (settings) server.routes["GET /api/settings"] = fail(500, BROKEN);
    at(PATH);
    render(<App />);
    await screen.findByRole("alert");
    await act(async () => {});
  }

  it("shows once at the first read, for every section and a search, with no path and no text", async () => {
    await openBroken();
    expect(document.activeElement).toBe(summary());
    await everywhere();
    expect(copyButtons()).toEqual([]);
  });

  it("shows once after a read that worked, and keeps the paths and the rows, but not the text", async () => {
    await server.open(PATH, { values: { timeZone: '"UTC"' } });
    expect(text()).toContain("UTC");
    server.routes["GET /api/admin/config"] = fail(500, BROKEN);
    await readAgain();
    await everywhere();
    expect(within(part()).getByText(configView().configFile)).toBeTruthy();
    expect(rowOf("runner.intervalMinutes")).toBeTruthy();
  });

  it("gives way to the error of the settings, at the first read and at a later one", async () => {
    await openBroken(true);
    expect(alerts()).toEqual([`Could not load${BROKEN}`]);
    cleanup();
    await server.open(sectionHref("general"));
    server.routes["GET /api/admin/config"] = fail(500, BROKEN);
    server.routes["GET /api/settings"] = fail(500, BROKEN);
    await readAgain();
    expect(alerts()).toEqual([`Could not load${BROKEN}`]);
    // The settings are back first: now the config's own error is the one to show.
    server.routes["GET /api/settings"] = SETTINGS_VIEW;
    await readAgain();
    expectOnce();
  });
});
