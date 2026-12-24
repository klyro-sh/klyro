// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// Leaving Settings with unsaved changes: the page's own question where it moves without a load, the browser's where it does not.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PLACES } from "../../places";
import { fail } from "../../test-fetch";
import { settingLabel } from "./SettingRow";
import { barButton, barLine, barList, saveKey } from "./test-bar";
import { click, useConfigServer } from "./test-config-server";

const server = useConfigServer();
const PATH = "/settings?section=housekeeping";
const DOCKER = settingLabel("janitor.docker");
const KEEP = settingLabel("snapshots.keepDays");
const ONE = "Leave Settings? 1 unsaved change will be lost.";
const TWO = "Leave Settings? 2 unsaved changes will be lost.";

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const navigation = () => within(screen.getByRole("navigation", { name: "Views" }));
/** A place's link; the count beside its name is part of the link's name. */
const linkTo = (path: string) => navigation().getAllByRole("link").find((a) => a.getAttribute("href") === path)!;
const logo = () => screen.getByRole("link", { name: "Klyro" });
const change = () => click(field(DOCKER));
const changeTwo = async () => {
  await change();
  fireEvent.change(field(KEEP), { target: { value: "30" } });
};
const address = () => location.pathname + location.search;

/** Presses a link and says whether the app took the press over; the browser follows none here. */
async function press(link: HTMLElement, keys: { metaKey?: boolean; ctrlKey?: boolean } = {}): Promise<boolean> {
  let taken = false;
  const last = (e: Event) => {
    taken = e.defaultPrevented;
    e.preventDefault();
  };
  addEventListener("click", last);
  try {
    await act(async () => void fireEvent.click(link, keys));
  } finally {
    removeEventListener("click", last);
  }
  return taken;
}

/** Whether the browser would ask before it unloads the page. */
function browserAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  dispatchEvent(event);
  return event.defaultPrevented;
}

const MOVES = [["the logo", logo, "/inbox"], ...PLACES.filter(({ path }) => path !== "/sessions" && path !== "/settings").map(({ path, label }) => [label, () => linkTo(path), path] as const)] as const;

describe("with an unsaved change", () => {
  it.each(MOVES)("%s asks: a no keeps the address, the section and the drafts, and a yes leaves", async (_, link, to) => {
    await server.open(PATH);
    await changeTwo();
    server.agree = false;
    expect(await press(link())).toBe(true);
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(TWO);
    expect(address()).toBe(PATH);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Housekeeping");
    expect([field(DOCKER).checked, field(KEEP).value, barList().length]).toEqual([false, "30", 2]);
    server.agree = true;
    await press(link());
    expect(address()).toBe(to);
    expect(screen.queryByLabelText(DOCKER)).toBeNull();
    // The changes are gone with the page, and nothing asks for them again.
    expect(browserAsks()).toBe(false);
    await press(linkTo("/memory"));
    expect(server.confirm).toHaveBeenCalledTimes(2);
  });

  it("the question counts one change as one", async () => {
    await server.open(PATH);
    await change();
    server.agree = false;
    await press(logo());
    expect(server.confirm).toHaveBeenCalledExactlyOnceWith(ONE);
  });

  it("Sessions, which loads a page, gets only the browser's question", async () => {
    await server.open(PATH);
    await change();
    expect(await press(linkTo("/sessions"))).toBe(false);
    expect(server.confirm).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(true);
  });

  it("the link to Settings asks nothing and keeps the draft", async () => {
    await server.open(PATH);
    await change();
    expect(await press(linkTo("/settings"))).toBe(true);
    expect(server.confirm).not.toHaveBeenCalled();
    expect(address()).toBe("/settings");
    expect(field(DOCKER).checked).toBe(false);
    expect(barLine()).toBe(`${DOCKER}: On to Off`);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])("a press with %o asks nothing and is the browser's", async (keys) => {
    await server.open(PATH);
    await change();
    expect(await press(linkTo("/board"), keys)).toBe(false);
    expect(server.confirm).not.toHaveBeenCalled();
    expect(address()).toBe(PATH);
  });

  it("a sign-in screen in place of the page asks nothing, then or later", async () => {
    await server.open(PATH);
    await change();
    server.routes["GET /api/identity"] = { signIn: true, passkey: true, signedIn: false, recovery: "Run `klyro identity code`." };
    for (const path of ["remote", "config"]) server.routes[`GET /api/admin/${path}`] = fail(401, "sign in first");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByText("klyro identity code")).toBeTruthy();
    expect(server.confirm).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(false);
  });
});

describe("without an unsaved change", () => {
  const cases: ReadonlyArray<[string, () => Promise<unknown>]> = [
    ["on a page that was only opened", async () => {}],
    ["after an Undo", async () => (await change(), await click(barButton("Undo")))],
    ["after a press back", async () => (await change(), await change())],
    ["after a Save", async () => (await change(), await saveKey("janitor.docker"))],
  ];
  it.each(cases)("nothing asks %s", async (_, before) => {
    await server.open(PATH);
    await before();
    server.confirm.mockClear();
    expect(browserAsks()).toBe(false);
    await press(linkTo("/board"));
    expect(server.confirm).not.toHaveBeenCalled();
    expect(address()).toBe("/board");
    cleanup();
  });
});
