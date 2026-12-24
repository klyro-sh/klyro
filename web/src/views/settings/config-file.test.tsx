// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { configCommand } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { fail } from "../../test-fetch";
import { click, useConfigServer } from "./test-config-server";
import { splitHelp } from "./SettingRow";
import { configView } from "./test-defaults";
import { APPLIES, moreOf, outside } from "./test-row";

const server = useConfigServer();
const PATH = "/settings?section=advanced";
const part = () => screen.getByRole("heading", { level: 2, name: "Config file", hidden: true }).closest("section") as HTMLElement;
const text = () => part().querySelector("pre")?.textContent;

describe("the Config file section", () => {
  it("shows the file's text as the server sent it, both paths and how runtimes is changed, with no control", async () => {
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
    expect(part().querySelector("input, select, textarea, button")).toBeNull();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("shows {} for no file", async () => {
    await server.open(PATH);
    expect(text()).toBe("{}");
  });

  it("shows the error and no text when the read fails, also after one that worked", async () => {
    await server.open(PATH, { values: { timeZone: '"UTC"' } });
    expect(text()).toContain("UTC");
    server.routes["GET /api/admin/config"] = fail(500, "config.json is broken");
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
    await server.open(PATH);
    const reads = () => server.calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
    const before = reads();
    await click(screen.getByLabelText(SETTINGS_HELP["janitor.docker"]!.title));
    expect(text()).toBe('{\n  "janitor": {\n    "docker": false\n  }\n}');
    expect(reads()).toBe(before);
  });
});
