// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { fireEvent, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { type ConfigView, configCommand } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { fail } from "../../test-fetch";
import { choose, chosen, optionsOf } from "../../test-select";
import { barButton, barCommand, saveKey, saveOf } from "./test-bar";
import { click, rowOf, useConfigServer } from "./test-config-server";
import { configView } from "./test-defaults";

const server = useConfigServer();

const KEY = "providers.repoCodeHosts";
const PATH = `/settings?setting=${KEY}`;
const LABEL = "Code host per repo";
const row = () => rowOf(KEY);
const sent = () => server.calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const signedAndPosted = (text: string) => [
  ["/api/admin/sign", { action: { kind: "config", key: KEY, value: text } }],
  ["/api/admin/config", { key: KEY, value: text, assertion: { id: "fake-assertion" } }],
];
const button = (name: string) => within(row()).getByRole("button", { name, hidden: true }) as HTMLButtonElement;
const reset = () => click(button(`Reset ${LABEL} to default`));
const add = async (repo: string) => {
  fireEvent.change(within(row()).getByLabelText(`Add to ${LABEL}`), { target: { value: repo } });
  await click(button("Add"));
};
const repos = () => [...row().querySelectorAll(".k-list-text")].map((e) => e.textContent);
const selects = () => [...row().querySelectorAll(".k-select")];
const hostOf = (repo: string) => within(row()).getByLabelText(`Code host of ${repo}`);
const pick = (repo: string, host: string) => choose(hostOf(repo), host);
const offered = (repo: string) => optionsOf(hostOf(repo)).map((o) => o.value);
const line = () => row().querySelector(".setting-hosts")?.textContent;
const result = () => row().querySelector("p.status")?.textContent;
const values = (hosts: object) => ({ [KEY]: JSON.stringify(hosts) });

/** A config view with these code hosts to choose from, and `codeHost` as the default one. */
function withHosts(hosts: object, choices: readonly string[], codeHost = "github"): ConfigView {
  const view = configView({ ...values(hosts), "providers.codeHost": JSON.stringify(codeHost) });
  return { ...view, fields: view.fields.map((f) => (f.key === "providers.codeHost" ? { ...f, choices: [...choices] } : f)) };
}
const TWO = ["github", "other"];
const SAVED = { "o/b": "github", "o/a": "other" };

describe("the code host per repo", () => {
  it.each([
    ["adding", () => add(" o/c "), { ...SAVED, "o/c": "github" }],
    ["changing", async () => pick("o/b", "other"), { "o/b": "other", "o/a": "other" }],
    ["removing", () => click(button("Remove o/b")), { "o/a": "other" }],
  ])("shows the whole command for %s a repo, and asks once and posts one signed value on Save", async (_, change, after) => {
    await server.open(PATH, { view: withHosts(SAVED, TWO) });
    expect(saveOf(KEY)).toBeNull();
    await change();
    const text = JSON.stringify(after);
    expect(barCommand()).toBe(configCommand(KEY, text));
    expect(repos()).toEqual(Object.keys(after));
    expect(server.confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
    await saveKey(KEY);
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(SETTINGS_HELP[KEY]?.confirm?.text);
    expect(sent()).toEqual(signedAndPosted(text));
    expect(result()).toBe(`Ran: ${configCommand(KEY, text)}`);
    expect(repos()).toEqual(Object.keys(after));
    expect(saveOf(KEY)).toBeNull();
  });

  it("keeps the draft and sends nothing after a no to the question", async () => {
    await server.open(PATH);
    await add("o/r");
    server.agree = false;
    await saveKey(KEY);
    expect(server.confirm).toHaveBeenCalledOnce();
    expect(sent()).toEqual([]);
    expect(repos()).toEqual(["o/r"]);
    expect(saveOf(KEY)).not.toBeNull();
  });

  it("empties the list with Reset, brings it back with Undo, and sends {}", async () => {
    await server.open(PATH, { values: values({ "o/a": "github", "o/b": "github" }) });
    await reset();
    expect(repos()).toEqual([]);
    await click(barButton("Undo"));
    expect(repos()).toEqual(["o/a", "o/b"]);
    expect(saveOf(KEY)).toBeNull();
    expect(sent()).toEqual([]);
    await reset();
    await saveKey(KEY);
    expect(sent()).toEqual(signedAndPosted("{}"));
    expect(button(`Reset ${LABEL} to default`).disabled).toBe(true);
  });

  it.each([
    ["in capitals", "O/R", "Must be owner/repo in lower case."],
    ["without a slash", "repo", "Must be owner/repo in lower case."],
    ["with a control character", "o/r\u0007x", "Must be owner/repo in lower case."],
    ["that is in the list", "o/a", "o/a is already in the list."],
  ])("refuses a repo %s in the field", async (_, repo, message) => {
    await server.open(PATH, { values: values({ "o/a": "github" }) });
    await add(repo);
    expect(row().querySelector(".k-error")?.textContent).toBe(message);
    expect(repos()).toEqual(["o/a"]);
    expect(saveOf(KEY)).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("shows the server's refusal on the row and keeps the draft", async () => {
    await server.open(PATH);
    server.routes["POST /api/admin/config"] = fail(400, "the server says <b>no</b>");
    await add("o/r");
    await saveKey(KEY);
    expect(result()).toBe("Not changed: the server says <b>no</b>");
    expect(repos()).toEqual(["o/r"]);
    expect(saveOf(KEY)).not.toBeNull();
  });

  it("has no dropdown with one choice, and says where the repos are", async () => {
    await server.open(PATH);
    expect(line()).toBe("Every repo is on github, the default.");
    await add("o/r");
    expect(line()).toBe("All on github.");
    expect(selects()).toEqual([]);
  });

  it("has a dropdown per repo with two choices, and the line only for an empty list", async () => {
    await server.open(PATH, { view: withHosts(SAVED, TWO, "other") });
    expect(selects()).toHaveLength(2);
    expect([chosen(hostOf("o/b")), chosen(hostOf("o/a"))]).toEqual(["github", "other"]);
    expect(offered("o/b")).toEqual(TWO);
    expect(line()).toBeUndefined();
    await add("o/new");
    expect(chosen(hostOf("o/new"))).toBe("other");
    await reset();
    expect(line()).toBe("Every repo is on other, the default.");
  });

  it("gives a new repo the first choice while the default host is no choice", async () => {
    await server.open(PATH, { view: withHosts({}, TWO, "gone") });
    expect(line()).toBe("Every repo is on gone, the default.");
    await add("o/r");
    expect(chosen(hostOf("o/r"))).toBe("github");
  });

  it.each(["null", "1", '""', "not JSON"])("names no default host while the one it is sent is %s, and still adds a repo", async (value) => {
    const view = withHosts({}, TWO);
    await server.open(PATH, { view: { ...view, fields: view.fields.map((f) => (f.key === "providers.codeHost" ? { ...f, value } : f)) } });
    expect(line()).toBeUndefined();
    await add("o/r");
    expect(chosen(hostOf("o/r"))).toBe("github");
  });

  it("shows a saved host that is no choice, and offers it until another is saved", async () => {
    await server.open(PATH, { values: values({ "o/a": "gone", "o/b": "github" }) });
    expect(selects()).toHaveLength(1);
    expect(chosen(hostOf("o/a"))).toBe("gone");
    expect(offered("o/a")).toEqual(["gone", "github"]);
    expect(line()).toBeUndefined();
    pick("o/a", "github");
    expect(offered("o/a")).toEqual(["gone", "github"]);
    expect(line()).toBe("All on github.");
    await saveKey(KEY);
    expect(sent()).toEqual(signedAndPosted('{"o/a":"github","o/b":"github"}'));
    expect(selects()).toEqual([]);
  });

  it.each(["null", "[]", '{"o/r":1}', '{"<img src=x>":"github"}'])("shows the bad value %s as text, and Reset saves {}", async (bad) => {
    await server.open(PATH, { values: { [KEY]: bad } });
    expect(row().querySelector(".setting-value")?.textContent).toBe(bad);
    expect(row().querySelector(".k-list-add, .k-select, img")).toBeNull();
    await reset();
    await saveKey(KEY);
    expect(sent()).toEqual(signedAndPosted("{}"));
    expect(row().querySelector(".setting-value")).toBeNull();
    expect(line()).toBe("Every repo is on github, the default.");
  });

  it("cannot save a value over 4000 characters", async () => {
    const long = `o/${"x".repeat(3970)}`;
    await server.open(PATH, { values: values({ [long]: "github" }) });
    expect(row().querySelector(".k-error")).toBeNull();
    await add("o/one-too-many");
    expect(row().querySelector(".k-error")?.textContent).toBe("At most 4000 characters in all.");
    expect(saveOf(KEY)).toBeNull();
    expect(barCommand()).toBeUndefined();
    expect(sent()).toEqual([]);
  });
});
