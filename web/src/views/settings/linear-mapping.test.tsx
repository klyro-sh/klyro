// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { fireEvent, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { configCommand } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { fail } from "../../test-fetch";
import { barButton, barCommand, saveKey, saveOf } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";

const server = useConfigServer();

const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>('p.status')?.textContent;
const sent = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const button = (within_: HTMLElement, name: string) => within(within_).getByRole("button", { name, hidden: true });
const question = (key: string) => SETTINGS_HELP[key]?.confirm?.text;
const signedAndPosted = (key: string, text: string) => [
  ["/api/admin/sign", { action: { kind: "config", key, value: text } }],
  ["/api/admin/config", { key, value: text, assertion: { id: "fake-assertion" } }],
];

const KEY = "providers.linear";
const SAVED = { workspace: "acme", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" };
type Name = keyof typeof SAVED;
const NAMES = Object.keys(SAVED) as Name[];
const PATH = "/settings?setting=providers.linear";
const values = { [KEY]: JSON.stringify(SAVED) };
const row = () => rowOf(KEY);
const field = (name: Name) => within(row()).getByLabelText(`Linear team mapping ${name === "team" ? "team UUID" : name}`) as HTMLInputElement;
const type = (typed: Partial<Record<Name, string>>) => {
  for (const [name, text] of Object.entries(typed)) fireEvent.change(field(name as Name), { target: { value: text } });
};
const shown = () => Object.fromEntries(NAMES.map((name) => [name, field(name).value]));
const EMPTY = { workspace: "", prefix: "", team: "", repo: "" };
const saveButton = () => saveOf(KEY);
const save = () => saveKey(KEY);
const resetButton = () => button(row(), "Reset Linear team mapping to default") as HTMLButtonElement;

describe("the Linear mapping", () => {
  it("is four empty fields with nothing to save while there is none, and the help names the command that sets the key", async () => {
    await server.open(PATH);
    expect(shown()).toEqual(EMPTY);
    expect(saveButton()).toBeNull();
    expect(resetButton().disabled).toBe(true);
    expect(row().querySelector(".k-error")).toBeNull();
    expect(row().textContent).toContain("Set the API key in its row above, under Settings > General > Providers, or with klyro linear key set; it is kept only in linear.key.");
  });

  it("asks once and sends all four as one signed value: a no keeps the draft and sends nothing", async () => {
    await server.open(PATH);
    type({ ...SAVED, workspace: " acme ", repo: "O/R" });
    const command = configCommand(KEY, JSON.stringify(SAVED));
    expect(barCommand()).toBe(command);
    server.agree = false;
    await save();
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(question(KEY));
    expect(sent()).toEqual([]);
    expect(shown()).toEqual({ ...SAVED, workspace: " acme ", repo: "O/R" });
    server.agree = true;
    await save();
    expect(server.confirm).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual(signedAndPosted(KEY, JSON.stringify(SAVED)));
    expect(resultOf(KEY)).toBe(`Ran: ${command}`);
    expect(shown()).toEqual(SAVED);
    expect(saveButton()).toBeNull();
  });

  it.each([["workspace", "other"], ["prefix", "ENG"], ["team", "22222222-2222-4222-8222-222222222222"], ["repo", "o/other"]] as const)("keeps the other three when %s changes", async (name, text) => {
    await server.open(PATH, { values });
    expect(shown()).toEqual(SAVED);
    type({ [name]: text });
    await save();
    expect(sent()).toEqual(signedAndPosted(KEY, JSON.stringify({ ...SAVED, [name]: text })));
  });

  it.each([
    ["Reset", () => click(resetButton())],
    ["the four fields emptied by hand", async () => type(EMPTY)],
    ["four fields of spaces", async () => type({ workspace: " ", prefix: " ", team: " ", repo: " " })],
  ])("takes %s of a saved mapping as null: it sends nothing until Save, which asks and posts it once", async (_, empty) => {
    await server.open(PATH, { values });
    await empty();
    expect(row().querySelector(".k-error")).toBeNull();
    expect(barCommand()).toBe(configCommand(KEY, "null"));
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
    await save();
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(question(KEY));
    expect(sent()).toEqual(signedAndPosted(KEY, "null"));
    expect(shown()).toEqual(EMPTY);
    expect(resetButton().disabled).toBe(true);
  });

  it("brings the four fields back with Undo after Reset", async () => {
    await server.open(PATH, { values });
    type({ prefix: "ENG" });
    await click(resetButton());
    expect(shown()).toEqual(EMPTY);
    await click(barButton("Undo"));
    expect(shown()).toEqual(SAVED);
    expect(saveButton()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it.each(NAMES)("has an error, and no Save, while only the %s is empty or only it is filled", async (name) => {
    await server.open(PATH, { values });
    type({ [name]: "" });
    expect(row().querySelectorAll(".k-error")).toHaveLength(1);
    expect(saveButton()).toBeNull();
    type({ ...EMPTY, [name]: SAVED[name] });
    expect(row().querySelectorAll(".k-error")).toHaveLength(3);
    expect(saveButton()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("keeps the emptied fields when the question of a Reset is declined or its change refused, and shows the refusal", async () => {
    await server.open(PATH, { values });
    server.agree = false;
    await click(resetButton());
    await save();
    expect(sent()).toEqual([]);
    expect(shown()).toEqual(EMPTY);
    server.agree = true;
    server.routes["POST /api/admin/config"] = fail(400, 'tracker "linear" needs providers.linear');
    await save();
    expect(sent()).toEqual(signedAndPosted(KEY, "null"));
    expect(resultOf(KEY)).toBe('Not changed: tracker "linear" needs providers.linear');
    expect(shown()).toEqual(EMPTY);
    expect(saveButton()).not.toBeNull();
  });

  it("only clears the draft on Reset while no mapping is saved", async () => {
    await server.open(PATH);
    type({ workspace: "acme", repo: "o" });
    await click(resetButton());
    expect(shown()).toEqual(EMPTY);
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it.each([["workspace", "42"], ["prefix", "app"], ["team", "APP"], ["repo", "o"], ["repo", ""]] as const)("shows what is wrong with the %s %j and offers no Save", async (name, text) => {
    await server.open(PATH, { values });
    type({ [name]: text });
    expect([...row().querySelectorAll(".k-error")].map((e) => e.textContent)).toEqual([expect.stringMatching(/^Must be /)]);
    expect(field(name).getAttribute("aria-invalid")).toBe("true");
    expect(saveButton()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("shows the server's refusal on the row and keeps the draft", async () => {
    await server.open(PATH, { values });
    server.routes["POST /api/admin/config"] = fail(400, "the server says <b>no</b>");
    type({ prefix: "ENG" });
    await save();
    expect(resultOf(KEY)).toBe("Not changed: the server says <b>no</b>");
    expect(field("prefix").value).toBe("ENG");
    expect(saveButton()).not.toBeNull();
  });

  it("sends nothing while no passkey is registered, for Save and for Reset", async () => {
    await server.open(PATH, { values, passkey: false });
    type({ prefix: "ENG" });
    await save();
    expect(resultOf(KEY)).toMatch(/^Not changed: providers\.linear needs your passkey/);
    await click(resetButton());
    await save();
    expect(resultOf(KEY)).toMatch(/^Not changed: providers\.linear needs your passkey/);
    expect(sent()).toEqual([]);
  });
});
