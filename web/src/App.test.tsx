// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionViewJson, NowView, RolesView, RoleView, SettingsView, UpdatesView } from "../../src/web/shared";
import type { ConfigView, HealthView, RemoteView } from "../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../src/web/shared-settings-help";
import { ActionHost } from "./action-dialog";
import { App, isRemote, viewFor } from "./App";
import { Markdown } from "./views/Improve";
import { Now, needHref } from "./views/Now";
import { CHOICES, SETTINGS_DEFAULTS } from "./views/settings/test-defaults";
import { at, type Call, fail, stubFetch } from "./test-fetch";

// xterm.js needs a real browser's layout; which terminal the Sessions page picks is what is tested here.
vi.mock("./views/terminal/LiveTerminal", async (original) => ({
  ...(await original<typeof import("./views/terminal/LiveTerminal")>()),
  LiveTerminal: ({ name }: { name: string }) => <div data-testid="terminal">{`${name} live`}</div>,
}));

// The suite runs files in parallel; under load a first render can take over the default second.
configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function decision(id: string, extra: { askFirst?: string; needsSignature?: boolean } = {}): DecisionViewJson {
  return {
    decision: {
      status: "open",
      postedAt: "2026-12-10T10:00:00Z",
      digest: `digest-${id}`,
      posted: {
        id,
        track: "o/r#1",
        session: "klyro-manager-o-r-1",
        question: `Question ${id}?`,
        why: "The brief does not say.",
        evidence: [{ fact: "Reads go to GitHub", source: "src/cli.ts:40" }],
        options: [
          { id: "none", label: "No cache", effect: "Always fresh.", example: "Fails offline." },
          { id: "disk", label: "Cache on disk", effect: "Works offline.", example: "Works on a plane." },
        ],
        recommended: "disk",
        recommendedBecause: "Offline use was asked for.",
        meanwhile: "I build the parser.",
        important: false,
        ...(extra.askFirst !== undefined ? { askFirst: extra.askFirst } : {}),
      },
    },
    needsSignature: extra.needsSignature ?? false,
    signature: { state: "unsigned" },
    settled: false,
  };
}

describe("app", () => {
  it("opens the view the address names, and Decisions for an unknown one", () => {
    expect(viewFor("/inbox")).toBe("/inbox");
    expect(viewFor("/nowhere")).toBe("/inbox");
    expect(viewFor("/system")).toBe("/system?tab=health");
    expect(viewFor("/system?tab=x")).toBe("/system?tab=health");
    expect(viewFor("/system?finding=N-1&tab=improve")).toBe("/system?tab=improve");
  });

  it("lists Memory after Shipped on the localhost page, and only there", async () => {
    expect(viewFor("/memory")).toBe("/memory");
    expect(viewFor("/memory", true, false)).toBe("/inbox");
    at("/memory");
    routes["GET /api/memory"] = { repos: [], facts: [] };
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Memory" })).toBeTruthy();
    const links = within(screen.getByRole("navigation", { name: "Views" })).getAllByRole("link").map((a) => a.textContent);
    expect(links.slice(3, 5)).toEqual(["Shipped", "Memory"]);
    expect(document.title).toBe("Memory · Klyro");
  });

  it("moves between views without reloading, and every API call sends the X-Klyro header", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    routes["GET /api/shipped"] = { days: [], timeZone: "UTC", total: 0 };
    render(<App />);
    expect(await screen.findByText("Nothing waits for you.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Inbox" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("link", { name: "Shipped" }));
    expect(await screen.findByText("Nothing merged in the last 7 days.")).toBeTruthy();
    expect(location.pathname).toBe("/shipped");
    expect(document.title).toBe("Shipped · Klyro");
    expect(calls.every((c) => c.headers["X-Klyro"] === "1")).toBe(true);
  });
});

describe("over Tailscale", () => {
  it("offers only Inbox, Sessions and More, and sends a passkey answer to the localhost page", async () => {
    expect(isRemote("localhost")).toBe(false);
    expect(isRemote("mac.tail1234.ts.net")).toBe(true);
    expect(viewFor("/settings", true)).toBe("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [decision("plain"), decision("deploy", { askFirst: "production", needsSignature: true })],
      passkey: false,
      remote: true,
    };
    routes["GET /api/sessions"] = { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] };
    at("/inbox");
    render(<App remote />);
    const nav = await screen.findByRole("navigation", { name: "Views" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Inbox", "Sessions", "More"]);
    const deploy = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(deploy).getByText("This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.")).toBeTruthy();
    // Over Tailscale neither the signed answer nor withdrawing it is offered: both are refused there.
    expect(within(deploy).queryAllByRole("button").map((b) => b.textContent)).toEqual([]);
    expect(within(deploy).getByText("A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.")).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "Question plain?" })).getAllByRole("button").length).toBe(3);
    expect(screen.queryByText(/No passkey yet/)).toBeNull();
    fireEvent.click(within(nav).getByRole("link", { name: /^Sessions/ }));
    expect(await screen.findByText("klyro-worker-x")).toBeTruthy();
  });
});

describe("over Tailscale with a passkey for the Tailscale page", () => {
  it("offers to sign there, and asks for the enrollment code before registering", async () => {
    routes["GET /api/decisions"] = { decisions: [decision("deploy", { askFirst: "production", needsSignature: true })], passkey: true, remote: true };
    at("/inbox");
    const { unmount } = render(<App remote />);
    const deploy = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(deploy).getAllByRole("button").map((b) => b.textContent?.startsWith("Sign: "))).toContain(true);
    unmount();

    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true };
    render(<App remote />);
    const register = await screen.findByRole("button", { name: "Register a passkey" });
    expect((register as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Enrollment code" }), { target: { value: "ABCDE-FGHJK" } });
    expect((register as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("over Tailscale with remote.full", () => {
  const FULL_NAV = ["Inbox", "Board", "Sessions", "Shipped", "Memory", "System", "Settings", "More"];
  const navLinks = () => within(screen.getByRole("navigation", { name: "Views" })).getAllByRole("link").map((a) => a.querySelector("span")?.textContent);
  const health: HealthView = { at: new Date().toISOString(), passkey: false, checks: [{ name: "config", status: "ok", detail: "valid" }], fixes: [] };
  const sessions = { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] };
  /** Clicks a link and says whether the page took the click over (preventDefault), stopping the browser's own navigation either way. */
  const clickTakenOver = (link: HTMLElement) => {
    let taken = false;
    const stop = (e: Event) => {
      taken = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener("click", stop);
    fireEvent.click(link);
    document.removeEventListener("click", stop);
    return taken;
  };

  it("picks the views by remote and full", () => {
    expect(viewFor("/settings", true)).toBe("/inbox");
    expect(viewFor("/settings", true, true)).toBe("/settings");
    expect(viewFor("/", true, true)).toBe("/inbox");
    expect(viewFor("/", false)).toBe("/inbox");
    expect(viewFor("/health", true)).toBe("/inbox");
    expect(viewFor("/health", true, true)).toBe("/system?tab=health");
  });

  it("shows every view once the server says full is on", async () => {
    at("/system?tab=health");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/health"] = health;
    render(<App remote />);
    expect(await screen.findByRole("heading", { name: "Health" })).toBeTruthy();
    expect(navLinks()).toEqual(FULL_NAV);
  });

  it("shows no view until the read answers, then the one the address names", async () => {
    at("/system?tab=health");
    let answer: (v: unknown) => void = () => {};
    routes["GET /api/decisions"] = () => new Promise((resolve) => (answer = resolve));
    routes["GET /api/health"] = health;
    render(<App remote />);
    await waitFor(() => expect(calls.some((c) => c.path === "/api/decisions")).toBe(true));
    const main = screen.getByRole("main");
    expect(main.children).toHaveLength(0);
    expect(navLinks()).toEqual(["Inbox", "Sessions", "More"]);
    await act(async () => answer({ decisions: [], passkey: false, remote: true, full: true }));
    expect(await within(main).findByRole("heading", { name: "Health" })).toBeTruthy();
  });

  it("follows the browser's back and forward with every view", async () => {
    at("/system?tab=health");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/health"] = health;
    routes["GET /api/settings"] = settingsView;
    render(<App remote />);
    await screen.findByRole("heading", { name: "Health" });
    act(() => {
      history.pushState(null, "", "/settings");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
  });

  it("follows a back or forward pressed as the first view shows, before React re-subscribes", async () => {
    at("/system?tab=health");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/health"] = health;
    routes["GET /api/settings"] = settingsView;
    // Fire the popstate the moment the first view is in the DOM: React has committed full = true but not yet run that
    // commit's effects. A listener that closed over full = false sent this press to Decisions; a loaded machine hit it now and then.
    const pressed = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (document.querySelector("main h1") === null) return;
        observer.disconnect();
        history.pushState(null, "", "/settings");
        dispatchEvent(new PopStateEvent("popstate"));
        resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    render(<App remote />);
    await pressed;
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
  });

  it("shows the owner's actions on Now with full on, and hides them without it", async () => {
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    const now: NowView = {
      at: new Date().toISOString(),
      needsYou: [{ kind: "session", text: "klyro-worker-o-r-7 waits", actions: [{ id: "peek", label: "Peek", session: "klyro-worker-o-r-7" }] }],
      tracks: [
        {
          ref: "o/r#1",
          title: "Cache work",
          url: "https://github.com/o/r/issues/1",
          paused: false,
          requireSignature: false,
          fresh: true,
          columns: { ...empty, ready: [{ ref: "o/r#2", title: "Parser", url: "https://github.com/o/r/issues/2", askBeforeMerge: false, blocked: false, urgent: false }] },
        },
      ],
      sessions: [],
      health: [],
    };
    const show = async (full: boolean) => {
      at("/board");
      routes["GET /api/now"] = now;
      if (full) {
        routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
        render(<App remote />);
      } else {
        // Without full the page never opens Now, so the view is rendered as the Tailscale page's host would hold it.
        render(
          <ActionHost remote>
            <Now />
          </ActionHost>,
        );
      }
      expect(await screen.findByText("klyro-worker-o-r-7 waits")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Actions for o/r#2" }));
      const menu = within(screen.getByRole("menu", { name: "Actions for o/r#2" }));
      return {
        buttons: ["Run runner", "Run clerk", "Start manager", "Pause", "Remove track", "Peek"].map((name) => screen.queryByRole("button", { name }) !== null),
        menu: ["Set status", "Start worker"].map((name) => menu.queryByRole("menuitem", { name }) !== null),
      };
    };
    expect(await show(true)).toEqual({ buttons: [true, true, true, true, true, true], menu: [true, true] });
    cleanup();
    expect(await show(false)).toEqual({ buttons: [false, false, false, false, false, false], menu: [false, false] });
  });

  it("keeps Decisions and Sessions when the server sends no full, or the read fails", async () => {
    at("/settings");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true };
    render(<App remote />);
    expect(await screen.findByText("Nothing waits for you.")).toBeTruthy();
    expect(navLinks()).toEqual(["Inbox", "Sessions", "More"]);
    cleanup();
    at("/inbox");
    routes["GET /api/decisions"] = fail(500, "broken");
    render(<App remote />);
    await waitFor(() => expect(calls.filter((c) => c.path === "/api/decisions").length).toBeGreaterThan(1));
    expect(navLinks()).toEqual(["Inbox", "Sessions", "More"]);
    expect(screen.getByRole("heading", { name: "Decisions" })).toBeTruthy();
  });

  it("reads no full signal of its own on the localhost page", async () => {
    at("/board");
    routes["GET /api/now"] = { at: new Date().toISOString(), needsYou: [], tracks: [], sessions: [], health: [] } satisfies NowView;
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Now" })).toBeTruthy();
    // The one read is the Inbox count's.
    expect(calls.filter((c) => c.path === "/api/decisions")).toHaveLength(1);
  });

  it("shows session actions and the live terminal with full on, and the read-only screen without it", async () => {
    at("/sessions");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/sessions"] = sessions;
    render(<App remote />);
    const name = await screen.findByText("klyro-worker-x");
    expect(screen.getByRole("columnheader", { name: "Actions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Peek at klyro-worker-x" })).toBeTruthy();
    fireEvent.click(name);
    expect((await screen.findByTestId("terminal")).textContent).toBe("klyro-worker-x live");
    expect(screen.queryByLabelText("Screen of klyro-worker-x")).toBeNull();
    cleanup();

    at("/sessions");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true };
    render(<App remote />);
    fireEvent.click(await screen.findByText("klyro-worker-x"));
    expect(await screen.findByLabelText("Screen of klyro-worker-x")).toBeTruthy();
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
  });

  it("loads the Sessions page, and leaves it, as a page with full on", async () => {
    at("/system?tab=health");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/health"] = health;
    render(<App remote />);
    await screen.findByRole("heading", { name: "Health" });
    expect(clickTakenOver(screen.getByRole("link", { name: "Sessions" }))).toBe(false);
    cleanup();
    at("/sessions");
    routes["GET /api/sessions"] = sessions;
    render(<App remote />);
    await screen.findByText("klyro-worker-x");
    await waitFor(() => expect(navLinks()).toEqual(FULL_NAV));
    expect(clickTakenOver(screen.getByRole("link", { name: "System" }))).toBe(false);
    // Between two other views the page still moves without loading.
    cleanup();
    at("/system?tab=health");
    render(<App remote />);
    await screen.findByRole("heading", { name: "Health" });
    expect(clickTakenOver(screen.getByRole("link", { name: "Shipped" }))).toBe(true);
  });

  describe("with a local passkey registered", () => {
    const REFUSED = "this page has no passkey of yours; enroll one first";
    const base = () => {
      routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
      routes["GET /api/settings"] = settingsView;
      routes["POST /api/sign/challenge"] = fail(403, REFUSED);
    };

    it("shows the refusal when All settings saves a key, and sends nothing", async () => {
      base();
      at("/settings?section=advanced");
      routes["GET /api/admin/config"] = {
        configFile: "/c",
        stateDir: "/s",
        passkey: true,
        fields: [{ key: "inbox.port", group: "inbox", type: "integer", nullable: false, min: 1024, max: 65535, value: "6767", default: "6767", set: false, signed: false }],
      } satisfies ConfigView;
      render(<App remote />);
      const input = await screen.findByLabelText(/inbox\.port/);
      fireEvent.change(input, { target: { value: "6800" } });
      const row = (input as HTMLElement).closest(".row") as HTMLElement;
      await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
      expect(await screen.findByText(`Not changed: ${REFUSED}`)).toBeTruthy();
      expect(calls.some((c) => c.path === "/api/admin/config" && c.body !== undefined)).toBe(false);
    });

    it("shows the refusal when Health uninstalls the jobs, and sends nothing", async () => {
      base();
      at("/system?tab=health");
      routes["GET /api/health"] = { ...health, passkey: true };
      routes["GET /api/health/jobs"] = {};
      vi.stubGlobal("confirm", vi.fn(() => true));
      render(<App remote />);
      // The checks are in, so the page knows a passkey is registered.
      expect(await screen.findByText("valid")).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Uninstall the scheduled jobs" })));
      expect(await screen.findByText(REFUSED)).toBeTruthy();
      expect(calls.some((c) => c.path === "/api/health/run")).toBe(false);
    });

    it("shows the refusal when Roles saves a prompt, and sends nothing", async () => {
      base();
      at("/settings?section=roles");
      routes["GET /api/roles"] = { ...rolesView, passkey: true };
      vi.stubGlobal("confirm", vi.fn(() => true));
      render(<App remote />);
      const additions = await screen.findByLabelText("manager additions");
      fireEvent.change(additions, { target: { value: "Be brief." } });
      const card = (additions as HTMLElement).closest(".k-card") as HTMLElement;
      await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Save additions" })));
      expect(await screen.findByText(`Not changed: ${REFUSED}`)).toBeTruthy();
      expect(calls.some((c) => c.path === "/api/roles/prompt")).toBe(false);
    });
  });

  it("shows the server's refusal of a key the local passkey guards", async () => {
    const refused = "inbox.port needs your passkey, which signs only on the localhost page on Klyro's machine";
    at("/settings?section=advanced");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/config"] = {
      configFile: "/c",
      stateDir: "/s",
      passkey: false,
      fields: [{ key: "inbox.port", group: "inbox", type: "integer", nullable: false, min: 1, max: 65535, value: "6767", default: "6767", set: false, signed: false }],
    } satisfies ConfigView;
    routes["POST /api/admin/config"] = fail(403, refused);
    render(<App remote />);
    const input = await screen.findByLabelText(/inbox\.port/);
    fireEvent.change(input, { target: { value: "6800" } });
    const row = (input as HTMLElement).closest(".row") as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(await screen.findByText(`Not changed: ${refused}`)).toBeTruthy();
  });

  it("signs a General change with a remote passkey, and never sends it unsigned", async () => {
    at("/settings");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/sign/challenge"] = { challenge: "abc" };
    render(<App remote />);
    const zone = await screen.findByLabelText("Time zone");
    fireEvent.change(zone, { target: { value: "Europe/London" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/sign/challenge")?.body).toEqual({ action: { kind: "settings", change: { kind: "config", key: "timeZone", value: "Europe/London" } } });
    expect(await screen.findByText(/^Not changed: /)).toBeTruthy();
    expect(calls.some((c) => c.path === "/api/settings" && c.body !== undefined)).toBe(false);
  });

  it("signs a loosening track switch with a remote passkey, never the local one", async () => {
    at("/settings?section=tracks");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = { enabled: true, login: "owner@example.com", localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: true }, full: true } satisfies RemoteView;
    routes["POST /api/sign/challenge"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App remote />);
    const box = await screen.findByLabelText("o/r#1 Auto merge");
    // Wait for the remote view, so the local passkey would have been asked for were this the localhost page.
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await act(async () => fireEvent.click(box));
    expect(calls.find((c) => c.path === "/api/sign/challenge")?.body).toEqual({ action: { kind: "settings", change: { kind: "switch", track: "o/r#1", name: "autoMerge", value: "true" } } });
    expect(calls.some((c) => c.path === "/api/admin/sign")).toBe(false);
  });

  it("changes the theme from Appearance in this browser only, with no request and no signature", async () => {
    // Node's own localStorage, off without --localstorage-file, hides happy-dom's.
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v) });
    at("/settings");
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/settings"] = settingsView;
    try {
      render(<App remote />);
      const group = await screen.findByRole("radiogroup", { name: "Theme" });
      const field = screen.getByLabelText("Most workers at once");
      expect(group.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await act(async () => fireEvent.click(within(group).getByRole("radio", { name: "Dark" })));
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(calls.some((c) => c.path === "/api/sign/challenge")).toBe(false);
      expect(calls.some((c) => c.body !== undefined)).toBe(false);
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });
});

describe("Header", () => {
  it("shows the logo as the link to Inbox", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    render(<App />);
    expect(within(screen.getByRole("link", { name: "Klyro" })).getByRole("img").getAttribute("alt")).toBe("Klyro");
    expect(screen.getByRole("link", { name: "Klyro" }).getAttribute("href")).toBe("/inbox");
  });
});

describe("addresses", () => {
  const PAGES = [
    ["Inbox", "/inbox", "Decisions"],
    ["Board", "/board", "Now"],
    ["Sessions", "/sessions", "Sessions"],
    ["Shipped", "/shipped", "Shipped"],
    ["Memory", "/memory", "Memory"],
    ["System", "/system?tab=health", "System"],
    ["Settings", "/settings", "Settings"],
    ["More", "/more", "More"],
  ] as const;
  const nav = () => within(screen.getByRole("navigation", { name: "Views" }));
  const current = () => nav().getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);
  const heading = () => document.querySelector("main h1")?.textContent;
  const tabHeading = () => document.querySelector("main [role=tabpanel] h2")?.textContent;
  const pop = (path: string) =>
    act(async () => {
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    });

  beforeEach(() => {
    routes["GET /api/now"] = { at: new Date().toISOString(), needsYou: [], tracks: [], sessions: [], health: [] } satisfies NowView;
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    routes["GET /api/sessions"] = { sessions: [] };
    routes["GET /api/shipped"] = { days: [], timeZone: "UTC", total: 0 };
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/memory"] = { repos: [], facts: [] };
    routes["GET /api/health"] = { at: new Date().toISOString(), passkey: false, checks: [], fixes: [] } satisfies HealthView;
    routes["GET /api/updates"] = { behind: 0, available: [], installed: [], unlisted: 0, log: [], upstream: "origin/main", commit: "a", built: "a", auto: { enabled: false, intervalMinutes: 30, skips: 0 } } satisfies UpdatesView;
    routes["GET /api/improve"] = { enabled: true, friction: [], pending: 0, runs: [], triage: { paused: false, idleRuns: 0, stopAfter: 3 }, findings: [] };
  });

  it("opens each page from its link, the only one marked", async () => {
    at("/shipped");
    render(<App />);
    await screen.findByRole("navigation", { name: "Views" });
    expect(nav().getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual(PAGES.map((p) => p.slice(0, 2)));
    for (const [label, path, head] of PAGES.filter(([l]) => l !== "Sessions")) {
      await act(async () => fireEvent.click(nav().getByRole("link", { name: label })));
      expect(location.pathname + location.search).toBe(path);
      expect(current()).toEqual([label]);
      expect(document.title).toBe(`${label === "System" ? "Health" : label} · Klyro`);
      await waitFor(() => expect(heading()).toBe(head));
    }
    // Sessions loads as a page, so it is opened by its address.
    cleanup();
    at("/sessions");
    render(<App />);
    await waitFor(() => expect(heading()).toBe("Sessions"));
    expect(current()).toEqual(["Sessions"]);
  });

  it("goes back from Updates to Health, two tabs of one path", async () => {
    at("/system?tab=health");
    render(<App />);
    await waitFor(() => expect(tabHeading()).toBe("Health"));
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: "Updates" })));
    await waitFor(() => expect(tabHeading()).toBe("Klyro is up to date"));
    await pop("/system?tab=health");
    await waitFor(() => expect(tabHeading()).toBe("Health"));
    expect(current()).toEqual(["System"]);
  });

  it("shows Health for /system with no tab or an unknown one, and Decisions for an unknown address", async () => {
    for (const [path, head, label] of [["/system", "System", "System"], ["/system?tab=x", "System", "System"], ["/nowhere", "Decisions", "Inbox"]] as const) {
      at(path);
      render(<App />);
      await waitFor(() => expect(heading(), path).toBe(head));
      expect(current()).toEqual([label]);
      cleanup();
    }
  });

  it("opens an old address the browser's history still holds", async () => {
    at("/shipped");
    render(<App />);
    await pop("/health");
    await waitFor(() => expect(tabHeading()).toBe("Health"));
    await pop("/now");
    await waitFor(() => expect(heading()).toBe("Now"));
  });

  it("keeps the page mounted when only its query changes", async () => {
    at("/settings");
    render(<App />);
    await waitFor(() => expect(heading()).toBe("Settings"));
    const access = await screen.findByRole("link", { name: "Access" });
    const page = document.querySelector("main > *");
    await act(async () => fireEvent.click(access));
    expect(location.search).toBe("?section=access");
    await pop("/settings?section=tracks");
    expect(document.querySelector("main > *")).toBe(page);
  });

  it("links Now to Health, Health to Updates, and an /updates fix to its new address", async () => {
    at("/board");
    routes["GET /api/health"] = {
      at: new Date().toISOString(),
      passkey: false,
      fixes: [],
      checks: [{ name: "updates", status: "warn", detail: "12 behind", fixes: [{ kind: "page", page: "/updates", label: "Update on the Updates page", command: "klyro update" }] }],
    } satisfies HealthView;
    render(<App />);
    expect((await screen.findByRole("link", { name: /^Every check, and the buttons/ })).getAttribute("href")).toBe("/system?tab=health");
    cleanup();
    at("/system?tab=health");
    render(<App />);
    expect((await screen.findByRole("link", { name: "Update on the Updates page" })).getAttribute("href")).toBe("/system?tab=updates");
    const main = document.querySelector("main") as HTMLElement;
    expect(within(main).getByRole("link", { name: "Updates" }).getAttribute("href")).toBe("/system?tab=updates");
  });
});

describe("Decisions", () => {
  it("shows the recommendation first and sends a plain answer with its note and digest", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [decision("cache")], passkey: true };
    routes["POST /api/decisions/cache/answer"] = { told: true };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question cache?" });
    const buttons = within(card).getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Choose: Cache on disk", "Choose: No cache", "Withdraw"]);

    fireEvent.change(within(card).getByRole("textbox", { name: "Note for the session" }), { target: { value: "offline matters" } });
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Choose: Cache on disk" })));
    expect(calls.find((c) => c.path === "/api/decisions/cache/answer")?.body).toEqual({ chosen: "disk", note: "offline matters", digest: "digest-cache" });
    expect(await screen.findByText("Answered cache.")).toBeTruthy();
  });

  it("shows an answered decision as answered, apart from the open ones, and lets its answer change", async () => {
    at("/inbox");
    const answered = (id: string, extra: Partial<DecisionViewJson>): DecisionViewJson => {
      const view = decision(id, { askFirst: "merge", needsSignature: true });
      return { ...view, decision: { ...view.decision, status: "answered", answer: { chosen: "disk", note: "", at: "2026-12-10T10:05:00Z", by: "page" } }, ...extra };
    };
    const signed = answered("deploy", { signature: { state: "signed" }, settled: true });
    routes["GET /api/decisions"] = { decisions: [signed, answered("unsigned", {})], passkey: true };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question deploy?" });
    expect(screen.getByRole("heading", { name: "Answered, not acted on yet" })).toBeTruthy();
    expect(within(card).getByText("Cache on disk")).toBeTruthy();
    expect(within(card).getByText("signed")).toBeTruthy();
    expect(within(card).getByText("klyro-manager-o-r-1 acts on it when it next looks.")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /^Sign:/ })).toBeNull();
    // Without its signature nobody may act on the answer, so the question stays open.
    expect(within(screen.getByRole("article", { name: "Question unsigned?" })).getByRole("button", { name: "Sign: Cache on disk" })).toBeTruthy();
    expect(screen.queryByText("Nothing waits for you.")).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Show details or change answer" }));
    expect(within(screen.getByRole("article", { name: "Question deploy?" })).getByRole("button", { name: "Sign: No cache" })).toBeTruthy();
  });

  it("asks for a passkey on an ask-first question, and says so when the browser has none", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [decision("deploy", { askFirst: "production", needsSignature: true })], passkey: false };
    routes["POST /api/decisions/deploy/challenge"] = { challenge: "abc" };
    render(<App />);
    expect(await screen.findByRole("button", { name: "Register a passkey" })).toBeTruthy();
    expect(screen.getByText("asks first: production (passkey)")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign: Cache on disk" })));
    expect(await screen.findByText(/Not answered: this browser cannot use passkeys/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/answer"))).toBe(false);
  });

  describe("one signed answer to several trust decisions", () => {
    let get: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
      get = vi.fn(async () => ({ toJSON: () => ({ id: "cred" }) }));
      Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
      at("/inbox");
    });

    afterEach(() => {
      Reflect.deleteProperty(navigator, "credentials");
    });

    const trust = (id: string, extra: { status?: "open" | "answered" | "withdrawn"; digest?: string; answered?: boolean } = {}): DecisionViewJson => {
      const view = decision(id, { askFirst: "trust-folder", needsSignature: true });
      return {
        ...view,
        decision: {
          ...view.decision,
          status: extra.status ?? "open",
          digest: extra.digest ?? view.decision.digest,
          posted: {
            ...view.decision.posted,
            options: [
              { id: "trust", label: "Trust it", effect: "The worker goes on.", example: "Starts at once." },
              { id: "dont-trust", label: "Do not trust it", effect: "The worker stops.", example: "Waits for you." },
            ],
            recommended: "trust",
          },
          ...(extra.answered === true ? { answer: { chosen: "trust", note: "", at: "2026-12-10T10:05:00Z", by: "page" } } : {}),
        },
        settled: extra.answered === true,
      };
    };
    const challenged = () => calls.some((c) => c.path === "/api/decision-batch/challenge");
    const box = (id: string) => within(screen.getByRole("article", { name: `Question ${id}?` })).queryByRole("checkbox", { name: "Select for one signed answer" }) as HTMLInputElement | null;
    const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
    const checkBoth = async () => {
      await screen.findByRole("article", { name: "Question trust-a?" });
      fireEvent.click(box("trust-b")!);
      fireEvent.click(box("trust-a")!);
      expect(screen.getByText("2 selected")).toBeTruthy();
    };

    it("offers a checkbox only on open trust decisions, and a bar with nothing selected yet", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b"), decision("cache")], passkey: true };
      render(<App />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      expect(screen.getAllByRole("checkbox", { name: "Select for one signed answer" }).length).toBe(2);
      expect(box("trust-a")).toBeTruthy();
      expect(box("trust-b")).toBeTruthy();
      expect(box("cache")).toBeNull();
      const bar = screen.getByRole("group", { name: "Answer selected trust decisions" });
      expect(within(bar).getByText("0 selected").getAttribute("aria-live")).toBe("polite");
      expect(button("Trust selected").disabled).toBe(true);
      expect(button("Don't trust selected").disabled).toBe(true);
      for (const id of ["trust-a", "trust-b"]) {
        const describedBy = box(id)!.getAttribute("aria-describedby");
        expect(document.getElementById(describedBy!)?.textContent).toBe(`Question ${id}?`);
      }
    });

    it("shows no bar without a trust decision", async () => {
      routes["GET /api/decisions"] = { decisions: [decision("cache")], passkey: true };
      render(<App />);
      await screen.findByRole("article", { name: "Question cache?" });
      expect(screen.queryByRole("button", { name: "Trust selected" })).toBeNull();
      expect(screen.queryByText("0 selected")).toBeNull();
    });

    it("offers no batch over Tailscale without a passkey for the page", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a")], passkey: false, remote: true };
      render(<App remote />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      expect(box("trust-a")).toBeNull();
      expect(screen.queryByRole("button", { name: "Trust selected" })).toBeNull();
    });

    it("answers the selected decisions with one passkey prompt, sending only ids, digests and the option", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      routes["POST /api/decision-batch/answer"] = { decisions: [trust("trust-a"), trust("trust-b")], told: true };
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Answered 2 decisions.")).toBeTruthy();
      const entries = [
        { id: "trust-a", digest: "digest-trust-a" },
        { id: "trust-b", digest: "digest-trust-b" },
      ];
      expect(get).toHaveBeenCalledTimes(1);
      const challenges = calls.filter((c) => c.path === "/api/decision-batch/challenge");
      expect(challenges.map((c) => c.body)).toEqual([{ entries, chosen: "trust" }]);
      const answers = calls.filter((c) => c.path === "/api/decision-batch/answer");
      expect(answers.map((c) => c.body)).toEqual([{ entries, chosen: "trust", assertion: { id: "cred" } }]);
      expect(calls.some((c) => /^\/api\/decisions\/[^/]+\/(challenge|answer)$/.test(c.path))).toBe(false);
      const answerAt = calls.findIndex((c) => c.path === "/api/decision-batch/answer");
      await waitFor(() => expect(calls.slice(answerAt + 1).some((c) => c.path === "/api/decisions")).toBe(true));
      expect(box("trust-a")!.checked).toBe(false);
      expect(box("trust-b")!.checked).toBe(false);
    });

    it("says 1 decision while it waits for the passkey and once it is answered", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      routes["POST /api/decision-batch/answer"] = { decisions: [trust("trust-a")], told: true };
      let sign: (value: unknown) => void = () => undefined;
      get.mockImplementation(() => new Promise((resolve) => (sign = resolve)));
      render(<App />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      fireEvent.click(box("trust-a")!);
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Waiting for your passkey to answer 1 decision…")).toBeTruthy();
      await act(async () => sign({ toJSON: () => ({ id: "cred" }) }));
      expect(await screen.findByText("Answered 1 decision.")).toBeTruthy();
    });

    it("says when the track's manager could not be told", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      routes["POST /api/decision-batch/answer"] = { decisions: [trust("trust-a"), trust("trust-b")], told: false };
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Answered 2 decisions; the track's manager could not be told and finds the answers when it next looks.")).toBeTruthy();
    });

    it("sends dont-trust in both requests for Don't trust selected", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      routes["POST /api/decision-batch/answer"] = { decisions: [trust("trust-a")], told: true };
      render(<App />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      fireEvent.click(box("trust-a")!);
      await act(async () => fireEvent.click(button("Don't trust selected")));
      expect(await screen.findByText("Answered 1 decision.")).toBeTruthy();
      const bodies = calls.filter((c) => c.path.startsWith("/api/decision-batch/")).map((c) => (c.body as { chosen: string }).chosen);
      expect(bodies).toEqual(["dont-trust", "dont-trust"]);
    });

    it("disables every answer while the passkey prompt is open, and a second click sends nothing", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      let sign: (value: unknown) => void = () => undefined;
      get.mockImplementation(() => new Promise((resolve) => (sign = resolve)));
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Waiting for your passkey to answer 2 decisions…")).toBeTruthy();
      expect(button("Trust selected").disabled).toBe(true);
      expect(button("Don't trust selected").disabled).toBe(true);
      expect(box("trust-a")!.disabled).toBe(true);
      expect(box("trust-b")!.disabled).toBe(true);
      for (const id of ["trust-a", "trust-b"]) {
        const signs = within(screen.getByRole("article", { name: `Question ${id}?` })).getAllByRole("button", { name: /^Sign: / }) as HTMLButtonElement[];
        expect(signs.length).toBe(2);
        expect(signs.every((b) => b.disabled)).toBe(true);
      }
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(calls.filter((c) => c.path === "/api/decision-batch/challenge").length).toBe(1);
      await act(async () => sign({ toJSON: () => ({ id: "cred" }) }));
    });

    it("sends one batch for two clicks before the page re-renders", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      routes["POST /api/decision-batch/answer"] = { decisions: [trust("trust-a"), trust("trust-b")], told: true };
      render(<App />);
      await checkBoth();
      const trustSelected = button("Trust selected");
      await act(async () => {
        fireEvent.click(trustSelected);
        fireEvent.click(trustSelected);
      });
      expect(await screen.findByText("Answered 2 decisions.")).toBeTruthy();
      expect(calls.filter((c) => c.path === "/api/decision-batch/challenge").length).toBe(1);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("keeps the selection when the answer is refused, and never shows the assertion", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      const status = await screen.findByText("Not answered: no route POST /api/decision-batch/answer");
      expect(status.textContent).not.toContain("cred");
      expect(box("trust-a")!.checked).toBe(true);
      expect(box("trust-b")!.checked).toBe(true);
    });

    it("keeps the selection when the reload after a refused answer fails too", async () => {
      routes["GET /api/decisions"] = { decisions: [trust("trust-a"), trust("trust-b")], passkey: true };
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      const stub = globalThis.fetch;
      vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
        if (path === "/api/decisions" && challenged()) {
          calls.push({ path, headers: init.headers as Record<string, string> });
          return new Response(JSON.stringify({ error: "down" }), { status: 500 });
        }
        return stub(path, init);
      });
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Not answered: no route POST /api/decision-batch/answer")).toBeTruthy();
      expect(box("trust-a")!.checked).toBe(true);
      expect(box("trust-b")!.checked).toBe(true);
    });

    it("drops a decision withdrawn meanwhile from the selection without counting it", async () => {
      routes["GET /api/decisions"] = () => ({ decisions: [trust("trust-a", challenged() ? { status: "withdrawn" } : {}), trust("trust-b")], passkey: true });
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Not answered: no route POST /api/decision-batch/answer")).toBeTruthy();
      expect(box("trust-a")).toBeNull();
      expect(box("trust-b")!.checked).toBe(true);
    });

    it("says how many were answered when an error came partway", async () => {
      routes["GET /api/decisions"] = () => ({ decisions: [trust("trust-a", challenged() ? { status: "answered", answered: true } : {}), trust("trust-b")], passkey: true });
      routes["POST /api/decision-batch/challenge"] = { challenge: "abc" };
      render(<App />);
      await checkBoth();
      await act(async () => fireEvent.click(button("Trust selected")));
      expect(await screen.findByText("Answered 1 of 2 decisions before an error: no route POST /api/decision-batch/answer. The rest stay selected.")).toBeTruthy();
      expect(box("trust-b")!.checked).toBe(true);
      expect(within(screen.getByRole("article", { name: "Question trust-a?" })).queryByRole("checkbox")).toBeNull();
    });

    it("drops a selected decision the list no longer shows", async () => {
      const answeredCache = () => calls.some((c) => c.path === "/api/decisions/cache/answer");
      routes["GET /api/decisions"] = () => ({ decisions: answeredCache() ? [trust("trust-b"), decision("cache")] : [trust("trust-a"), trust("trust-b"), decision("cache")], passkey: true });
      routes["POST /api/decisions/cache/answer"] = { told: true };
      render(<App />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      fireEvent.click(box("trust-a")!);
      expect(screen.getByText("1 selected")).toBeTruthy();
      await act(async () => fireEvent.click(within(screen.getByRole("article", { name: "Question cache?" })).getByRole("button", { name: "Choose: Cache on disk" })));
      await waitFor(() => expect(screen.queryByRole("article", { name: "Question trust-a?" })).toBeNull());
      expect(screen.getByText("0 selected")).toBeTruthy();
    });

    it("unchecks a decision whose question changed after it was checked", async () => {
      const answeredCache = () => calls.some((c) => c.path === "/api/decisions/cache/answer");
      routes["GET /api/decisions"] = () => ({ decisions: [trust("trust-a", answeredCache() ? { digest: "digest-trust-a-2" } : {}), decision("cache")], passkey: true });
      routes["POST /api/decisions/cache/answer"] = { told: true };
      render(<App />);
      await screen.findByRole("article", { name: "Question trust-a?" });
      fireEvent.click(box("trust-a")!);
      expect(screen.getByText("1 selected")).toBeTruthy();
      await act(async () => fireEvent.click(within(screen.getByRole("article", { name: "Question cache?" })).getByRole("button", { name: "Choose: Cache on disk" })));
      await waitFor(() => expect(screen.getByText("0 selected")).toBeTruthy());
      expect(box("trust-a")!.checked).toBe(false);
    });
  });

  it("shows each badge in its tone, and an answered card undimmed", async () => {
    at("/inbox");
    const view = decision("deploy", { askFirst: "merge", needsSignature: true });
    const signed: DecisionViewJson = {
      ...view,
      decision: { ...view.decision, status: "answered", answer: { chosen: "disk", note: "", at: "2026-12-10T10:05:00Z", by: "page" } },
      signature: { state: "signed" },
      settled: true,
    };
    routes["GET /api/decisions"] = { decisions: [signed, decision("prod", { askFirst: "production", needsSignature: true })], passkey: true };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(card).getByText("signed").classList.contains("k-badge-good")).toBe(true);
    expect(card.classList.contains("decision-card-done")).toBe(true);
    const open = screen.getByRole("article", { name: "Question prod?" });
    expect(within(open).getByText("asks first: production (passkey)").classList.contains("k-badge-warn")).toBe(true);
  });

  it("shows a session's markup in a decision as text", async () => {
    at("/inbox");
    const xss = '<img src=x onerror="alert(1)">';
    const view = decision("x");
    const posted = {
      ...view.decision.posted,
      question: xss,
      why: xss,
      evidence: [{ fact: xss, source: "src/cli.ts:40" }],
      options: view.decision.posted.options.map((o) => (o.id === "none" ? { ...o, label: xss } : o)),
    };
    routes["GET /api/decisions"] = { decisions: [{ ...view, decision: { ...view.decision, posted } }], passkey: true };
    render(<App />);
    await screen.findByRole("article", { name: xss });
    const shown = screen.getAllByText(xss);
    expect(shown.map((e) => e.tagName)).toEqual(["H2", "P", "LI", "P"]);
    expect(shown[3]!.classList.contains("decision-option-label")).toBe(true);
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("asks for past decisions too once \"Show past decisions\" is checked", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    routes["GET /api/decisions?all=1"] = { decisions: [], passkey: true };
    render(<App />);
    await screen.findByText("Nothing waits for you.");
    expect(calls.some((c) => c.path === "/api/decisions?all=1")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Show past decisions" }));
    await waitFor(() => expect(calls.some((c) => c.path === "/api/decisions?all=1")).toBe(true));
  });

  it("shows a failed load as an alert that loads again on \"Try again\"", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = fail(500, "down");
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load decisions");
    const loads = () => calls.filter((c) => c.path === "/api/decisions").length;
    const before = loads();
    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Try again" })));
    await waitFor(() => expect(loads()).toBe(before + 1));
  });
});

describe("Shipped", () => {
  it("says which tracks could not be read, and lists each day as a region", async () => {
    at("/shipped");
    routes["GET /api/shipped"] = {
      days: [{ date: "2026-12-14", items: [{ track: "o/r#1", ticket: "o/r#2", title: "Cache reads", pr: "https://github.com/o/r/pull/3", at: "2026-12-14T10:00:00Z", detail: "merged" }] }],
      timeZone: "UTC",
      total: 1,
      unread: ["o/r#1"],
    };
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not read the events of o/r#1.");
    const day = screen.getByRole("region", { name: "2026-12-14" });
    expect(day.querySelector("ul.shipped-list")).not.toBeNull();
  });

  it("says who closed a ticket as already fixed and why, beside its title", async () => {
    at("/shipped");
    const detail = "closed as already fixed by m1: see src/a.ts";
    routes["GET /api/shipped"] = { days: [{ date: "2026-12-14", items: [{ track: "o/r#1", ticket: "o/r#3", title: "Flaky title", closed: true, at: "2026-12-14T10:00:00Z", detail }] }], timeZone: "UTC", total: 0 };
    render(<App />);
    const day = await screen.findByRole("region", { name: "2026-12-14" });
    expect(day.textContent).toContain(`o/r#3 Flaky title · ${detail}`);
  });

  it("shows a title's markup as text", async () => {
    at("/shipped");
    const xss = '<img src=x onerror="alert(1)">';
    routes["GET /api/shipped"] = { days: [{ date: "2026-12-14", items: [{ track: "o/r#1", title: xss, at: "2026-12-14T10:00:00Z", detail: "accepted" }] }], timeZone: "UTC", total: 1 };
    render(<App />);
    await screen.findByRole("region", { name: "2026-12-14" });
    const shown = screen.getAllByText(xss);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.tagName).toBe("SPAN");
    expect(shown[0]!.parentElement?.tagName).toBe("LI");
    expect(shown[0]!.previousElementSibling?.classList.contains("shipped-time")).toBe(true);
    expect(document.querySelector("img[src='x']")).toBeNull();
  });
});

/** A `claude-code` role's choices, as the server sends them with the default config. */
const settingsView: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: { runtime: null, model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES },
    worker: { runtime: null, model: null, effort: "high", autoCompactPercent: null, remoteControl: "off", choices: CHOICES, small: { model: null, effort: null } },
    triage: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
    runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], helperIds: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [{ ref: "o/r#1", switches: { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true }, looser: [] }],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};

describe("Settings", () => {
  it("shows the command a change runs before it is saved, then the command it ran", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/London", settings: { ...settingsView, settings: { ...settingsView.settings, timeZone: "Europe/London" } } });
    render(<App />);
    const zone = await screen.findByLabelText("Time zone");
    fireEvent.change(zone, { target: { value: "Europe/London" } });
    expect(screen.getByText("klyro config set timeZone Europe/London")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/settings" && c.body !== undefined)?.body).toEqual({ kind: "config", key: "timeZone", value: "Europe/London" });
    expect(calls.some((c) => c.path === "/api/sign/challenge")).toBe(false);
    expect(await screen.findByText("Ran: klyro config set timeZone Europe/London")).toBeTruthy();
  });

  it("shows one section at a time, named in the address, and keeps a draft across them", async () => {
    at("/settings?section=nonsense");
    routes["GET /api/settings"] = settingsView;
    render(<App />);
    const nav = within(await screen.findByRole("navigation", { name: "Settings sections" }));
    expect(screen.getByRole("heading", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Tracks" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/London" } });

    fireEvent.click(nav.getByRole("link", { name: "Tracks" }));
    expect(location.search).toBe("?section=tracks");
    expect(nav.getByRole("link", { name: "Tracks" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { name: "Tracks" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "General" })).toBeNull();

    fireEvent.click(nav.getByRole("link", { name: "General" }));
    expect((screen.getByLabelText("Time zone") as HTMLInputElement).value).toBe("Europe/London");
  });

  it("keeps an unsaved draft when another field is saved or the page polls", async () => {
    at("/settings?section=general");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/London", settings: structuredClone(settingsView) });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Worker model"), { target: { value: "claude-opus-5-5" } });
    fireEvent.change(screen.getByLabelText("Away hours"), { target: { checked: true } });
    fireEvent.click(screen.getByLabelText("Away hours"));
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/London" } });
    const saves = screen.getAllByRole("button", { name: "Save" });
    await act(async () => fireEvent.click(saves.at(-1) as HTMLElement));
    expect(await screen.findByText(/^Ran:/)).toBeTruthy();
    expect((screen.getByLabelText("Worker model") as HTMLInputElement).value).toBe("claude-opus-5-5");
    expect(screen.getByText("klyro config set sessions.worker.model claude-opus-5-5")).toBeTruthy();
  });

  it("shows the new saved value in a field once the server changes it", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    const saved: SettingsView = { ...settingsView, settings: { ...settingsView.settings, worker: { ...settingsView.settings.worker, model: "claude-sonnet-5-5", effort: "low" } } };
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.worker.model claude-sonnet-5-5", settings: saved });
    render(<App />);
    const model = (await screen.findByLabelText("Worker model")) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "claude-sonnet-5-5" } });
    const save = screen.getAllByRole("button", { name: "Save" }).find((b) => !(b as HTMLButtonElement).disabled);
    await act(async () => fireEvent.click(save as HTMLElement));
    expect(await screen.findByText(/^Ran:/)).toBeTruthy();
    expect(model.value).toBe("claude-sonnet-5-5");
    expect((screen.getByLabelText("Worker effort") as HTMLSelectElement).value).toBe("low");
  });

  it("sets the worker's model and effort for small tickets in the worker's card only", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.worker.small.model haiku", settings: settingsView });
    render(<App />);
    const model = (await screen.findByLabelText("Small-ticket worker model")) as HTMLInputElement;
    expect(model.placeholder).toBe("The worker's");
    const headings = screen.getAllByRole("heading", { name: "Small tickets" });
    expect(headings).toHaveLength(1);
    const card = headings[0]?.closest("details") as HTMLElement;
    expect(within(card).queryByLabelText("Worker model")).toBeTruthy();
    expect(within(card).queryByLabelText("Manager model")).toBeNull();
    expect(within(card).queryByLabelText("Triage model")).toBeNull();
    const posted = () => calls.filter((c) => c.path === "/api/settings" && c.body !== undefined).map((c) => c.body);

    fireEvent.change(model, { target: { value: "haiku" } });
    await act(async () => fireEvent.click(within(model.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" })));
    expect(posted().at(-1)).toEqual({ kind: "config", key: "sessions.worker.small.model", value: "haiku" });

    const effort = screen.getByLabelText("Small-ticket worker effort") as HTMLSelectElement;
    expect(effort.options[0]?.textContent).toBe("The worker's");
    fireEvent.change(effort, { target: { value: "low" } });
    await act(async () => fireEvent.click(within(effort.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" })));
    expect(posted().at(-1)).toEqual({ kind: "config", key: "sessions.worker.small.effort", value: "low" });
  });

  it("clears the small tickets' model and effort back to the worker's", async () => {
    at("/settings?section=roles");
    const set: SettingsView = { ...settingsView, settings: { ...settingsView.settings, worker: { ...settingsView.settings.worker, small: { model: "haiku", effort: "low" } } } };
    routes["GET /api/settings"] = set;
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.worker.small.model null", settings: set });
    render(<App />);
    const model = (await screen.findByLabelText("Small-ticket worker model")) as HTMLInputElement;
    expect(model.value).toBe("haiku");
    const posted = () => calls.filter((c) => c.path === "/api/settings" && c.body !== undefined).map((c) => c.body);
    fireEvent.change(model, { target: { value: "" } });
    await act(async () => fireEvent.click(within(model.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" })));
    expect(posted().at(-1)).toEqual({ kind: "config", key: "sessions.worker.small.model", value: "null" });
    const effort = screen.getByLabelText("Small-ticket worker effort") as HTMLSelectElement;
    fireEvent.change(effort, { target: { value: "" } });
    await act(async () => fireEvent.click(within(effort.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" })));
    expect(posted().at(-1)).toEqual({ kind: "config", key: "sessions.worker.small.effort", value: "null" });
  });

  it("shows each session role's auto-compact percentage and Remote Control, and the command a change runs", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.manager.autoCompactPercent null", settings: settingsView });
    render(<App />);
    const compact = (await screen.findByLabelText("Manager auto-compact point")) as HTMLInputElement;
    expect(compact.value).toBe("50");
    const remote = screen.getByLabelText("Worker Remote Control") as HTMLSelectElement;
    expect(remote.selectedOptions[0]?.textContent).toBe("Off");
    const triage = screen.getByLabelText("Triage auto-compact point") as HTMLInputElement;
    expect(triage.value).toBe("");
    expect(triage.placeholder).toBe("claude-code's default");
    fireEvent.change(remote, { target: { value: "owner" } });
    expect(screen.getByText("klyro config set sessions.worker.remoteControl owner")).toBeTruthy();
    fireEvent.change(compact, { target: { value: "60" } });
    expect(screen.getByText("klyro config set sessions.manager.autoCompactPercent 60")).toBeTruthy();
    // Empty is Claude Code's own threshold, not Klyro's default.
    fireEvent.change(compact, { target: { value: "" } });
    const row = compact.closest("[data-setting]") as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/settings" && c.body !== undefined)?.body).toEqual({ kind: "config", key: "sessions.manager.autoCompactPercent", value: "null" });
  });

  it("offers each role the effort levels and helper-agent models its runtime lists, after the fallback option", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    render(<App />);
    const texts = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.textContent);
    await screen.findByLabelText("Manager effort");
    for (const [label, fallback] of [
      ["Manager", "claude-code's default"],
      ["Worker", "claude-code's default"],
      ["Triage", "The manager's"],
      ["Small-ticket worker", "The worker's"],
    ] as const) {
      expect(texts(screen.getByLabelText(`${label} effort`))).toEqual([fallback, "low", "medium", "high", "xhigh", "max"]);
      expect((screen.getByLabelText(`${label} model`) as HTMLInputElement).placeholder).toBe(fallback);
    }
    expect(texts(await screen.findByLabelText("klyro-lookup Model"))).toEqual(["As shipped (haiku)", "haiku", "sonnet", "opus", "fable"]);
  });

  it("follows the worker's runtime choices: a model select, its own effort levels, no auto-compact or Remote Control", async () => {
    at("/settings?section=roles");
    const choices = { runtime: "fake", models: ["m1"], acceptsOtherModels: false, effortLevels: ["fast"], autoCompact: false, remoteControl: false };
    const worker = { ...settingsView.settings.worker, effort: null, choices };
    routes["GET /api/settings"] = { ...settingsView, settings: { ...settingsView.settings, worker } };
    render(<App />);
    const texts = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.textContent);
    const model = await screen.findByLabelText("Worker model");
    expect(model.tagName).toBe("SELECT");
    expect(texts(model)).toEqual(["fake's default", "m1"]);
    expect(texts(screen.getByLabelText("Worker effort"))).toEqual(["fake's default", "fast"]);
    expect(texts(screen.getByLabelText("Small-ticket worker model"))).toEqual(["The worker's", "m1"]);
    expect(texts(screen.getByLabelText("Small-ticket worker effort"))).toEqual(["The worker's", "fast"]);
    expect(screen.queryByLabelText("Worker auto-compact point")).toBeNull();
    expect(screen.queryByLabelText("Worker Remote Control")).toBeNull();
    // The manager's runtime still has both.
    expect(screen.getByLabelText("Manager auto-compact point")).toBeTruthy();
    expect(screen.getByLabelText("Manager Remote Control")).toBeTruthy();
  });

  it("shows no effort row for a runtime without effort levels", async () => {
    at("/settings?section=roles");
    const worker = { ...settingsView.settings.worker, effort: null, choices: { ...settingsView.settings.worker.choices, effortLevels: [] } };
    routes["GET /api/settings"] = { ...settingsView, settings: { ...settingsView.settings, worker } };
    render(<App />);
    await screen.findByLabelText("Worker model");
    expect(screen.queryByLabelText("Worker effort")).toBeNull();
    expect(screen.queryByLabelText("Small-ticket worker effort")).toBeNull();
    expect(screen.getByLabelText("Manager effort")).toBeTruthy();
  });

  it("asks before letting a track merge without asking, and runs it once the owner agrees", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro track set o/r#1 autoMerge true", settings: settingsView });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    // Found before act(): act holds back renders until it ends, so a find inside it never sees the page.
    const box = await screen.findByLabelText("o/r#1 Auto merge");
    await act(async () => fireEvent.click(box));
    expect(confirm).toHaveBeenCalledOnce();
    // The question is the catalogue's, word for word.
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.autoMerge"]?.confirm?.text}`);
    expect(confirm).toHaveBeenCalledWith("o/r#1: The clerk will merge this track's approved PRs without asking you. Turn it on?");
    expect(calls.find((c) => c.body !== undefined)?.body).toEqual({ kind: "switch", track: "o/r#1", name: "autoMerge", value: "true" });
  });

  it("asks before turning off the passkey for a track, and changes nothing when the owner declines", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const box = await screen.findByLabelText("o/r#1 Passkey for ask-first answers");
    fireEvent.click(box);
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.requireSignature"]?.confirm?.text}`);
    expect(confirm).toHaveBeenCalledWith("o/r#1: Answers to ask-first decisions on this track, merges included, will no longer need your passkey. Turn it off?");
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });

  it("sends no change when the owner cancels turning auto merge on", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const box = await screen.findByLabelText("o/r#1 Auto merge");
    fireEvent.click(box);
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.autoMerge"]?.confirm?.text}`);
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });
});

const rolesView: RolesView = {
  roles: [
    { name: "manager", kind: "session", model: null, effort: null, choices: CHOICES, shipped: "# Klyro rules\n\nManager skill.", additions: "" },
    { name: "worker", kind: "session", model: null, effort: "high", choices: CHOICES, shipped: "# Klyro rules\n\nWorker skill.", additions: "Prefer small commits." },
    { name: "triage", kind: "session", model: null, effort: null, choices: CHOICES, shipped: "# Klyro rules\n\nTriage skill.", additions: "" },
    { name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read, Grep, Glob, Bash", choices: { ...CHOICES, acceptsOtherModels: false, effortLevels: [], autoCompact: false, remoteControl: false }, shipped: "You run one lookup.", additions: "" },
  ],
  maxAdditions: 4000,
  passkey: false,
};

describe("Settings roles", () => {
  it("shows each role's effective prompt and saves the owner's additions after asking once more", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    routes["POST /api/roles/prompt"] = (body: unknown) => ({ command: "klyro role prompt worker --file <file>", added: 9, removed: 0, roles: { ...rolesView, roles: rolesView.roles.map((r) => (r.name === "worker" ? { ...r, additions: (body as { text: string }).text } : r)) } });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const additions = (await screen.findByLabelText("worker additions")) as HTMLTextAreaElement;
    expect(additions.value).toBe("Prefer small commits.");
    expect(screen.getByText(/Worker skill\.\s+## Owner's additions for worker/)).toBeTruthy();
    expect(screen.getByText("Read, Grep, Glob, Bash")).toBeTruthy();
    expect(screen.getByLabelText("Triage model")).toBeTruthy();
    fireEvent.change(additions, { target: { value: "Prefer small commits. Rebase often." } });
    expect(screen.getByText("klyro role prompt worker --file <file>")).toBeTruthy();
    const card = additions.closest(".k-card") as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Save additions" })));
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.find((c) => c.path === "/api/roles/prompt")?.body).toEqual({ role: "worker", text: "Prefer small commits. Rebase often." });
    expect(await screen.findByText("Ran: klyro role prompt worker --file <file> (+9/-0 characters)")).toBeTruthy();
  });

  it("changes a helper agent's model, and needs the passkey for a prompt once one is registered", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = { ...rolesView, passkey: true };
    routes["POST /api/roles"] = () => ({ command: "klyro role set klyro-lookup model sonnet", roles: { ...rolesView, passkey: true } });
    routes["POST /api/roles/prompt/challenge"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const model = await screen.findByLabelText("klyro-lookup Model");
    fireEvent.change(model, { target: { value: "sonnet" } });
    expect(screen.getByText("klyro role set klyro-lookup model sonnet")).toBeTruthy();
    const card = model.closest(".k-card") as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/roles" && c.body !== undefined)?.body).toEqual({ kind: "set", role: "klyro-lookup", key: "model", value: "sonnet" });
    expect(await screen.findByText("Ran: klyro role set klyro-lookup model sonnet")).toBeTruthy();

    // This browser has no passkeys: nothing is sent.
    fireEvent.change(screen.getByLabelText("manager additions"), { target: { value: "Be brief." } });
    const manager = (screen.getByLabelText("manager additions") as HTMLElement).closest(".k-card") as HTMLElement;
    await act(async () => fireEvent.click(within(manager).getByRole("button", { name: "Save additions" })));
    expect(await screen.findByText(/^Not changed: .*passkeys/)).toBeTruthy();
    expect(calls.some((c) => c.path === "/api/roles/prompt")).toBe(false);
  });
});

describe("Settings roles: runtimes", () => {
  const twoRuntimes: SettingsView = { ...settingsView, settings: { ...settingsView.settings, runtimes: { ids: ["claude-code", "second"], sessionIds: ["claude-code", "second"], helperIds: ["claude-code", "second"], default: "claude-code", blindPick: null } } };
  const texts = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.textContent);
  const adminCalls = () => calls.filter((c) => c.path.startsWith("/api/admin/") && c.body !== undefined);
  const saveRow = async (select: HTMLElement) => {
    await act(async () => fireEvent.click(within(select.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" })));
  };
  let get: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
    get = vi.fn(async () => ({ toJSON: () => ({ id: "cred" }) }));
    Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
    at("/settings?section=roles");
    routes["GET /api/settings"] = twoRuntimes;
    routes["GET /api/roles"] = { ...rolesView, passkey: true };
    routes["POST /api/admin/sign"] = { challenge: "abc" };
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "credentials");
  });

  it("lists the configured runtimes after the fallback, and says the effective one in the summary", async () => {
    render(<App />);
    const manager = await screen.findByLabelText("Manager runtime");
    expect(texts(manager)).toEqual(["Default (claude-code)", "claude-code", "second"]);
    expect((manager as HTMLSelectElement).value).toBe("");
    expect(texts(screen.getByLabelText("Triage runtime"))[0]).toBe("The manager's (claude-code)");
    expect(texts(screen.getByLabelText("Blind pick runtime"))[0]).toBe("Default (claude-code)");
    const summary = (manager.closest("details") as HTMLElement).querySelector("summary") as HTMLElement;
    expect(within(summary).getByText(/^claude-code/)).toBeTruthy();
  });

  it("offers a runtime that cannot run sessions to the blind pick only", async () => {
    routes["GET /api/settings"] = { ...twoRuntimes, settings: { ...twoRuntimes.settings, runtimes: { ...twoRuntimes.settings.runtimes, sessionIds: ["claude-code"] } } };
    render(<App />);
    for (const name of ["Manager", "Worker", "Triage"]) expect(texts(await screen.findByLabelText(`${name} runtime`)).slice(1)).toEqual(["claude-code"]);
    expect(texts(screen.getByLabelText("Blind pick runtime")).slice(1)).toEqual(["claude-code", "second"]);
  });

  it("shows no runtime select before the roles have loaded", async () => {
    routes["GET /api/roles"] = () => new Promise(() => {});
    render(<App />);
    await screen.findByLabelText("Manager model");
    expect(screen.queryByLabelText("Manager runtime")).toBeNull();
    expect(screen.queryByLabelText("Blind pick runtime")).toBeNull();
  });

  it("signs the change, then posts it with the assertion, after asking once more", async () => {
    routes["POST /api/admin/config"] = { command: "klyro config set sessions.manager.runtime second", config: {} };
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const manager = await screen.findByLabelText("Manager runtime");
    fireEvent.change(manager, { target: { value: "second" } });
    expect(screen.getByText("klyro config set sessions.manager.runtime second")).toBeTruthy();
    await saveRow(manager);
    expect(await screen.findByText("Ran: klyro config set sessions.manager.runtime second")).toBeTruthy();
    expect(confirm).toHaveBeenCalledWith(SETTINGS_HELP["sessions.manager.runtime"]?.confirm?.text);
    expect(adminCalls().map((c) => [c.path, c.body])).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key: "sessions.manager.runtime", value: "second" } }],
      ["/api/admin/config", { key: "sessions.manager.runtime", value: "second", assertion: { id: "cred" } }],
    ]);
  });

  it("keeps Save off while a change is being sent, so a second click cannot send it again", async () => {
    let answer: (value: unknown) => void = () => {};
    routes["POST /api/admin/config"] = () => new Promise((resolve) => (answer = resolve));
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const manager = await screen.findByLabelText("Manager runtime");
    fireEvent.change(manager, { target: { value: "second" } });
    const save = within(manager.closest("[data-setting]") as HTMLElement).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await act(async () => fireEvent.click(save));
    expect(save.disabled).toBe(true);
    await act(async () => fireEvent.click(save));
    expect(adminCalls().filter((c) => c.path === "/api/admin/config")).toHaveLength(1);
    await act(async () => answer({ command: "klyro config set sessions.manager.runtime second", config: {} }));
    expect(save.disabled).toBe(false);
  });

  it("posts nothing when the owner declines", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const manager = await screen.findByLabelText("Manager runtime");
    fireEvent.change(manager, { target: { value: "second" } });
    await saveRow(manager);
    expect(confirm).toHaveBeenCalledWith(SETTINGS_HELP["sessions.manager.runtime"]?.confirm?.text);
    expect(adminCalls()).toEqual([]);
  });

  it("sends the empty option as null to both the signature and the change", async () => {
    routes["GET /api/settings"] = { ...twoRuntimes, settings: { ...twoRuntimes.settings, worker: { ...twoRuntimes.settings.worker, runtime: "second" } } };
    routes["POST /api/admin/config"] = { command: "klyro config set sessions.worker.runtime null", config: {} };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const worker = (await screen.findByLabelText("Worker runtime")) as HTMLSelectElement;
    expect(worker.value).toBe("second");
    fireEvent.change(worker, { target: { value: "" } });
    await saveRow(worker);
    expect(await screen.findByText("Ran: klyro config set sessions.worker.runtime null")).toBeTruthy();
    const [sign, config] = adminCalls();
    expect((sign?.body as { action: { value: unknown } }).action.value).toBe("null");
    expect((config?.body as { value: unknown }).value).toBe("null");
  });

  it("shows the server's refusal and keeps the draft", async () => {
    routes["POST /api/admin/config"] = fail(400, "second refuses the manager's model");
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const manager = (await screen.findByLabelText("Manager runtime")) as HTMLSelectElement;
    fireEvent.change(manager, { target: { value: "second" } });
    await saveRow(manager);
    expect(await screen.findByText("Not changed: second refuses the manager's model")).toBeTruthy();
    expect(manager.value).toBe("second");
  });

  it("posts nothing before a passkey exists", async () => {
    routes["GET /api/roles"] = { ...rolesView, passkey: false };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const manager = await screen.findByLabelText("Manager runtime");
    fireEvent.change(manager, { target: { value: "second" } });
    await saveRow(manager);
    expect(await screen.findByText(/^Not changed: sessions\.manager\.runtime needs your passkey/)).toBeTruthy();
    expect(adminCalls()).toEqual([]);
  });

  it("changes the blind pick's runtime in its own card", async () => {
    routes["POST /api/admin/config"] = { command: "klyro config set inbox.blindPickRuntime second", config: {} };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const blind = await screen.findByLabelText("Blind pick runtime");
    fireEvent.change(blind, { target: { value: "second" } });
    await saveRow(blind);
    expect(await screen.findByText("Ran: klyro config set inbox.blindPickRuntime second")).toBeTruthy();
    expect(adminCalls().at(-1)?.body).toMatchObject({ key: "inbox.blindPickRuntime", value: "second" });
  });

  describe("of a read-only helper", () => {
    const KEY = "sessions.agentRuntimes.klyro-code-reviewer";
    const reviewer = (over: Partial<RoleView> = {}, choices: Partial<RoleView["choices"]> = {}): RoleView => ({
      name: "klyro-code-reviewer",
      kind: "agent",
      model: null,
      runtime: null,
      shippedModel: "opus",
      tools: "Read, Grep, Glob",
      choices: { ...CHOICES, acceptsOtherModels: false, effortLevels: [], autoCompact: false, remoteControl: false, ...choices },
      shipped: "You review one diff.",
      additions: "",
      ...over,
    });
    const serve = (role: RoleView, passkey = true) => (routes["GET /api/roles"] = { ...rolesView, roles: [...rolesView.roles, role], passkey });
    const cardOf = (control: HTMLElement) => control.closest(".setting-role") as HTMLElement;
    const says = (control: HTMLElement) => cardOf(control).querySelector("summary .muted")?.textContent;
    const runtimeSelect = async () => (await screen.findByLabelText("Code reviewer runtime")) as HTMLSelectElement;
    const model = () => screen.getByLabelText("klyro-code-reviewer Model") as HTMLInputElement | HTMLSelectElement;

    beforeEach(() => {
      vi.stubGlobal("confirm", vi.fn(() => true));
      serve(reviewer());
    });

    it("lists the ids a helper can be bound to after the fallback, on no card of another helper", async () => {
      routes["GET /api/settings"] = { ...twoRuntimes, settings: { ...twoRuntimes.settings, runtimes: { ...twoRuntimes.settings.runtimes, ids: ["claude-code", "second", "desk"] } } };
      render(<App />);
      const select = await runtimeSelect();
      expect(texts(select)).toEqual(["In the session that calls it", "claude-code", "second"]);
      expect(select.value).toBe("");
      expect(says(select)).toBe("opus");
      const lookup = cardOf(screen.getByLabelText("klyro-lookup Model"));
      expect(lookup.querySelector('[data-setting^="sessions.agentRuntimes."]')).toBeNull();
    });

    it("asks the setting's question, signs the change and sends it", async () => {
      routes["POST /api/admin/config"] = { command: `klyro config set ${KEY} second`, config: {} };
      render(<App />);
      const select = await runtimeSelect();
      fireEvent.change(select, { target: { value: "second" } });
      await saveRow(select);
      expect(await screen.findByText(`Ran: klyro config set ${KEY} second`)).toBeTruthy();
      expect(window.confirm).toHaveBeenCalledWith(SETTINGS_HELP[KEY]?.confirm?.text);
      expect(adminCalls().map((c) => [c.path, c.body])).toEqual([
        ["/api/admin/sign", { action: { kind: "config", key: KEY, value: "second" } }],
        ["/api/admin/config", { key: KEY, value: "second", assertion: { id: "cred" } }],
      ]);
    });

    it("sends the fallback as null", async () => {
      serve(reviewer({ runtime: "second" }));
      routes["POST /api/admin/config"] = { command: `klyro config set ${KEY} null`, config: {} };
      render(<App />);
      const select = await runtimeSelect();
      expect([select.value, says(select)]).toEqual(["second", "second, opus"]);
      fireEvent.change(select, { target: { value: "" } });
      await saveRow(select);
      expect(adminCalls().map((c) => c.body)).toEqual([{ action: { kind: "config", key: KEY, value: "null" } }, { key: KEY, value: "null", assertion: { id: "cred" } }]);
    });

    it("sends nothing before a passkey exists, and says why", async () => {
      serve(reviewer(), false);
      render(<App />);
      const select = await runtimeSelect();
      fireEvent.change(select, { target: { value: "second" } });
      await saveRow(select);
      expect(await screen.findByText(/^Not changed: sessions\.agentRuntimes\.klyro-code-reviewer needs your passkey/)).toBeTruthy();
      expect(adminCalls()).toEqual([]);
    });

    it("shows the server's refusal, keeps the draft, and still names the saved runtime on the closed card", async () => {
      serve(reviewer({ runtime: "claude-code" }));
      routes["POST /api/admin/config"] = fail(400, "second does not have this helper's model");
      render(<App />);
      const select = await runtimeSelect();
      fireEvent.change(select, { target: { value: "second" } });
      await saveRow(select);
      expect(await screen.findByText("Not changed: second does not have this helper's model")).toBeTruthy();
      expect(select.value).toBe("second");
      expect(says(select)).toBe("claude-code, opus");
    });

    it("opens the helper's card at the setting's address", async () => {
      at(`/settings?setting=${KEY}`);
      render(<App />);
      const select = await runtimeSelect();
      await waitFor(() => expect((select.closest("details") as HTMLDetailsElement).open).toBe(true));
      expect(document.activeElement).toBe(select);
    });

    it("offers a model as a select when its runtime takes no other", async () => {
      render(<App />);
      await runtimeSelect();
      expect(texts(model())).toEqual(["As shipped (opus)", "haiku", "sonnet", "opus", "fable"]);
    });

    it("takes any model as text when its runtime does, and an emptied field is the default", async () => {
      const other = { acceptsOtherModels: true };
      serve(reviewer({ runtime: "second" }, other));
      routes["POST /api/roles"] = (body: unknown) => {
        const { value } = body as { value: string };
        const role = reviewer({ runtime: "second", model: value === "default" ? null : value }, other);
        return { command: `klyro role set klyro-code-reviewer model ${value}`, roles: { ...rolesView, roles: [...rolesView.roles, role], passkey: true } };
      };
      render(<App />);
      await runtimeSelect();
      expect([model().tagName, model().value, (model() as HTMLInputElement).placeholder]).toEqual(["INPUT", "", "As shipped (opus)"]);
      fireEvent.change(model(), { target: { value: "vendor-model-5" } });
      await saveRow(model());
      expect(await screen.findByText("Ran: klyro role set klyro-code-reviewer model vendor-model-5")).toBeTruthy();
      expect(says(model())).toBe("second, vendor-model-5");

      const row = within(model().closest("[data-setting]") as HTMLElement);
      fireEvent.click(row.getByRole("button", { name: /^Reset / }));
      expect(model().value).toBe("");
      expect(row.getByText("klyro role set klyro-code-reviewer model default")).toBeTruthy();
      await saveRow(model());
      expect(calls.filter((c) => c.path === "/api/roles" && c.body !== undefined).map((c) => c.body)).toEqual(
        ["vendor-model-5", "default"].map((value) => ({ kind: "set", role: "klyro-code-reviewer", key: "model", value })),
      );
      expect([model().value, says(model())]).toEqual(["", "second, opus"]);
    });

    it("names the runtime's default where the runtime does not list the shipped model, until the owner sets one", async () => {
      const m1 = { runtime: "second", models: ["m1"] };
      serve(reviewer({ runtime: "second" }, m1));
      const { unmount } = render(<App />);
      await runtimeSelect();
      expect([says(model()), texts(model())]).toEqual(["second, runtime's default", ["Runtime's default", "m1"]]);
      unmount();
      serve(reviewer({ runtime: "second", model: "m1" }, m1));
      render(<App />);
      await runtimeSelect();
      expect([says(model()), texts(model())[0]]).toEqual(["second, m1", "Runtime's default"]);
    });
  });
});

describe("Now", () => {
  it("shows what needs the owner and each track's tickets by status", async () => {
    at("/board");
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    const now: NowView = {
      at: new Date().toISOString(),
      needsYou: [{ kind: "session", text: "klyro-worker-o-r-7 waits for you to trust its folder", command: "klyro session attach klyro-worker-o-r-7" }],
      tracks: [
        {
          ref: "o/r#1",
          title: "Cache work",
          url: "https://github.com/o/r/issues/1",
          paused: false,
          requireSignature: true,
          fresh: true,
          columns: { ...empty, working: [{ ref: "o/r#2", title: "Parser", url: "https://github.com/o/r/issues/2", askBeforeMerge: false, blocked: false, urgent: false }] },
        },
      ],
      sessions: [],
      health: [{ name: "config", status: "ok", detail: "valid" }],
    };
    routes["GET /api/now"] = now;
    render(<App />);
    expect(await screen.findByText("klyro session attach klyro-worker-o-r-7")).toBeTruthy();
    const working = screen.getByRole("region", { name: "working, 1" });
    expect(within(working).getByRole("link").textContent).toContain("Parser");
    expect(screen.getByText("No sessions are running.")).toBeTruthy();
  });

  it("lists only failed checks in the health summary, and counts the warnings when none failed", async () => {
    at("/board");
    const view = (health: NowView["health"]): NowView => ({ at: new Date().toISOString(), needsYou: [], tracks: [], sessions: [], health });
    routes["GET /api/now"] = view([
      { name: "config", status: "ok", detail: "valid" },
      { name: "gh", status: "fail", detail: "gh is not signed in" },
      { name: "scanners", status: "warn", detail: "not installed: semgrep (optional)" },
    ]);
    const { unmount } = render(<App />);
    const summary = await screen.findByRole("region", { name: "Health" });
    expect(await within(summary).findByText("gh is not signed in")).toBeTruthy();
    expect(within(summary).queryByText("not installed: semgrep (optional)")).toBeNull();
    unmount();
    routes["GET /api/now"] = view([
      { name: "config", status: "ok", detail: "valid" },
      { name: "scanners", status: "warn", detail: "not installed: semgrep (optional)" },
    ]);
    render(<App />);
    const again = await screen.findByRole("region", { name: "Health" });
    expect(await within(again).findByText("No check failed.")).toBeTruthy();
    expect(within(again).queryByText("not installed: semgrep (optional)")).toBeNull();
  });

  it("shows a held card's reason as plain text", async () => {
    at("/board");
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    const reason = "<img src=x onerror=alert(1)>";
    const held = [{ ref: "o/r#4", title: "T4", url: "https://github.com/o/r/issues/4", askBeforeMerge: false, blocked: false, urgent: false, heldReason: reason }];
    routes["GET /api/now"] = {
      at: new Date().toISOString(),
      needsYou: [],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: true, fresh: true, columns: { ...empty, held } }],
      sessions: [],
      health: [],
    } satisfies NowView;
    render(<App />);
    const column = await screen.findByRole("region", { name: "held, 1" });
    expect(within(column).getByText(reason)).toBeTruthy();
    expect(column.querySelector("img")).toBeNull();
  });

  it("shows the first 5 review cards per track, the ones that need a look first", async () => {
    at("/board");
    const card = (n: number, extra: Partial<NowView["tracks"][number]["columns"]["review"][number]> = {}) => ({
      ref: `o/r#${n}`,
      title: `T${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      askBeforeMerge: false,
      blocked: false,
      urgent: false,
      ...extra,
    });
    const review = [card(10), card(11), card(12), card(13), card(14, { askBeforeMerge: true }), card(15, { blocked: true }), card(16, { problem: "checks failed" })];
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    routes["GET /api/now"] = {
      at: new Date().toISOString(),
      needsYou: [],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: true, fresh: true, columns: { ...empty, review } }],
      sessions: [],
      health: [],
    } satisfies NowView;
    render(<App />);
    const column = await screen.findByRole("region", { name: "review, 7" });
    const titles = within(column)
      .getAllByRole("link")
      .map((a) => a.textContent ?? "");
    expect(titles.slice(0, 5).map((t) => /T\d+/.exec(t)?.[0])).toEqual(["T16", "T15", "T14", "T10", "T11"]);
    expect(titles[5]).toBe("and 2 more");
  });

  it("shows a stall watchdog item with Peek and Open terminal, and no Send", async () => {
    at("/board");
    const at0 = Date.parse("2026-12-10T12:00:00Z");
    const text = "klyro-manager-o-r-1 has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it";
    const session = "klyro-manager-o-r-1";
    routes["GET /api/now"] = {
      at: new Date(at0).toISOString(),
      needsYou: [{ kind: "session", text, actions: [{ id: "peek", label: "Peek", session, role: "manager" }, { id: "open-terminal", label: "Open terminal", session, role: "manager" }] }],
      tracks: [],
      sessions: [],
      health: [],
    } satisfies NowView;
    render(<App />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Peek/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
  });

  it("shows what each worker really does, stuck ones first, and counts what needs the owner in the title", async () => {
    at("/board");
    const at0 = Date.parse("2026-12-10T12:00:00Z");
    const ago = (min: number) => new Date(at0 - min * 60_000).toISOString();
    const card = (n: number, activity: NowView["tracks"][number]["columns"]["working"][number]["activity"]) => ({
      ref: `o/r#${n}`,
      title: `T${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      askBeforeMerge: false,
      blocked: false,
      urgent: false,
      ...(activity !== undefined ? { activity } : {}),
    });
    const working = [card(2, { state: "working", since: ago(1) }), card(3, { state: "waiting-permission", since: ago(12) }), card(4, { state: "waiting-manager", since: ago(5), detail: "Which cache?" })];
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    routes["GET /api/now"] = {
      at: new Date(at0).toISOString(),
      needsYou: [{ kind: "session", text: "o/r#3: worker waiting for permission 32 min; the manager has not cleared it in 20 min. Attach and pick an option.", command: "klyro session attach w-3" }],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: true, fresh: true, columns: { ...empty, working } }],
      sessions: [{ name: "w-3", role: "worker", ref: "o/r#3", state: "needs-attention", startedAt: ago(60), attach: "klyro session attach w-3", activity: { state: "waiting-permission", since: ago(12) } }],
      health: [],
    } satisfies NowView;
    render(<App />);
    const column = await screen.findByRole("region", { name: "working, 3" });
    const cards = within(column).getAllByRole("link").map((a) => a.textContent ?? "");
    expect(cards).toEqual(["#3 T3waiting for permission 12 min", "#4 T4waiting on manager 5 min: Which cache?", "#2 T2working"]);
    expect(screen.getByRole("cell", { name: "waiting for permission 12 min" })).toBeTruthy();
    // Set in an effect, which can run after the column is on the page.
    await waitFor(() => expect(document.title).toBe("(1) Board · Klyro"));
  });

  it("puts the sessions in a named table, the card menu beside its link, states in toned badges and problems in the health list", async () => {
    at("/board");
    const at0 = Date.parse("2026-12-10T12:00:00Z");
    const ago = (min: number) => new Date(at0 - min * 60_000).toISOString();
    const card = (n: number, extra: Partial<NowView["tracks"][number]["columns"]["working"][number]> = {}) => ({
      ref: `o/r#${n}`,
      title: `T${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      askBeforeMerge: false,
      blocked: false,
      urgent: false,
      ...extra,
    });
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    routes["GET /api/now"] = {
      at: new Date(at0).toISOString(),
      needsYou: [],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { ...empty, ready: [card(2, { blocked: true })], review: [card(3, { problem: "checks failed" })] } }],
      sessions: [{ name: "w-3", role: "worker", ref: "o/r#3", state: "needs-attention", startedAt: ago(60), attach: "klyro session attach w-3", activity: { state: "waiting-permission", since: ago(12) } }],
      health: [{ name: "gh", status: "fail", detail: "x" }],
    } satisfies NowView;
    render(<App />);

    const table = await screen.findByRole("region", { name: "All sessions" });
    const cell = within(table).getByRole("cell", { name: "waiting for permission 12 min" });
    expect(cell.querySelector(".k-badge-warn")?.textContent).toBe("waiting for permission 12 min");

    const ready = screen.getByRole("region", { name: "ready, 1" });
    const link = within(ready).getByRole("link");
    const trigger = within(ready).getByRole("button", { name: "Actions for o/r#2" });
    expect(link.contains(trigger)).toBe(false);
    expect(within(link).getByText("blocked").classList.contains("k-badge-accent")).toBe(true);
    const review = screen.getByRole("region", { name: "review, 1" });
    expect(within(review).getByText("checks failed").classList.contains("k-badge-warn")).toBe(true);

    const lane = screen.getByRole("article", { name: "Track o/r#1" });
    expect(within(lane).getByText("no manager running").classList.contains("k-badge-bad")).toBe(true);

    const health = screen.getByRole("heading", { name: "Health" }).closest("section");
    const problem = within(health as HTMLElement).getByRole("listitem");
    const badge = within(problem).getByText("fail");
    expect(badge.classList.contains("k-badge-bad")).toBe(true);
    expect(within(problem).getByText("gh").tagName).toBe("STRONG");
  });

  /** Renders the Now view alone (no header logo, so a stray `img` is the item's) with these Needs-you items, and returns the `li` that shows `shown`. */
  async function needs(items: NowView["needsYou"], shown: string): Promise<HTMLElement> {
    at("/board");
    routes["GET /api/now"] = { at: new Date().toISOString(), needsYou: items, tracks: [], sessions: [], health: [] } satisfies NowView;
    render(
      <ActionHost remote={false}>
        <Now />
      </ActionHost>,
    );
    const found = await screen.findByText(shown, { exact: false });
    const li = found.closest("li.now-need");
    if (!(li instanceof HTMLElement)) throw new Error("no Needs-you item");
    return li;
  }

  it("lays out a stuck review", async () => {
    const reason = ["AI review (klyro-worker-bee) requests changes since aaaaaaa (older head).", "6 review rounds."];
    const text = 'Parser (r#2): PR r#10 "Fix the cache", raised 25 min ago. AI review (klyro-worker-bee) requests changes since aaaaaaa (older head). 6 review rounds.';
    const li = await needs(
      [
        {
          kind: "ticket",
          text,
          link: "https://github.com/o/r/pull/10",
          parts: { before: "Parser (r#2): PR ", ref: "r#10", after: ' "Fix the cache", raised 25 min ago.', reason },
          actions: [
            { id: "open-terminal", label: "Open terminal", session: "w-2" },
            { id: "peek", label: "Peek", session: "w-2" },
          ],
        },
      ],
      "6 review rounds.",
    );
    const body = li.querySelector(".now-need-body");
    if (!(body instanceof HTMLElement)) throw new Error("no body");
    const links = body.querySelectorAll("a");
    expect(links).toHaveLength(1);
    const a = links[0]!;
    expect(a.textContent).toBe("r#10");
    expect(a.getAttribute("href")).toBe("https://github.com/o/r/pull/10");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(body.querySelector(".now-need-head")?.textContent).toBe('Parser (r#2): PR r#10 "Fix the cache", raised 25 min ago.');
    expect([...body.querySelectorAll(".now-need-reason > li")].map((r) => r.textContent)).toEqual(reason);
    const actions = li.querySelector(".now-need-actions");
    if (!(actions instanceof HTMLElement)) throw new Error("no actions");
    expect(within(actions).getByRole("link", { name: "Open terminal" })).toBeTruthy();
    expect(within(actions).getByRole("button", { name: /Peek/ })).toBeTruthy();
    expect(body.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect([...li.querySelectorAll("a")].some((x) => x.textContent === text)).toBe(false);
  });

  it("keeps other Needs-you items as they were", async () => {
    const li = await needs([{ kind: "ticket", text: "o/r#2: checks failed", link: "https://github.com/o/r/issues/2" }], "o/r#2: checks failed");
    const link = within(li).getByRole("link", { name: "o/r#2: checks failed" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(li.querySelector(".now-need-body")).toBeNull();
  });

  it("renders a stuck review's texts as text", async () => {
    const before = "<script>alert(1)</script> (r#2): PR ";
    const img = '<img src=x onerror="alert(1)">';
    const li = await needs(
      [{ kind: "ticket", text: `${before}r#10, raised 1 min ago. ${img}`, link: "javascript:alert(1)", parts: { before, ref: "r#10", after: ", raised 1 min ago.", reason: [img] } }],
      "raised 1 min ago.",
    );
    const body = li.querySelector(".now-need-body");
    if (!(body instanceof HTMLElement)) throw new Error("no body");
    expect(body.querySelector("a")).toBeNull();
    expect(within(body).getByText("r#10").tagName).toBe("SPAN");
    expect(body.querySelector(".now-need-head")?.textContent).toBe("<script>alert(1)</script> (r#2): PR r#10, raised 1 min ago.");
    expect(body.querySelector(".now-need-reason > li")?.textContent).toBe(img);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("li.now-need script")).toBeNull();
  });

  it("links the short PR ref only to an https URL or a Klyro route", () => {
    const refused = ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<b>x</b>", "//evil.example/x", "/\\evil.example", "http://github.com/o/r/pull/1", "github.com/o/r/pull/1", "/\t/evil.example", " https://github.com/o/r", "https://github.com/o/r\n", "", "/api/now"];
    for (const link of refused) expect(needHref(link)).toBeUndefined();
    expect(needHref(undefined)).toBeUndefined();
    expect(needHref("https://github.com/o/r/pull/10")).toEqual({ href: "https://github.com/o/r/pull/10", tab: true });
    expect(needHref("/inbox")).toEqual({ href: "/inbox", tab: false });
  });

  it("links a Klyro route in this tab, and shows no link without one", async () => {
    const parts = { before: "Parser (r#2): PR ", ref: "r#10", after: ", raised 2 min ago.", reason: ["6 review rounds."] };
    const li = await needs([{ kind: "ticket", text: "Parser (r#2): PR r#10, raised 2 min ago. 6 review rounds.", link: "/inbox", parts }], "raised 2 min ago.");
    const a = li.querySelector(".now-need-body a");
    expect(a?.getAttribute("href")).toBe("/inbox");
    expect(a?.hasAttribute("target")).toBe(false);
    expect(a?.hasAttribute("rel")).toBe(false);
    cleanup();
    const bare = await needs([{ kind: "ticket", text: "Parser (r#2): PR r#10, raised 3 min ago. 6 review rounds.", parts: { ...parts, after: ", raised 3 min ago." } }], "raised 3 min ago.");
    expect(bare.querySelector(".now-need-body a")).toBeNull();
  });
});

describe("Updates", () => {
  const updatesView: UpdatesView = {
    commit: "aaaaaaa1111111",
    built: "aaaaaaa1111111",
    upstream: "origin/main",
    behind: 2,
    fetchedAt: "2026-12-10T11:00:00Z",
    available: [
      { type: "fix", text: "Drafts survive a slow load.", file: "changes/flake.md", commit: "c2", date: "2026-12-10T10:00:00Z", pr: 18, prUrl: "https://github.com/o/r/pull/18" },
      { type: "feature", text: "A new Updates page.", file: "changes/updates.md", commit: "c1", date: "2026-12-09T10:00:00Z", pr: 17 },
    ],
    installed: [{ type: "change", text: "Older work.", file: "changes/old.md", commit: "c0", date: "2026-12-01T10:00:00Z" }],
    unlisted: 0,
    log: [],
    auto: { enabled: false, intervalMinutes: 30, skips: 0 },
  };

  it("lists what an update brings with links to each PR, and updates once the owner agrees", async () => {
    at("/system?tab=updates");
    const running: UpdatesView = { ...updatesView, update: { state: "running", startedAt: "2026-12-10T12:00:00Z", by: "page", pid: 1 }, log: ["fetching origin/main"] };
    let started = false;
    routes["GET /api/updates"] = () => (started ? running : updatesView);
    routes["POST /api/updates/run"] = () => {
      started = true;
      return running;
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    expect(await screen.findByText("Drafts survive a slow load.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "PR 18" }).getAttribute("href")).toBe("https://github.com/o/r/pull/18");
    expect(screen.getByText("Older work.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update" })));
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path === "/api/updates/run" && c.body !== undefined)).toBe(true);
    expect(await screen.findByRole("heading", { level: 2, name: "Klyro is updating" })).toBeTruthy();
    expect(screen.getByText("This takes a few minutes.")).toBeTruthy();
    expect(screen.getByText("fetching origin/main")).toBeTruthy();
  });

  it("says why it cannot update, and offers no button", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = { ...updatesView, blocked: "/k has local changes; commit or discard them first" };
    render(<App />);
    expect(await screen.findByText("Cannot update from here: /k has local changes; commit or discard them first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Update/ })).toBeNull();
  });

  /** The part of the version line a sentence starts. */
  const part = (start: string) => (_: string, node: Element | null) => node?.tagName === "SPAN" && (node.textContent ?? "").startsWith(start);

  it("says auto update is off and links to Settings with the defaults", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = updatesView;
    render(<App />);
    const line = await screen.findByText(part("Auto update:"));
    expect(line.textContent).toBe("Auto update: off. Turn it on in Settings.");
    expect(line.querySelector("a")?.getAttribute("href")).toBe("/settings?setting=updates.auto");
  });

  it("says when auto update checks next, what its last check found, and marks an automatic run", async () => {
    at("/system?tab=updates");
    const nextCheckAt = new Date(2026, 11, 10, 14, 30).toISOString();
    routes["GET /api/updates"] = {
      ...updatesView,
      auto: { enabled: true, intervalMinutes: 30, lastCheckAt: new Date(2026, 11, 10, 14, 0).toISOString(), nextCheckAt, last: { outcome: "current", message: "up to date with origin/main" }, skips: 0 },
      update: { state: "succeeded", startedAt: "2026-12-10T12:00:00Z", finishedAt: "2026-12-10T12:05:00Z", by: "auto", pid: 1, message: "updated a to b" },
    };
    render(<App />);
    expect((await screen.findByText(part("Auto update:"))).textContent).toBe("Auto update: on, every 30 minutes; next check at 14:30.");
    const last = screen.getByText("Last check: up to date with origin/main.");
    expect(last.className).not.toContain("error");
    expect(screen.getByText(/\(automatic\)/)).toBeTruthy();
  });

  it("says the first check comes within 10 minutes, and marks a failed update as an error", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = {
      ...updatesView,
      auto: { enabled: true, intervalMinutes: 30, last: { outcome: "waiting", message: "the update to abc1234 failed; waiting for a newer commit or `klyro update`" }, skips: 0, failed: { commit: "abc1234", at: "2026-12-10T12:00:00Z", message: "the build of abc1234 failed" } },
    };
    render(<App />);
    expect((await screen.findByText(part("Auto update:"))).textContent).toBe("Auto update: on, every 30 minutes; next check within 10 minutes.");
    expect(screen.getByText(/^Last check: the update to abc1234 failed/).closest(".k-error-state")).not.toBeNull();
  });

  it("shows a Related row per change: its PR, or for a direct push its commit", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = {
      ...updatesView,
      available: [
        { type: "fix", text: "Linked work.", file: "changes/linked.md", commit: "1".repeat(40), date: "2026-12-10T10:00:00Z", pr: 19, prUrl: "https://github.com/o/r/pull/19", related: [{ kind: "change", label: "PR 19", href: "https://github.com/o/r/pull/19" }] },
        { type: "fix", text: "Pushed work.", file: "changes/pushed.md", commit: "2".repeat(40), date: "2026-12-10T10:00:00Z", related: [{ kind: "commit", label: "Commit 2222222", href: "https://github.com/o/r/commit/" + "2".repeat(40) }] },
      ],
    };
    render(<App />);
    const prList = await screen.findByRole("list", { name: "Related to PR 19" });
    const prLinks = within(prList).getAllByRole("link");
    expect(prLinks).toHaveLength(1);
    expect(prLinks[0]!.getAttribute("href")).toBe("https://github.com/o/r/pull/19");
    expect(prLinks[0]!.getAttribute("target")).toBe("_blank");
    expect(screen.getAllByRole("link", { name: "PR 19" })).toHaveLength(1);
    expect(prList.parentElement?.textContent).toContain(new Date("2026-12-10T10:00:00Z").toLocaleDateString());
    const commitList = screen.getByRole("list", { name: "Related to 2222222" });
    const commitLinks = within(commitList).getAllByRole("link");
    expect(commitLinks).toHaveLength(1);
    expect(commitLinks[0]!.textContent).toBe("Commit 2222222");
    expect(commitLinks[0]!.getAttribute("href")).toBe("https://github.com/o/r/commit/" + "2".repeat(40));
    expect(commitLinks[0]!.getAttribute("target")).toBe("_blank");
  });

  it("shows a hostile commit href as text, never as a link", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = {
      ...updatesView,
      available: [{ type: "fix", text: "Hostile work.", file: "changes/hostile.md", commit: "3".repeat(40), date: "2026-12-10T10:00:00Z", related: [{ kind: "commit", label: "Commit 3333333", href: "javascript:alert(1)" }] }],
    };
    render(<App />);
    const list = await screen.findByRole("list", { name: "Related to 3333333" });
    expect(within(list).getByText("Commit 3333333 (link is not safe)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Commit 3333333" })).toBeNull();
    expect([...document.querySelectorAll("[href]")].some((el) => /^\s*(?:javascript|data|vbscript):/i.test(el.getAttribute("href") ?? ""))).toBe(false);
  });

  it("shows the pull request's number alone when an entry has no related links", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = {
      ...updatesView,
      available: [{ type: "feature", text: "Local work.", file: "changes/local.md", commit: "4".repeat(40), date: "2026-12-10T10:00:00Z", pr: 17, related: [] }],
    };
    render(<App />);
    expect(await screen.findByText(/^PR 17 /)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "PR 17" })).toBeNull();
    expect(screen.queryAllByRole("list").filter((l) => (l.getAttribute("aria-label") ?? "").startsWith("Related to"))).toEqual([]);
  });
});

describe("Updates when offline", () => {
  it("says the list may be old when the check could not fetch", async () => {
    at("/system?tab=updates");
    const auto = { enabled: false, intervalMinutes: 30, skips: 0 };
    routes["GET /api/updates"] = { behind: 0, available: [], installed: [], unlisted: 0, log: [], upstream: "origin/main", commit: "a", built: "a", auto };
    routes["POST /api/updates/check"] = { behind: 0, available: [], installed: [], unlisted: 0, log: [], upstream: "origin/main", commit: "a", built: "a", fetchFailed: true, auto };
    render(<App />);
    const check = await screen.findByRole("button", { name: "Check now" });
    await act(async () => fireEvent.click(check));
    expect(await screen.findByText("Could not reach origin/main; this list is from the last check that worked.")).toBeTruthy();
  });
});

describe("Health", () => {
  const health: HealthView = {
    at: new Date().toISOString(),
    passkey: false,
    fixes: [],
    checks: [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled", fixes: [{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }] },
      { name: "remote", status: "warn", detail: "route missing", fixes: [{ kind: "page", page: "/settings", section: "access", label: "Set up remote access again in Settings", command: "klyro remote setup" }] },
      { name: "github", status: "fail", detail: "no token", fixes: [{ kind: "command", command: "gh auth login", why: "signs you in to GitHub in a browser; only you can do that" }] },
    ],
  };

  it("shows a stalls check's detail as text, never as markup", async () => {
    at("/system?tab=health");
    const detail = "1 stalled session(s): klyro-worker-o-r-2 (o/r#2): idle with nothing Klyro can name for 15 min; last lines: <img src=x onerror=1>";
    routes["GET /api/health"] = { ...health, checks: [{ name: "stalls", status: "warn", detail }] };
    routes["GET /api/health/jobs"] = {};
    const { container } = render(<App />);
    expect(await screen.findByText(detail)).toBeTruthy();
    // The page's own logo is the only image.
    expect(container.querySelector('img[src="x"], img[onerror]')).toBeNull();
    expect([...container.querySelectorAll("img")].map((i) => i.getAttribute("alt"))).toEqual(["Klyro"]);
  });

  it("lists the automatic fixes as text, never as markup, with each outcome's words", async () => {
    at("/system?tab=health");
    const at2 = new Date(Date.now() - 5 * 60_000).toISOString();
    routes["GET /api/health"] = {
      ...health,
      fixes: [
        { at: at2, session: "klyro-worker-o-r-2", track: "o/r#1", ticket: "o/r#2", cause: "review-finding", what: "<img src=x onerror=1>", outcome: "pending" },
        { at: at2, session: "klyro-worker-o-r-3", track: "o/r#1", cause: "unsent-prompt", what: "told the manager", outcome: "not-cleared" },
      ],
    } satisfies HealthView;
    routes["GET /api/health/jobs"] = {};
    const { container } = render(<App />);
    expect(await screen.findByRole("heading", { name: "Automatic fixes" })).toBeTruthy();
    expect(screen.getByText("5 minutes ago klyro-worker-o-r-2 (o/r#2) review-finding: <img src=x onerror=1>; waiting to see if it clears")).toBeTruthy();
    expect(screen.getByText(/klyro-worker-o-r-3 \(o\/r#1\) unsent-prompt: told the manager; did not clear; raised to you/)).toBeTruthy();
    expect(container.querySelector('img[src="x"], img[onerror]')).toBeNull();
  });

  it("says there are no automatic fixes yet", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = health;
    routes["GET /api/health/jobs"] = {};
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Automatic fixes" })).toBeTruthy();
    expect(screen.getByText("No automatic fixes yet.")).toBeTruthy();
  });

  it("links a check's fix to the section of Settings that does it", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = health;
    render(<App />);
    expect((await screen.findByRole("link", { name: "Set up remote access again in Settings" })).getAttribute("href")).toBe("/settings?section=access");
  });

  it("shows every check, runs a fix with a button and shows the command it ran", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = health;
    routes["GET /api/health?refresh=1"] = health;
    routes["GET /api/health/jobs"] = {};
    routes["POST /api/health/run"] = { command: "klyro triage", ok: true, lines: ["triage: started klyro-triage for 2 entries"] };
    render(<App />);
    expect(await screen.findByText("runner not scheduled")).toBeTruthy();
    // Read once, with the first answer about the checks.
    expect(calls.filter((c) => c.path === "/api/health/jobs")).toHaveLength(1);
    // What only the owner can do is a command to copy, with why.
    expect(screen.getByText("gh auth login")).toBeTruthy();
    expect(screen.getByText(/only you can do that/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start the triage now" })));
    expect(calls.find((c) => c.path === "/api/health/run")?.body).toEqual({ action: "triage" });
    expect(await screen.findByText("triage: started klyro-triage for 2 entries")).toBeTruthy();
  });

  describe("a fix that changes a setting", () => {
    const value = '["o/r"]';
    const command = `klyro config set github.acceptedBypass '["o/r"]'`;
    const bypass: HealthView = {
      ...health,
      checks: [{ name: "branch protection", status: "warn", detail: "admins can bypass it", fixes: [{ kind: "setting", key: "github.acceptedBypass", value, add: true, label: "Keep the bypass", command, why: "nothing changes on GitHub" }] }],
    };
    const press = async (passkey: boolean) => {
      at("/system?tab=health");
      routes["GET /api/health"] = { ...bypass, passkey };
      routes["GET /api/health/jobs"] = {};
      routes["POST /api/admin/sign"] = { challenge: "abc" };
      // Set since the check ran: kept.
      routes["GET /api/admin/config"] = { configFile: "/c", stateDir: "/s", passkey, fields: [{ key: "github.acceptedBypass", group: "github", type: "list", nullable: false, value: '["o/new"]', set: true, signed: true }] };
      render(<App />);
      const button = await screen.findByRole("button", { name: "Keep the bypass" });
      await act(async () => fireEvent.click(button));
    };

    it("asks for the passkey over exactly that change, and sends nothing unsigned", async () => {
      await press(true);
      expect(calls.find((c) => c.path === "/api/admin/sign")?.body).toEqual({ action: { kind: "config", key: "github.acceptedBypass", value: '["o/new","o/r"]' } });
      // This browser has no passkeys.
      expect(calls.some((c) => c.path === "/api/admin/config" && c.body !== undefined)).toBe(false);
    });

    it("says how to go on when no passkey is registered", async () => {
      await press(false);
      expect(await screen.findByText(/needs your passkey; register one under Passkey in Settings first/)).toBeTruthy();
      expect(calls.some((c) => c.path === "/api/admin/config" && c.body !== undefined)).toBe(false);
    });
  });

  it("asks before uninstalling the jobs, and sends nothing when the owner declines", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = health;
    routes["GET /api/health/jobs"] = {};
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const button = await screen.findByRole("button", { name: "Uninstall the scheduled jobs" });
    fireEvent.click(button);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path === "/api/health/run")).toBe(false);
  });

  it("signs uninstalling the jobs once a passkey is registered, and sends nothing unsigned", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = { ...health, passkey: true };
    routes["GET /api/health/jobs"] = {};
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    expect(await screen.findByText("runner not scheduled")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Uninstall the scheduled jobs" })));
    expect(calls.find((c) => c.path === "/api/admin/sign")?.body).toEqual({ action: { kind: "admin", action: { id: "uninstall" } } });
    // This browser has no passkeys: the uninstall is never sent unsigned.
    expect(calls.some((c) => c.path === "/api/health/run")).toBe(false);
  });
});

describe("Settings admin", () => {
  const remote: RemoteView = {
    enabled: true,
    login: "owner@example.com",
    localUrl: "http://localhost:6767/inbox",
    remoteUrl: "https://mac.tail1234.ts.net:8443/inbox",
    route: { ok: true, detail: "The route is in place." },
    httpsPort: 8443,
    keys: [{ id: "phonekey123456", label: "phone", origin: "https://mac.tail1234.ts.net:8443", registeredAt: new Date().toISOString() }],
    passkey: { registered: false },
    full: false,
  };
  const config: ConfigView = {
    configFile: "/h/.config/klyro/config.json",
    stateDir: "/h/.local/state/klyro",
    passkey: false,
    fields: [{ key: "inbox.port", group: "inbox", type: "integer", nullable: false, min: 1024, max: 65535, value: "6767", default: "6767", set: false, signed: false }],
  };

  it("shows both addresses, the config paths, and changes any key with the command it runs", async () => {
    at("/settings?section=advanced");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remote;
    routes["GET /api/admin/config"] = config;
    routes["POST /api/admin/config"] = { command: "klyro config set inbox.port 6800", config };
    render(<App />);
    expect(await screen.findByText("https://mac.tail1234.ts.net:8443/inbox")).toBeTruthy();
    expect(screen.getByText("http://localhost:6767/inbox")).toBeTruthy();
    expect(await screen.findByText("/h/.config/klyro/config.json")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/inbox\.port/), { target: { value: "6800" } });
    expect(screen.getByText("klyro config set inbox.port 6800")).toBeTruthy();
    const row = (screen.getByLabelText(/inbox\.port/) as HTMLElement).closest(".row") as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(calls.find((c) => c.path === "/api/admin/config" && c.body !== undefined)?.body).toEqual({ key: "inbox.port", value: "6800" });
    expect(await screen.findByText("Ran: klyro config set inbox.port 6800")).toBeTruthy();
  });

  it("needs the passkey to remove a device key once one is registered, and sends nothing without it", async () => {
    at("/settings?section=access");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = { ...remote, passkey: { registered: true, registeredAt: new Date().toISOString() } };
    routes["GET /api/admin/config"] = config;
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const button = await screen.findByTitle("klyro remote keys remove phonekey1234");
    await act(async () => fireEvent.click(button));
    // This browser has no passkeys: the action is never sent unsigned.
    expect(calls.some((c) => c.path === "/api/admin/action")).toBe(false);
  });

  it("asks before removing a device key, naming the rulings it signed, and shows every line of the answer", async () => {
    at("/settings?section=access");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remote;
    routes["GET /api/admin/config"] = config;
    const lines = ["Removed phone (phonekey1234).", "Delete memory/remote-owner-keys.json to end that.", "Run `klyro identity reset` in a terminal to end it."];
    routes["POST /api/admin/action"] = { command: "klyro remote keys remove phonekey123456", lines, remote: { ...remote, keys: [] } };
    const confirm = vi.fn((_question?: string) => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const button = await screen.findByTitle("klyro remote keys remove phonekey1234");
    await act(async () => fireEvent.click(button));
    expect(confirm).toHaveBeenCalledExactlyOnceWith("Remove phone? Answers it signed stop counting as signed, and owner rulings it signed become ordinary facts.");
    for (const line of lines) expect(await screen.findByText(line, { exact: false })).toBeTruthy();
  });

  describe("Full portal", () => {
    const QUESTION =
      "Open the full portal over Tailscale? Any of your Tailscale devices signed in as owner@example.com can then use every owner action and the web terminal, which can run commands on this Mac as you: starting, stopping and typing into sessions, ticket status and merges, the runner and the clerk, health actions and settings. Only Tailscale sign-in guards it; no passkey is asked to open it.";
    const open = async (view: RemoteView, options: { remote?: boolean; confirm?: boolean } = {}) => {
      at("/settings?section=access");
      routes["GET /api/settings"] = settingsView;
      routes["GET /api/admin/remote"] = view;
      routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
      routes["POST /api/admin/config"] = (body: unknown) => ({ command: `klyro config set remote.full ${(body as { value: string }).value}`, config });
      routes["POST /api/admin/sign"] = { challenge: "abc" };
      const confirm = vi.fn(() => options.confirm ?? true);
      vi.stubGlobal("confirm", confirm);
      render(<App remote={options.remote ?? false} />);
      const label = await screen.findByText("Full portal");
      return { confirm, row: within(label.closest(".row") as HTMLElement) };
    };
    const configPosts = () => calls.filter((c) => c.path === "/api/admin/config" && c.body !== undefined);

    it("turns it on after the question, with the command it runs, and reads the section again", async () => {
      const { confirm, row } = await open(remote);
      expect(row.getByText("Off")).toBeTruthy();
      expect(row.getByText("klyro config set remote.full true")).toBeTruthy();
      const reads = calls.filter((c) => c.path === "/api/admin/remote").length;
      await act(async () => fireEvent.click(row.getByRole("button", { name: "Turn on" })));
      expect(confirm).toHaveBeenCalledExactlyOnceWith(QUESTION);
      expect(configPosts().map((c) => c.body)).toEqual([{ key: "remote.full", value: "true" }]);
      expect(await screen.findByText("Ran: klyro config set remote.full true")).toBeTruthy();
      await waitFor(() => expect(calls.filter((c) => c.path === "/api/admin/remote").length).toBeGreaterThan(reads));
    });

    it("sends nothing when the owner declines", async () => {
      const { confirm, row } = await open(remote, { confirm: false });
      await act(async () => fireEvent.click(row.getByRole("button", { name: "Turn on" })));
      expect(confirm).toHaveBeenCalledOnce();
      expect(configPosts()).toEqual([]);
    });

    it("turns it off without asking", async () => {
      const { confirm, row } = await open({ ...remote, full: true });
      expect(row.getByText("On")).toBeTruthy();
      expect(row.getByText("klyro config set remote.full false")).toBeTruthy();
      await act(async () => fireEvent.click(row.getByRole("button", { name: "Turn off" })));
      expect(confirm).not.toHaveBeenCalled();
      expect(configPosts().map((c) => c.body)).toEqual([{ key: "remote.full", value: "false" }]);
    });

    it("signs turning it on with the local passkey once one is registered, and sends nothing unsigned", async () => {
      const { row } = await open({ ...remote, passkey: { registered: true } });
      await act(async () => fireEvent.click(row.getByRole("button", { name: "Turn on" })));
      expect(calls.find((c) => c.path === "/api/admin/sign")?.body).toEqual({ action: { kind: "config", key: "remote.full", value: "true" } });
      // This browser has no passkeys.
      expect(configPosts()).toEqual([]);
    });

    it("says what the server refused, as the page's other settings do", async () => {
      const { row } = await open({ ...remote, full: true });
      routes["POST /api/admin/config"] = fail(403, "remote.full is refused");
      await act(async () => fireEvent.click(row.getByRole("button", { name: "Turn off" })));
      expect(await screen.findByText("Not changed: remote.full is refused")).toBeTruthy();
    });

    it("shows no row while remote access is off", async () => {
      at("/settings?section=access");
      routes["GET /api/settings"] = settingsView;
      routes["GET /api/admin/remote"] = { ...remote, enabled: false };
      render(<App />);
      expect(await screen.findByRole("heading", { name: "Remote access" })).toBeTruthy();
      expect(await screen.findByText("http://localhost:6767/inbox")).toBeTruthy();
      expect(screen.queryByText("Full portal")).toBeNull();
    });

    it("shows the state with no button on the Tailscale page", async () => {
      const { row } = await open({ ...remote, full: true }, { remote: true });
      expect(row.getByText("On")).toBeTruthy();
      expect(row.getByText("Change this on Klyro's Mac.")).toBeTruthy();
      expect(row.queryByRole("button")).toBeNull();
      expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    });
  });
});

describe("scorecard text", () => {
  it("shows tables and bold as elements, and markup in the text as text", () => {
    const { container } = render(<Markdown text={"# Week **12**\n| Metric | Value |\n|---|---:|\n| merged | **3** |\n- <b>raw</b> item"} />);
    expect(container.querySelector("h3 strong")?.textContent).toBe("12");
    expect([...container.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["Metric", "Value"]);
    expect([...container.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["merged", "3"]);
    expect(container.querySelector("td strong")?.textContent).toBe("3");
    expect(container.querySelector("li")?.textContent).toBe("<b>raw</b> item");
    expect(container.querySelector("b")).toBeNull();
  });
});

describe("Related bar", () => {
  const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
  const board = (card: NowView["tracks"][number]["columns"]["working"][number]): NowView["tracks"][number] => ({
    ref: "o/r#1",
    title: "Cache work",
    url: "https://github.com/o/r/issues/1",
    paused: false,
    requireSignature: false,
    fresh: true,
    columns: { ...empty, working: [card] },
  });
  const row = (name: string, role: string, related: NowView["sessions"][number]["related"]): NowView["sessions"][number] => ({
    name,
    role,
    ref: "o/r#2",
    state: "running",
    startedAt: "2026-12-10T10:00:00Z",
    attach: `klyro session attach ${name}`,
    ...(related !== undefined ? { related } : {}),
  });

  it("shows each card's, Needs-you item's and session row's links on Now", async () => {
    at("/board");
    routes["GET /api/now"] = {
      at: new Date().toISOString(),
      needsYou: [{ kind: "session", text: "w-2 waits", related: [{ kind: "worker-session", label: "w-2", href: "/sessions?session=w-2" }] }],
      tracks: [
        board({
          ref: "o/r#2",
          title: "Parser",
          url: "https://github.com/o/r/issues/2",
          askBeforeMerge: false,
          blocked: false,
          urgent: false,
          related: [
            { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
            { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
            { kind: "worker-session", label: "w-2", href: "/sessions?session=w-2" },
            { kind: "change", label: "PR", missing: "no PR yet" },
          ],
        }),
      ],
      sessions: [row("w-2", "worker", [{ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" }])],
      health: [],
    } satisfies NowView;
    render(<App />);

    const bar = await screen.findByRole("list", { name: "Related to o/r#2" });
    const card = bar.closest(".now-ticket") as HTMLElement;
    expect(card).not.toBeNull();
    expect((card.querySelector("a.now-ticket-link") as HTMLElement).contains(bar)).toBe(false);
    for (const name of ["o/r#1", "o/r#2"]) expect(within(bar).getByRole("link", { name }).getAttribute("target")).toBe("_blank");
    const worker = within(bar).getByRole("link", { name: "w-2" });
    expect(worker.getAttribute("href")).toBe("/sessions?session=w-2");
    expect(worker.hasAttribute("target")).toBe(false);
    const missing = within(bar).getByText("PR", { exact: false, selector: ".related-missing" });
    expect(missing.textContent).toBe("PR (no PR yet)");
    expect(missing.closest("a")).toBeNull();

    const need = screen.getByText("w-2 waits").closest("li.now-need") as HTMLElement;
    const needBar = within(need).getByRole("list", { name: "Related" });
    expect(within(needBar).getByRole("link", { name: "w-2" })).toBeTruthy();

    const table = screen.getByRole("region", { name: "All sessions" });
    expect(within(table).getByRole("columnheader", { name: "Related" })).toBeTruthy();
    expect(within(table).getByRole("list", { name: "Related to w-2" })).toBeTruthy();
  });

  it("shows worker and manager rows' links on the Sessions page", async () => {
    at("/sessions");
    routes["GET /api/sessions"] = {
      sessions: [
        row("w-2", "worker", [{ kind: "manager-session", label: "m-1", href: "/sessions?session=m-1" }]),
        row("m-1", "manager", [{ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" }]),
      ],
    };
    render(<App />);
    const worker = await screen.findByRole("list", { name: "Related to w-2" });
    const m1 = within(worker).getByRole("link", { name: "m-1" });
    expect(m1.getAttribute("href")).toBe("/sessions?session=m-1");
    expect(m1.hasAttribute("target")).toBe(false);
    const manager = screen.getByRole("list", { name: "Related to m-1" });
    expect(within(manager).getByRole("link", { name: "o/r#1" }).getAttribute("target")).toBe("_blank");
  });

  it("shows a shipped item's links", async () => {
    at("/shipped");
    routes["GET /api/shipped"] = {
      days: [
        {
          date: "2026-12-14",
          items: [
            {
              track: "o/r#1",
              ticket: "o/r#2",
              title: "Cache reads",
              at: "2026-12-14T10:00:00Z",
              detail: "merged",
              related: [{ kind: "change", label: "o/r#3", href: "https://github.com/o/r/pull/3" }],
            },
          ],
        },
      ],
      timeZone: "UTC",
      total: 1,
    };
    render(<App />);
    const bar = await screen.findByRole("list", { name: "Related to o/r#2" });
    expect(bar.parentElement?.closest("li")?.textContent).toContain("Cache reads");
    const link = within(bar).getByRole("link", { name: "o/r#3" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("never turns a hostile href into a link in a view", async () => {
    at("/board");
    const hostile = [
      { kind: "change", label: "PR", href: "javascript:alert(1)" },
      { kind: "ticket", label: "x", href: "//evil.example/x" },
    ] as const;
    routes["GET /api/now"] = {
      at: new Date().toISOString(),
      needsYou: [{ kind: "session", text: "w-2 waits", related: hostile }],
      tracks: [board({ ref: "o/r#2", title: "Parser", url: "https://github.com/o/r/issues/2", askBeforeMerge: false, blocked: false, urgent: false, related: hostile })],
      sessions: [row("w-2", "worker", hostile)],
      health: [],
    } satisfies NowView;
    const { container } = render(<App />);
    await screen.findByRole("list", { name: "Related to o/r#2" });
    expect(screen.getByRole("list", { name: "Related to w-2" })).toBeTruthy();
    for (const a of container.querySelectorAll("a")) expect(a.getAttribute("href") ?? "").not.toMatch(/^\s*(javascript|data|vbscript):|^\s*[/\\]{2}/i);
    for (const a of container.querySelectorAll(".related-bar a")) expect(a.getAttribute("href")).toMatch(/^(\/[^/\\]|https:\/\/)/);
    expect(container.querySelectorAll(".related-bar .related-missing").length).toBe(6);
  });
});

describe("Decisions: related links", () => {
  const answered = (id: string, related: DecisionViewJson["related"]): DecisionViewJson => ({
    ...decision(id),
    decision: { ...decision(id).decision, status: "answered", answer: { chosen: "disk", note: "", at: "2026-12-10T11:00:00Z", by: "owner" } },
    settled: true,
    ...(related !== undefined ? { related } : {}),
  });
  const withdrawn = (id: string): DecisionViewJson => ({
    ...decision(id),
    decision: { ...decision(id).decision, status: "withdrawn", withdrawn: { reason: "not needed", at: "2026-12-10T11:00:00Z" } },
  });

  it("shows an open card's Related bar: GitHub links in a new tab, a missing entry as text", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          ...decision("cache"),
          related: [
            { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
            { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
            { kind: "change", label: "PR", missing: "no PR named" },
          ],
        },
      ],
      passkey: true,
    };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question cache?" });
    const list = within(card).getByRole("list", { name: "Related to cache" });
    for (const name of ["o/r#1", "o/r#2"]) {
      const a = within(list).getByRole("link", { name });
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    const missing = list.querySelector("span.related-missing");
    expect(missing?.textContent).toBe("PR (no PR named)");
    expect(missing?.closest("a")).toBeNull();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Choose: Cache on disk", "Choose: No cache", "Withdraw"]);
  });

  it("names the track, ticket and PR once: in the Related bar when it shows, else in the meta line", async () => {
    at("/inbox");
    const posted = (id: string) => ({ ...decision(id).decision.posted, ticket: "o/r#2", pr: "o/r#9" });
    routes["GET /api/decisions"] = {
      decisions: [
        { ...decision("linked"), decision: { ...decision("linked").decision, posted: posted("linked") }, related: [{ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" }] },
        { ...decision("plain"), decision: { ...decision("plain").decision, posted: posted("plain") } },
      ],
      passkey: true,
    };
    render(<App />);
    const linked = await screen.findByRole("article", { name: "Question linked?" });
    const meta = (card: HTMLElement) => card.querySelector("p.decision-meta")?.textContent ?? "";
    expect(meta(linked)).toMatch(/^asked by klyro-manager-o-r-1 · /);
    expect(meta(screen.getByRole("article", { name: "Question plain?" }))).toMatch(/^o\/r#1 · o\/r#2 · PR o\/r#9 · asked by klyro-manager-o-r-1 · /);
  });

  it("shows the Related bar on a collapsed answered card", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [answered("deploy", [{ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" }])], passkey: true };
    render(<App />);
    const card = await screen.findByRole("article", { name: "Question deploy?" });
    expect(within(card).getByRole("button", { name: "Show details or change answer" })).toBeTruthy();
    const list = within(card).getByRole("list", { name: "Related to deploy" });
    expect(within(list).getByRole("link", { name: "o/r#1" }).getAttribute("href")).toBe("https://github.com/o/r/issues/1");
  });

  it("keeps a decision entry one in-app route, whatever its encoded id holds", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          ...decision("cache"),
          related: [
            { kind: "decision", label: "x", href: "/inbox?id=%2F%2Fevil.example%2Fx" },
            { kind: "decision", label: "y", href: "/inbox?id=javascript%3Aalert(1)" },
          ],
        },
      ],
      passkey: true,
    };
    render(<App />);
    const list = await screen.findByRole("list", { name: "Related to cache" });
    const cases = [
      ["x", "/inbox?id=%2F%2Fevil.example%2Fx", "//evil.example/x"],
      ["y", "/inbox?id=javascript%3Aalert(1)", "javascript:alert(1)"],
    ] as const;
    for (const [name, href, id] of cases) {
      const a = within(list).getByRole("link", { name }) as HTMLAnchorElement;
      expect(a.getAttribute("href")).toBe(href);
      expect(a.hasAttribute("target")).toBe(false);
      expect(a.hasAttribute("rel")).toBe(false);
      const url = new URL(a.href);
      expect(url.origin).toBe(location.origin);
      expect(url.pathname).toBe("/inbox");
      expect(url.searchParams.get("id")).toBe(id);
    }
  });

  it("shows hostile hrefs on a decision as unsafe text, never as links", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          ...decision("cache"),
          related: [
            { kind: "change", label: "PR", href: "javascript:alert(1)" },
            { kind: "track", label: "t", href: "//evil.example/x" },
            { kind: "ticket", label: "u", href: "/\\evil.example" },
            { kind: "ticket", label: "v", href: "/api/decisions" },
          ],
        },
      ],
      passkey: true,
    };
    render(<App />);
    const list = await screen.findByRole("list", { name: "Related to cache" });
    expect(list.querySelectorAll("a").length).toBe(0);
    const missing = [...list.querySelectorAll("span.related-missing")];
    expect(missing.length).toBe(4);
    for (const span of missing) expect(span.getAttribute("title")).toBe("link is not safe");
  });

  it("shows markup in a label or reason as text", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          ...decision("cache"),
          related: [
            { kind: "ticket", label: '<img src=x onerror="alert(1)">', href: "https://github.com/o/r/issues/2" },
            { kind: "change", label: "PR", missing: "<b>no</b> PR" },
          ],
        },
      ],
      passkey: true,
    };
    render(<App />);
    const list = await screen.findByRole("list", { name: "Related to cache" });
    expect(list.querySelector("a")?.textContent).toBe('<img src=x onerror="alert(1)">');
    const missing = list.querySelector("span.related-missing");
    expect(missing?.getAttribute("title")).toBe("<b>no</b> PR");
    expect(missing?.textContent).toBe("PR (<b>no</b> PR)");
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(list.querySelector("b")).toBeNull();
  });

  it("shows no Related bar when a decision has no related links", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = { decisions: [decision("cache"), { ...decision("empty"), related: [] }], passkey: true };
    render(<App />);
    for (const id of ["cache", "empty"]) {
      const card = await screen.findByRole("article", { name: `Question ${id}?` });
      expect(within(card).queryByRole("list", { name: `Related to ${id}` })).toBeNull();
      expect(card.querySelector(".related-bar")).toBeNull();
    }
  });

  it("marks the decision ?id= names and scrolls to it once, open or answered", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      at("/inbox?id=b");
      routes["GET /api/decisions"] = { decisions: [decision("a"), decision("b")], passkey: true };
      const { unmount } = render(<App />);
      const b = await screen.findByRole("article", { name: "Question b?" });
      const a = screen.getByRole("article", { name: "Question a?" });
      expect(b.getAttribute("aria-current")).toBe("true");
      expect(b.classList.contains("decision-card-target")).toBe(true);
      expect(a.hasAttribute("aria-current")).toBe(false);
      expect(a.classList.contains("decision-card-target")).toBe(false);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect(scroll.mock.contexts[0]).toBe(b);
      unmount();

      scroll.mockClear();
      at("/inbox?id=deploy");
      routes["GET /api/decisions"] = { decisions: [answered("deploy", undefined)], passkey: true };
      render(<App />);
      const deploy = await screen.findByRole("article", { name: "Question deploy?" });
      expect(within(deploy).getByRole("button", { name: "Show details or change answer" })).toBeTruthy();
      expect(deploy.getAttribute("aria-current")).toBe("true");
      expect(deploy.classList.contains("decision-card-target")).toBe(true);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect(scroll.mock.contexts[0]).toBe(deploy);
    } finally {
      scroll.mockRestore();
    }
  });

  it("scrolls only once, when the list first shows the named decision", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      at("/inbox?id=old");
      routes["GET /api/decisions"] = { decisions: [decision("cache")], passkey: true };
      routes["GET /api/decisions?all=1"] = { decisions: [decision("cache"), withdrawn("old")], passkey: true };
      const { unmount } = render(<App />);
      await screen.findByRole("article", { name: "Question cache?" });
      expect(scroll).not.toHaveBeenCalled();
      expect(document.querySelector('[aria-current="true"]')).toBeNull();

      const box = screen.getByRole("checkbox", { name: "Show past decisions" });
      fireEvent.click(box);
      const old = await screen.findByRole("article", { name: "Question old?" });
      expect(old.getAttribute("aria-current")).toBe("true");
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect(scroll.mock.contexts[0]).toBe(old);
      fireEvent.click(box);
      await waitFor(() => expect(screen.queryByRole("article", { name: "Question old?" })).toBeNull());
      fireEvent.click(box);
      await screen.findByRole("article", { name: "Question old?" });
      expect(scroll).toHaveBeenCalledTimes(1);
      unmount();

      scroll.mockClear();
      at("/inbox?id=deploy");
      routes["GET /api/decisions"] = { decisions: [answered("deploy", undefined)], passkey: true };
      render(<App />);
      const collapsed = await screen.findByRole("article", { name: "Question deploy?" });
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      fireEvent.click(within(collapsed).getByRole("button", { name: "Show details or change answer" }));
      const expanded = await screen.findByRole("article", { name: "Question deploy?" });
      await waitFor(() => expect(within(expanded).queryByRole("button", { name: "Show details or change answer" })).toBeNull());
      expect(screen.getByRole("article", { name: "Question deploy?" }).classList.contains("decision-card-target")).toBe(true);
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      scroll.mockRestore();
    }
  });

  it("marks nothing when ?id= names no card, and never reads it as markup", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      for (const path of ["/inbox?id=nope", "/inbox?id=" + encodeURIComponent("\"]<img src=x onerror=alert(1)>")]) {
        at(path);
        routes["GET /api/decisions"] = { decisions: [decision("cache")], passkey: true };
        const { unmount } = render(<App />);
        await screen.findByRole("article", { name: "Question cache?" });
        expect(document.querySelector('[aria-current="true"]')).toBeNull();
        expect(document.querySelector(".decision-card-target")).toBeNull();
        expect(scroll).not.toHaveBeenCalled();
        expect(document.querySelector('img[src="x"]')).toBeNull();
        unmount();
      }
    } finally {
      scroll.mockRestore();
    }
  });

  it("shows the Related bar and the ?id= mark over Tailscale", async () => {
    const view = {
      ...decision("cache"),
      related: [
        { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
        { kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" },
      ],
    } satisfies DecisionViewJson;
    routes["GET /api/decisions"] = { decisions: [view], passkey: false, remote: true };
    at("/inbox");
    const { unmount } = render(<App remote />);
    const list = await screen.findByRole("list", { name: "Related to cache" });
    for (const name of ["o/r#1", "o/r#9"]) {
      const a = within(list).getByRole("link", { name });
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    unmount();

    at("/inbox?id=cache");
    render(<App remote />);
    expect((await screen.findByRole("article", { name: "Question cache?" })).getAttribute("aria-current")).toBe("true");
  });
});
