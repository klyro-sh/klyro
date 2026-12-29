// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The status of each runtime in Safety, in the whole Settings page: what a card shows, and when the page asks.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfigField, type ConfigView, configCommand } from "../../../../src/web/shared-admin";
import type { RuntimeStatus } from "../../../../src/web/shared-runtime-status";
import { ActionHost } from "../../action-dialog";
import { App } from "../../App";
import { timeOf } from "../../by-day";
import { changed } from "../../live";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";
import { fill } from "../../test-select";
import { CHANGE_ON_MAC } from "./on-mac";
import { RuntimeStatusLines } from "./RuntimeStatus";
import { saveKey } from "./test-bar";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

const PATH = "/api/admin/runtimes";
const SAFETY = "/settings?section=safety";
type Entry = Readonly<Record<string, unknown>> & { readonly kind: string };
const LOCAL = { server: "openai-compatible", model: "tiny", baseUrl: "http://127.0.0.1:8080/v1" };

let entries: Record<string, Entry>;
let calls: Call[];
let routes: Record<string, unknown>;
/** The rows the server answers, by id; one it has no row for is `ok`. */
let rows: Record<string, Partial<RuntimeStatus>>;

const field = (key: string, type: ConfigField["type"], value: unknown): ConfigField => ({ key, group: "runtimes", type, nullable: false, value: JSON.stringify(value), set: true, signed: true });
function config(): ConfigView {
  const base = configView({ runtimes: JSON.stringify(entries) });
  const own = Object.entries({ "claude-code": { kind: "claude-code" }, ...entries }).flatMap(([id, entry]: [string, Entry]) =>
    entry.kind === "local-pi"
      ? [field(`runtimes.${id}.local`, "object", entry.local)]
      : [field(`runtimes.${id}.command`, "string", entry.command ?? entry.kind), ...(entry.localModel === undefined ? [] : [field(`runtimes.${id}.localModel`, "object", entry.localModel)])],
  );
  return { ...base, fields: [...base.fields.filter((f) => !f.key.startsWith("runtimes.")), ...own] };
}
const row = (id: string, more: Partial<RuntimeStatus> = {}): RuntimeStatus => ({ id, kind: "claude-code", displayName: id, program: id, version: "1.2.3", used: true, state: "ok", sentence: `${id} says so`, signIn: "yes", ...more });
const view = () => ({ runtimes: ["claude-code", ...Object.keys(entries)].map((id) => row(id, rows[id])) });
/** The queries of the page's asks so far: "" or "?refresh=1". */
const asks = () => calls.filter((c) => c.path.startsWith(PATH)).map((c) => c.path.slice(PATH.length));

beforeEach(() => {
  entries = { cx: { kind: "codex" }, desk: { kind: "local-pi", local: LOCAL } };
  rows = {};
  calls = [];
  routes = {
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/remote": { enabled: false, login: null, localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: true }, full: true },
    "GET /api/admin/config": () => config(),
    [`GET ${PATH}`]: () => view(),
    [`GET ${PATH}?refresh=1`]: () => view(),
    "GET /api/decisions": { decisions: [], passkey: true, remote: true, full: true },
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/admin/config": ({ key, value }: { key: string; value: string }) => {
      const [, id = "", setting] = key.split(".");
      const parsed: unknown = value.startsWith("{") || value === "null" ? JSON.parse(value) : value;
      if (parsed === null) delete entries[id];
      else entries[id] = setting === undefined ? (parsed as Entry) : { ...(entries[id] as Entry), [setting]: parsed };
      return { command: configCommand(key, value), config: config() };
    },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  vi.stubGlobal("confirm", () => true);
  stubPasskey();
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  removePasskey();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const cardOf = (id: string): HTMLElement => document.getElementById(`runtime-${id}`)?.closest("section") ?? expect.fail(`no card ${id}`);
const has = (id: string, text: string | RegExp) => within(cardOf(id)).queryByText(text) !== null;
const badgeOf = (id: string) => cardOf(id).querySelector(".setting-runtime-status .k-badge");
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const again = () => screen.getByRole("button", { name: "Check again" });
const type = (label: string, value: string) => fill(screen.getByLabelText(label) as HTMLInputElement, value);
const asked = (count: number) => waitFor(() => expect(asks()).toHaveLength(count));
/** Runs what is queued: effects, and the answers they wait for. */
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
/** Tells the page that the config changed, and waits until it read it again. */
async function reread() {
  const reads = () => calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
  const before = reads();
  await act(async () => changed(false, "config"));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await settled();
}

async function open(path = SAFETY, remote = false) {
  at(path);
  render(<App remote={remote} />);
  await waitFor(() => cardOf("claude-code"));
}
async function openChecked(remote = false) {
  await open(SAFETY, remote);
  await waitFor(() => expect(badgeOf("claude-code")).not.toBeNull());
}

/** Holds back the answers to `key`, and lets each go with what it is given. */
function hold(key: string): Array<(answer: unknown) => void> {
  const held: Array<(answer: unknown) => void> = [];
  routes[key] = () => new Promise((resolve) => held.push(resolve));
  return held;
}

describe("a runtime's card", () => {
  it.each<[string, string, Partial<RuntimeStatus>]>([
    ["Ready", "good", { state: "ok" }],
    ["Ready", "good", { state: "ok", sessions: { signIn: "unknown", used: false } }],
    ["Cannot tell", "warn", { state: "ok", sessions: { signIn: "unknown", used: true } }],
    ["Not found", "bad", { state: "missing" }],
    ["Signed out", "bad", { state: "signed-out" }],
    ["Too old", "bad", { state: "too-old" }],
    ["Not ready", "bad", { state: "not-ready" }],
    ["Cannot be used", "bad", { state: "unusable" }],
    ["Cannot tell", "warn", { state: "failed" }],
    ["Cannot tell", "warn", { state: "version-unknown" }],
    ["Cannot tell", "warn", { state: "cannot-say" }],
  ])("says %s in the tone %s for %j, and neutral when nothing uses it", async (words, tone, status) => {
    rows = { "claude-code": status, cx: { ...status, used: false } };
    await openChecked();
    expect([badgeOf("claude-code")?.textContent, badgeOf("claude-code")?.className]).toEqual([words, `k-badge k-badge-${tone}`]);
    expect([badgeOf("cx")?.textContent, badgeOf("cx")?.className]).toEqual([words, "k-badge k-badge-neutral"]);
    expect(has("cx", /cx says so/)).toBe(true);
    expect(has("cx", "1.2.3")).toBe(true);
  });

  it("shows whether a local server answers, with no sign-in, and a missing program's hint", async () => {
    rows = { desk: { kind: "local-pi", version: null, signIn: "none", state: "not-ready", sentence: "no model server answers" }, cx: { state: "missing", version: null, signIn: "unknown", installHint: "Install it from <b>there</b>" } };
    await openChecked();
    expect(has("desk", /no model server answers/)).toBe(true);
    expect(has("desk", /sign-in/i)).toBe(false);
    expect(has("cx", "To get it: Install it from <b>there</b>")).toBe(true);
    expect(has("cx", "could not tell")).toBe(true);
  });

  it.each<[string, Partial<RuntimeStatus>, readonly string[]]>([
    ["signed out", { state: "signed-out", signIn: "no" }, ["klyro runtime sign-in cx"]],
    ["signed out in both", { state: "signed-out", signIn: "no", sessions: { signIn: "no", used: true } }, ["klyro runtime sign-in cx", "klyro runtime sign-in cx --sessions"]],
    ["signed in", { sessions: { signIn: "yes", used: true } }, []],
    ["with sessions nothing uses", { sessions: { signIn: "no", used: false } }, []],
    ["missing", { state: "missing", signIn: "no", sessions: { signIn: "no", used: true } }, []],
  ])("shows the commands for a runtime %s", async (_, status, commands) => {
    rows = { cx: status };
    await openChecked();
    expect([...cardOf("cx").querySelectorAll(".setting-runtime-status code")].map((c) => c.textContent)).toEqual(commands);
    expect(has("cx", "not needed")).toBe(status.sessions?.used === false);
  });

  it("links to the page that signs in, for each sign-in that is missing", async () => {
    rows = { cx: { state: "signed-out", signIn: "no", sessions: { signIn: "no", used: true } }, desk: { kind: "local-pi", signIn: "none", state: "not-ready" } };
    await openChecked();
    const links = within(cardOf("cx")).getAllByRole("link", { name: /^Sign in/ });
    expect(links.map((a) => [a.getAttribute("aria-label"), a.textContent, a.getAttribute("href")])).toEqual([
      ["Sign in to cx", "Sign in", "/runtime-sign-in?runtime=cx"],
      ["Sign in Klyro's sessions on cx", "Sign in", "/runtime-sign-in?runtime=cx&sessions=1"],
    ]);
    expect(within(cardOf("desk")).queryByRole("link", { name: /^Sign in/ })).toBeNull();
    // The browser loads the page: the click is not taken over.
    let taken: boolean | undefined;
    const stop = (e: Event) => {
      taken = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener("click", stop);
    await click(links[0] as HTMLElement);
    document.removeEventListener("click", stop);
    expect(taken).toBe(false);
  });

  it("encodes the id in the link, for a made-up row", () => {
    const id = "a&sessions=1 b/?#";
    const checks = { rows: [row(id, { state: "signed-out", signIn: "no" })], busy: false, error: undefined, checkedAt: undefined, again: () => {} };
    render(
      <ActionHost remote={false}>
        <RuntimeStatusLines id={id} checks={checks} />
      </ActionHost>,
    );
    const { pathname, searchParams, hash } = new URL(screen.getByRole("link", { name: `Sign in to ${id}` }).getAttribute("href") ?? "", location.href);
    expect([pathname, [...searchParams], hash]).toEqual(["/runtime-sign-in", [["runtime", id]], ""]);
  });

  it("leaves signing in to the Mac on the Tailscale page, which checks again as well", async () => {
    rows = { cx: { state: "signed-out", signIn: "no", sessions: { signIn: "yes", used: true } } };
    await openChecked(true);
    const lineOf = (id: string, label: string) => within(cardOf(id)).getByText(label).nextElementSibling?.textContent;
    expect(lineOf("cx", "Sign-in")).toBe(`not signed in. ${CHANGE_ON_MAC}`);
    expect(lineOf("cx", "Sessions' sign-in")).toBe("signed in");
    expect(lineOf("claude-code", "Sign-in")).toBe("signed in");
    expect(document.body.textContent).not.toContain("klyro runtime sign-in");
    expect(document.querySelector('a[href^="/runtime-sign-in"]')).toBeNull();
    await click(again());
    expect(asks()).toEqual(["", "?refresh=1"]);
  });
});

describe("when the page asks", () => {
  it("asks anew on Check again, keeps the cards meanwhile and says when it checked", async () => {
    const [first, second] = ["2026-12-14T10:05:00Z", "2026-12-14T10:17:00Z"] as const;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(first) });
    await openChecked();
    const status = () => again().parentElement?.querySelector('[role="status"]')?.textContent;
    expect(status()).toBe(`Checked at ${timeOf(first)}.`);
    const held = hold(`GET ${PATH}?refresh=1`);
    await click(again());
    expect(asks()).toEqual(["", "?refresh=1"]);
    expect([again().getAttribute("aria-busy"), status(), badgeOf("cx")?.textContent]).toEqual(["true", "Klyro is checking the runtimes.", "Ready"]);
    rows = { cx: { state: "too-old" } };
    vi.setSystemTime(new Date(second));
    await act(async () => held[0]?.(view()));
    expect(badgeOf("cx")?.textContent).toBe("Too old");
    expect(status()).toBe(`Checked at ${timeOf(second)}.`);
  });

  it("asks once as Safety opens, and again after another tab and after a search, never while it is hidden", async () => {
    await open("/settings?section=general");
    await settled();
    expect(asks()).toEqual([]);
    await click(screen.getByRole("tab", { name: "Safety" }));
    await asked(1);
    await click(screen.getByRole("tab", { name: "Roles" }));
    entries = { ...entries, late: { kind: "codex" } };
    await act(async () => changed(false, "config"));
    await waitFor(() => cardOf("late"));
    await settled();
    expect(asks()).toHaveLength(1);
    await click(screen.getByRole("tab", { name: "Safety" }));
    await asked(2);
    type("Find a setting", "sandbox");
    await settled();
    expect(asks()).toHaveLength(2);
    type("Find a setting", "");
    await asked(3);
    await settled();
    expect(asks()).toEqual(["", "", ""]);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "a runtime is added",
      async () => {
        type("New runtime id", "late");
        await click(screen.getByRole("button", { name: "Add runtime" }));
      },
    ],
    ["one is removed", () => click(screen.getByRole("button", { name: "Remove the runtime cx" }))],
    [
      "one has a new command",
      async () => {
        type("cx: Command", "/opt/codex");
        await saveKey("runtimes.cx.command");
      },
    ],
    [
      "one has a new local server",
      async () => {
        type("desk: Local server model", "big");
        await saveKey("runtimes.desk.local");
      },
    ],
    [
      "one has a new model on this machine",
      async () => {
        entries = { ...entries, cx: { kind: "codex", localModel: { baseUrl: "http://127.0.0.1:11434/v1", model: "big", contextTokens: 65_536 } } };
        await act(async () => changed(false, "config"));
      },
    ],
    [
      "the config gained one elsewhere",
      async () => {
        entries = { ...entries, late: { kind: "codex" } };
        await act(async () => changed(false, "config"));
      },
    ],
  ])("asks once after %s", async (_, change) => {
    await openChecked();
    await change();
    await asked(2);
    // The same config read again is no change.
    await reread();
    expect(asks()).toEqual(["", ""]);
  });

  it("drops a late answer of an older request", async () => {
    const held = hold(`GET ${PATH}`);
    await open();
    await asked(1);
    expect(has("cx", "Checking")).toBe(true);
    // The button is busy, so the newer request comes from a change of the config.
    entries = { ...entries, late: { kind: "codex" } };
    await act(async () => changed(false, "config"));
    await asked(2);
    rows = { cx: { state: "too-old" } };
    await act(async () => held[1]?.(view()));
    rows = {};
    await act(async () => held[0]?.(view()));
    expect(badgeOf("cx")?.textContent).toBe("Too old");
  });

  it("asks nothing in 10 minutes while Safety shows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openChecked();
    const before = calls.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
    // The page's own polls ran, so the timers did.
    expect(calls.length).toBeGreaterThan(before);
    expect(asks()).toEqual([""]);
  });
});

describe("a check that fails", () => {
  const saves = async () => {
    type("cx: Command", "/opt/codex");
    await saveKey("runtimes.cx.command");
    expect(entries.cx).toMatchObject({ command: "/opt/codex" });
  };
  const errors = () => screen.queryAllByText("Could not check the runtimes");

  it("says so once, with Not known on the cards, and leaves the settings usable", async () => {
    routes[`GET ${PATH}`] = fail(500, "no answer");
    await open();
    await waitFor(() => expect(errors()).toHaveLength(1));
    expect(screen.getAllByText("no answer")).toHaveLength(1);
    for (const id of ["claude-code", "cx", "desk"]) expect(has(id, "Not known"), id).toBe(true);
    await saves();
  });

  it("keeps the rows of an earlier answer", async () => {
    await openChecked();
    routes[`GET ${PATH}?refresh=1`] = fail(500, "no answer");
    await click(again());
    expect(errors()).toHaveLength(1);
    expect([badgeOf("cx")?.textContent, screen.queryByText("Not known")]).toEqual(["Ready", null]);
    await saves();
  });
});
