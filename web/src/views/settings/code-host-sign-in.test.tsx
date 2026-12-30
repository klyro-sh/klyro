// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The row of the sign-in to GitHub, in the whole Settings page: what it shows, when it reads, and its link to the page that signs in.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CodeHostSignIn } from "../../../../src/codehost/sign-in-row";
import { App } from "../../App";
import { at, fail } from "../../test-fetch";
import { flush } from "../../test-passkey";
import { CHANGE_ON_MAC } from "./on-mac";
import { settingLabel } from "./SettingRow";
import { barLine } from "./test-bar";
import { click, rowOf, SIGNED_IN, useConfigServer } from "./test-config-server";

const server = useConfigServer();
const PATH = "/api/admin/code-host";
const MARKUP = "<img src=x>";
const SIGNED_OUT: CodeHostSignIn = { ...SIGNED_IN, uses: null, state: "signed-out", account: null, sessions: "no", command: "gh auth login", sentence: "gh is signed out." };
const VARIABLE: CodeHostSignIn = { ...SIGNED_IN, uses: "GH_TOKEN", sessions: "no", command: "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login", sentence: "Klyro uses GH_TOKEN." };

/** The row; it has no address, so its name finds it. */
const row = () => screen.getByText("GitHub sign-in", { selector: ".setting-name" }).closest<HTMLElement>(".setting-row") ?? expect.fail("no row");
const text = () => row().textContent;
const link = () => within(row()).queryByRole("link", { name: "Sign in to GitHub", hidden: true });
const again = () => within(row()).getByRole("button", { name: "Check again" });
const reads = () => server.calls.filter((c) => c.path === PATH).length;
const tab = (name: string) => click(screen.getByRole("tab", { name }));
const lineOf = (words: string) => waitFor(() => expect(text()).toContain(words));

/** Opens a section other than General, then General on a server that answers `answer`. */
async function open(answer: unknown) {
  await server.open("/settings?section=roles");
  server.routes[`GET ${PATH}`] = answer;
  await tab("General");
  await flush();
}
async function openOnTailscale(signIn: CodeHostSignIn) {
  await server.open("/settings?section=roles");
  cleanup();
  server.routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
  server.routes[`GET ${PATH}`] = { signIn };
  at("/settings");
  render(<App remote />);
  await waitFor(() => rowOf("providers.codeHost"));
  await lineOf(signIn.sentence);
}

describe("the row of the sign-in to GitHub", () => {
  it("stands between Linear's rows and the code host's", async () => {
    await open({ signIn: SIGNED_IN });
    expect(row().nextElementSibling).toBe(rowOf("providers.codeHost"));
    expect(row().previousElementSibling).toBe(rowOf("providers.linear"));
    expect(row().closest(".setting-list")?.querySelector("h3")?.textContent).toBe("Providers");
  });

  it("reads as General comes to show and on Check again, and at no other time", async () => {
    await server.open("/settings?section=roles");
    await flush();
    expect(reads()).toBe(0);
    await tab("General");
    await flush();
    expect(reads()).toBe(1);
    await click(again());
    expect(reads()).toBe(2);
    await tab("Safety");
    await flush();
    expect(reads()).toBe(2);
  });

  it.each([SIGNED_OUT, VARIABLE])("links to the page and shows the command: $command", async (signIn) => {
    await open({ signIn });
    expect([link()?.textContent, link()?.getAttribute("href")]).toEqual(["Sign in", "/code-host-sign-in"]);
    expect([...row().querySelectorAll("code")].map((c) => c.textContent)).toEqual([signIn.command]);
  });

  it("has neither without a command", async () => {
    await open({ signIn: SIGNED_IN });
    expect([link(), row().querySelector("code")]).toEqual([null, null]);
    expect(text()).toContain("Signed in as octo-owner.");
  });

  it("names the variable whose account it is", async () => {
    await open({ signIn: VARIABLE });
    expect(text()).toContain("GH_TOKEN is signed in as octo-owner.");
    expect(text()).not.toContain("Signed in as");
  });

  it("shows an account and a hint as text", async () => {
    await open({ signIn: { ...SIGNED_IN, account: MARKUP, installHint: MARKUP } });
    expect(text()).toContain(`Signed in as ${MARKUP}.`);
    expect(text()).toContain(`To get it: ${MARKUP}`);
    expect(row().querySelector("img")).toBeNull();
  });

  it("leaves signing in to the Mac on the Tailscale page", async () => {
    await openOnTailscale(SIGNED_OUT);
    expect(text()).toContain(CHANGE_ON_MAC);
    expect([link(), row().querySelector("code")]).toEqual([null, null]);
  });

  it("shows the status alone on the Tailscale page without a command", async () => {
    await openOnTailscale(SIGNED_IN);
    expect(text()).not.toContain(CHANGE_ON_MAC);
    expect([link(), row().querySelector("code")]).toEqual([null, null]);
  });

  it("says why a read failed, and leaves the rows beside it working", async () => {
    await open(fail(500, "no answer"));
    expect(text()).toContain("Could not read the sign-in to GitHub: no answer");
    expect(text()).not.toContain("Checking");
    for (const words of ["in a terminal", "klyro config"]) expect(text()).not.toContain(words);
    expect(rowOf("providers.codeHost").textContent).toContain("github");
    fireEvent.change(within(rowOf("providers.linear")).getByLabelText(/workspace/i), { target: { value: "acme" } });
    expect(barLine()).toBeDefined();
    server.routes[`GET ${PATH}`] = { signIn: SIGNED_IN };
    await click(again());
    await lineOf(SIGNED_IN.sentence);
    expect(text()).not.toContain("no answer");
  });

  it("keeps the last answer beside why a later read failed", async () => {
    await open({ signIn: SIGNED_OUT });
    server.routes[`GET ${PATH}`] = fail(500, "no answer");
    await click(again());
    expect(text()).toContain(SIGNED_OUT.sentence);
    expect(text()).toContain("no answer");
    expect(link()).not.toBeNull();
  });

  it("drops an answer that a later read overtook", async () => {
    const held: Array<(answer: unknown) => void> = [];
    await open(() => new Promise((resolve) => held.push(resolve)));
    expect(text()).toContain("Checking");
    expect(again().getAttribute("aria-busy")).toBe("true");
    await tab("Roles");
    await tab("General");
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]?.({ signIn: SIGNED_IN }));
    await act(async () => held[0]?.({ signIn: SIGNED_OUT }));
    expect(text()).toContain(SIGNED_IN.sentence);
    expect(link()).toBeNull();
  });

  it("leaves a press on the link to the browser, which asks about an unsaved change", async () => {
    await open({ signIn: SIGNED_OUT });
    fireEvent.change(screen.getByLabelText(settingLabel("timeZone")), { target: { value: "Europe/London" } });
    expect(barLine()).toBeDefined();
    let taken: boolean | undefined;
    const last = (e: Event) => {
      taken = e.defaultPrevented;
      e.preventDefault();
    };
    addEventListener("click", last);
    await click(link() ?? expect.fail("no link"));
    removeEventListener("click", last);
    expect(taken).toBe(false);
    expect(server.confirm).not.toHaveBeenCalled();
    const leaving = new Event("beforeunload", { cancelable: true });
    dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
  });
});
