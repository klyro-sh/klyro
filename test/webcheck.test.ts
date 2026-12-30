/**
 * The allowlist rule of `./zuke webcheck` (web/e2e/check.ts): a known issue
 * matches a failure by path, check and exact selector, whatever the theme and
 * width, and an entry that matches nothing in the run is reported as stale.
 * The browser checks themselves are proven by the run's own self-test.
 */
import { describe, expect, it } from "vitest";
import { READ_ONLY_HELPERS } from "../src/runtimes/catalog.js";
import { DRAFT_ID } from "../src/drafts/model.js";
import { GH_LOGIN_COMMAND, GH_LOGIN_COMMAND_NO_VARIABLES } from "../src/github/sign-in.js";
import { oauthRequestSchema } from "../src/web/schemas.js";
import { codeHostViewSchema, runtimesViewSchema } from "../src/web/schemas-admin.js";
import { draftChecksSchema, draftViewSchema } from "../src/web/schemas-drafts.js";
import { readBlocks } from "../src/decisions/decision-text.js";
import type { DecisionsResponse, NowView, SessionsResponse, TrackNamesView } from "../src/web/shared.js";
import { REMOTE_SIGN_IN_RECOVERY, SIGN_IN_RECOVERY } from "../src/web/shared-admin.js";

/** How many commands stand in the lists of a decision's text. */
function commandsInListsOf(text: string): number {
  const inLists = readBlocks(text).flatMap((block) => (block.kind === "list" ? block.items.flatMap((item) => item.blocks) : []));
  return inLists.filter((block) => block.kind === "command").length;
}

interface Failure {
  readonly path: string;
  readonly theme: "light" | "dark";
  readonly width: number;
  readonly check: "page-scroll" | "escapes" | "clipped" | "overlap" | "axe" | "console";
  readonly selector: string;
  readonly detail: string;
}
interface KnownIssue {
  path: string;
  check: Failure["check"];
  selector: string;
  reason: string;
}
interface ListDetailState {
  readonly listShown: boolean;
  readonly listWidth: number;
  readonly open: boolean;
  readonly beside: boolean;
  readonly backShown: boolean;
  readonly closeShown: boolean;
  readonly focus: string;
  readonly chosen: string | null;
}
interface TabBox {
  readonly name: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}
interface CheckModule {
  matchKnownIssues(failures: readonly Failure[], known: readonly KnownIssue[]): { fresh: Failure[]; allowed: number; matched: Set<KnownIssue> };
  staleKnownIssues(known: readonly KnownIssue[], matched: ReadonlySet<KnownIssue>): string[];
  checkedPaths(nav: readonly string[]): string[];
  readonly UNLISTED_VIEWS: readonly string[];
  viewAddress(view: string): string;
  viewOrigin(view: string): string;
  apiAnswer(view: string, method: string, path: string): { status: number; body?: unknown; error?: string };
  movedTabs(before: readonly TabBox[], after: readonly TabBox[]): Array<{ selector: string; detail: string }>;
  listDetailMismatch(state: ListDetailState, wanted: Partial<ListDetailState>): string[];
  sizeProblems(controls: ReadonlyArray<{ kind: string; selector: string; height: number }>, token: string): Array<{ selector: string; detail: string }>;
}

// check.ts imports its siblings with .ts suffixes for Node's type stripping, which
// the root tsconfig does not allow, so it is loaded the way build.ts loads its helpers.
const check = (await import("../web/e2e/check" + ".ts")) as CheckModule;
const { FIXTURES, LONG_REPO, LONG_TITLE } = (await import("../web/e2e/fixtures" + ".ts")) as { FIXTURES: Readonly<Record<string, unknown>>; LONG_REPO: string; LONG_TITLE: string };

interface PhoneModule {
  requestAllowed(allowed: { path: string; body: Record<string, string | number | boolean> } | undefined, method: string, path: string, body: string | null): boolean;
  readonly PHONE_PLACES: ReadonlyArray<{ readonly path: string }>;
  readonly PHONE_ACTIONS: Readonly<Record<string, { readonly none: string } | { readonly place: string; readonly sends?: { readonly path: string; readonly body: Record<string, string | number | boolean> } }>>;
}
const phone = (await import("../web/e2e/phone" + ".ts")) as PhoneModule;

const failure = (over: Partial<Failure> = {}): Failure => ({
  path: "/board",
  theme: "light",
  width: 360,
  check: "page-scroll",
  selector: 'table.table "Sessions"',
  detail: "scrollWidth 592 > clientWidth 360",
  ...over,
});
const entry = (over: Partial<KnownIssue> = {}): KnownIssue => ({
  path: "/board",
  check: "page-scroll",
  selector: 'table.table "Sessions"',
  reason: "the table has no scrolling wrapper",
  ...over,
});

describe("webcheck's known issues", () => {
  it("allows a failure with the same path, check and selector, in every theme and width", () => {
    const known = [entry()];
    const failures = [failure(), failure({ theme: "dark", width: 768 })];
    const result = check.matchKnownIssues(failures, known);
    expect(result.fresh).toEqual([]);
    expect(result.allowed).toBe(2);
    expect([...result.matched]).toEqual(known);
  });

  it("refuses a failure whose path, check or selector differs, even by one character", () => {
    const known = [entry()];
    const failures = [
      failure({ path: "/sessions" }),
      failure({ check: "escapes" }),
      failure({ selector: 'table.table "Session"' }),
    ];
    const result = check.matchKnownIssues(failures, known);
    expect(result.fresh).toEqual(failures);
    expect(result.allowed).toBe(0);
    expect(result.matched.size).toBe(0);
  });

  it("reports an entry that matched nothing as stale, and no entry that matched", () => {
    const used = entry();
    const unused = entry({ path: "/system?tab=improve", check: "escapes", selector: 'table.table "Findings"' });
    const { matched } = check.matchKnownIssues([failure()], [used, unused]);
    expect(check.staleKnownIssues([used, unused], matched)).toEqual(['stale known issue: /system?tab=improve escapes table.table "Findings"']);
  });
});

describe("webcheck's paths", () => {
  it("checks the System page's other tabs, /design, the sign-in screens, the approval page, the empty Inbox, the approval of a draft and the sign-ins to a runtime and to GitHub, which the navigation does not link to", () => {
    expect(check.UNLISTED_VIEWS).toEqual(["/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/design", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"]);
  });

  it("adds each unlisted view after the navigation's views, once", () => {
    expect(check.checkedPaths(["/board", "/inbox"])).toEqual(["/board", "/inbox", "/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/design", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"]);
    expect(check.checkedPaths(["/board", "/design"])).toEqual(["/board", "/design", "/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"]);
  });

  it("opens the approval page's address with a query for /authorize, on localhost", () => {
    expect(check.viewAddress("/authorize")).toMatch(/^\/oauth\/authorize\?.*client_id=/);
    expect(check.viewOrigin("/authorize")).toBe("http://localhost");
  });

  it("opens /board for /signin, /inbox for /signin-tailscale, /inbox-empty and /phone, and every other view at its own name", () => {
    expect(check.viewAddress("/signin")).toBe("/board");
    expect(check.viewAddress("/signin-tailscale")).toBe("/inbox");
    expect(check.viewAddress("/inbox-empty")).toBe("/inbox");
    expect(check.viewAddress("/phone")).toBe("/inbox");
    for (const view of ["/board", "/inbox", "/sessions", "/settings", "/design", "/__webcheck/broken", "/constructor"]) expect(check.viewAddress(view)).toBe(view);
  });
});

describe("webcheck's sign-in to a runtime", () => {
  it("opens the page for a runtime of its own fixtures that is signed out, on localhost", () => {
    const address = new URL(check.viewAddress("/runtime-sign-in"), check.viewOrigin("/runtime-sign-in"));
    expect([address.origin, address.pathname]).toEqual(["http://localhost", "/runtime-sign-in"]);
    const { runtimes } = runtimesViewSchema.parse(check.apiAnswer("/runtime-sign-in", "GET", "/api/admin/runtimes").body);
    expect(runtimes.find((r) => r.id === address.searchParams.get("runtime"))).toMatchObject({ state: "signed-out", signIn: "no" });
    expect(check.apiAnswer("/runtime-sign-in", "GET", "/api/admin/config").body).toMatchObject({ passkey: true });
  });
});

describe("webcheck's sign-in to GitHub", () => {
  const answered = (view: string) => codeHostViewSchema.parse(check.apiAnswer(view, "GET", "/api/admin/code-host").body).signIn;

  it("opens the page signed out with GITHUB_TOKEN set, on localhost", () => {
    expect([check.viewOrigin("/code-host-sign-in"), check.viewAddress("/code-host-sign-in")]).toEqual(["http://localhost", "/code-host-sign-in"]);
    expect(answered("/code-host-sign-in")).toMatchObject({ uses: "GITHUB_TOKEN", sessions: "no", command: GH_LOGIN_COMMAND_NO_VARIABLES });
    expect(check.apiAnswer("/code-host-sign-in", "GET", "/api/admin/config").body).toMatchObject({ passkey: true });
  });

  it("shows Settings signed out", () => {
    expect(answered("/settings")).toMatchObject({ state: "signed-out", command: GH_LOGIN_COMMAND });
  });
});

describe("webcheck's draft", () => {
  it("is one the server could answer, with a field of 8,000 characters without a space, one of many lines, and every kind of check", () => {
    const address = new URL(check.viewAddress("/studio-approve"), "http://localhost");
    const id = address.searchParams.get("draft") ?? "";
    expect([address.pathname, address.searchParams.get("step"), DRAFT_ID.test(id)]).toEqual(["/studio", "approve", true]);
    const { revision } = draftViewSchema.parse(check.apiAnswer("/studio-approve", "GET", `/api/drafts/${id}`).body);
    expect(revision.content.tickets.some((t) => /^\S{8000}$/.test(t.problem))).toBe(true);
    expect(revision.content.background.split("\n").length).toBeGreaterThan(50);
    const checks = draftChecksSchema.parse(check.apiAnswer("/studio-approve", "GET", `/api/drafts/${id}/checks`).body);
    expect([checks.hash === revision.hash, checks.errors.length, checks.notRun.length, checks.warnings.length]).toEqual([true, 1, 1, 1]);
  });
});

describe("webcheck's origins", () => {
  it("opens the Tailscale page's views on the ts.net origin, and every other view on localhost", () => {
    for (const view of ["/signin-tailscale", "/phone", "/tailscale/safety", "/tailscale/roles", "/tailscale/advanced"]) expect(check.viewOrigin(view), view).toBe("https://klyro.tail0000.ts.net");
    for (const view of ["/board", "/inbox", "/inbox-empty", "/design", "/signin", "/__webcheck/broken"]) expect(check.viewOrigin(view), view).toBe("http://localhost");
  });
});

describe("webcheck's API answers", () => {
  it("answers every shared fixture on a view with no fixtures of its own", () => {
    for (const view of ["/sessions", "/design"]) {
      for (const [path, body] of Object.entries(FIXTURES)) expect(check.apiAnswer(view, "GET", path), path).toEqual({ status: 200, body });
    }
    expect(FIXTURES["/api/identity"]).toMatchObject({ signIn: false });
  });

  it("gives the open session its longest lines on the views that check them, and not where the terminal is shot", () => {
    const open = (view: string) => (check.apiAnswer(view, "GET", "/api/sessions").body as SessionsResponse).sessions[0];
    for (const view of ["/tailscale/session-launched", "/tailscale/session-screen", "/phone"]) {
      expect(open(view)?.launchedWith?.model, view).toHaveLength(100);
      expect(open(view)?.helpers?.map((h) => h.helper), view).toEqual(READ_ONLY_HELPERS);
      for (const { runtime } of open(view)?.helpers ?? []) expect(runtime).toHaveLength(32);
    }
    expect(open("/tailscale/session")).not.toHaveProperty("launchedWith");
    expect(open("/tailscale/session")).not.toHaveProperty("helpers");
  });

  it("answers /inbox from the shared fixtures but for decisions of its own: three open, one with commands and one a trust decision, and one answered", () => {
    for (const [path, body] of Object.entries(FIXTURES).filter(([p]) => p !== "/api/decisions")) expect(check.apiAnswer("/inbox", "GET", path), path).toEqual({ status: 200, body });
    const { decisions } = check.apiAnswer("/inbox", "GET", "/api/decisions").body as DecisionsResponse;
    expect(decisions.map((v) => [v.decision.status, v.decision.posted.askFirst])).toEqual([["open", undefined], ["open", undefined], ["answered", undefined], ["open", "trust-folder"]]);
    expect(decisions.map((v) => v.decision.posted.options.map((o) => commandsInListsOf(o.effect)).filter((n) => n > 0))).toEqual([[2], [], [], []]);
  });

  it("answers /inbox-empty from the shared fixtures but for nothing that waits, and five tickets that move on two tracks", () => {
    const own = ["/api/now", "/api/now/waiting", "/api/decisions"];
    for (const [path, body] of Object.entries(FIXTURES).filter(([p]) => !own.includes(p))) expect(check.apiAnswer("/inbox-empty", "GET", path), path).toEqual({ status: 200, body });
    expect(check.apiAnswer("/inbox-empty", "GET", "/api/decisions").body).toMatchObject({ decisions: [] });
    const { tracks, needsYou, sessionsError } = check.apiAnswer("/inbox-empty", "GET", "/api/now").body as NowView;
    expect([needsYou, sessionsError]).toEqual([[], undefined]);
    expect(tracks.map((t) => [t.paused, t.error, t.columns.review.length + t.columns.working.length])).toEqual([[false, undefined, 3], [false, undefined, 2]]);
    const cards = tracks.flatMap((t) => [...t.columns.review, ...t.columns.working]);
    expect([cards.some((c) => c.title === LONG_TITLE), cards.some((c) => c.ref.startsWith(LONG_REPO))]).toEqual([true, true]);
  });

  it("answers /board from the shared fixtures but for its tracks, their names and the merges", () => {
    const own = ["/api/now", "/api/tracks/names", "/api/shipped"];
    for (const [path, body] of Object.entries(FIXTURES).filter(([p]) => !own.includes(p))) expect(check.apiAnswer("/board", "GET", path), path).toEqual({ status: 200, body });
    const { tracks, needsYou } = check.apiAnswer("/board", "GET", "/api/now").body as NowView;
    expect(tracks.map((t) => [t.fresh, t.error !== undefined, Object.values(t.columns).flat().length > 0])).toEqual([[true, false, true], [false, true, false], [false, false, true], [true, false, false], [true, false, true]]);
    expect(tracks.map((t) => t.paused)).toEqual([false, false, true, false, false]);
    const { names } = check.apiAnswer("/board", "GET", "/api/tracks/names").body as TrackNamesView;
    expect(tracks.filter((t) => !names.some((n) => n.ref === t.ref))).toEqual([]);
    expect(tracks[0]?.columns.working.length).toBeGreaterThan(5);
    expect(tracks[0]?.columns.ready.some((c) => c.blocked)).toBe(true);
    expect(tracks[0]?.columns.held.map((c) => needsYou.some((n) => n.ticket === c.ref))).toEqual([true, false, false, false]);
    expect(tracks[0]?.columns.held.map((c) => [c.readyPull === true, c.blockers !== undefined])).toEqual([[false, false], [false, false], [true, false], [false, true]]);
  });

  it("answers only /api/identity on /signin: signed out, no passkey, with the server's own texts", () => {
    expect(check.apiAnswer("/signin", "GET", "/api/identity")).toEqual({
      status: 200,
      body: { signIn: true, signedIn: false, passkey: false, recovery: SIGN_IN_RECOVERY },
    });
    for (const path of Object.keys(FIXTURES).filter((p) => p !== "/api/identity")) {
      const { status, error } = check.apiAnswer("/signin", "GET", path);
      expect(status, path).toBe(404);
      expect(error, path).toContain(`no fixture for GET ${path}`);
    }
  });

  it("answers only /api/identity on /signin-tailscale: signed out, some passkey registered, with the server's own texts", () => {
    expect(check.apiAnswer("/signin-tailscale", "GET", "/api/identity")).toEqual({
      status: 200,
      body: { signIn: true, signedIn: false, passkey: true, recovery: REMOTE_SIGN_IN_RECOVERY },
    });
    for (const path of [...Object.keys(FIXTURES).filter((p) => p !== "/api/identity"), "/api/events"]) {
      expect(check.apiAnswer("/signin-tailscale", "GET", path), path).toMatchObject({ status: 404, error: expect.stringContaining(`no fixture for GET ${path}`) });
    }
  });

  it("answers only /api/identity and the request on /authorize: signed in, a new client with the longest name and address", () => {
    expect(check.apiAnswer("/authorize", "GET", "/api/identity")).toMatchObject({ status: 200, body: { signIn: true, signedIn: true } });
    const { status, body, error } = check.apiAnswer("/authorize", "POST", "/api/oauth/request");
    const shown = oauthRequestSchema.parse(body);
    expect([status, error]).toEqual([200, undefined]);
    expect([shown.client.name?.length, shown.redirectUri.length, shown.client.redirectUris.length]).toEqual([480, 500, 2]);
    expect(`${shown.client.name}${shown.redirectUri}`).not.toMatch(/\s/);
    expect(new URL(shown.redirectUri).host).toBe(shown.redirectHost);
    expect(shown).toMatchObject({ loopback: true, scopes: ["read", "records"], needsSignature: true, client: { scopes: [] } });
    for (const path of [...Object.keys(FIXTURES).filter((p) => p !== "/api/identity"), "/api/events", "/api/oauth/request"]) {
      expect(check.apiAnswer("/authorize", "GET", path), path).toMatchObject({ status: 404, error: expect.stringContaining(`no fixture for GET ${path}`) });
    }
    for (const path of ["/api/identity", "/api/oauth/challenge", "/api/oauth/answer"]) {
      expect(check.apiAnswer("/authorize", "POST", path), path).toMatchObject({ status: 405, error: `unexpected POST ${path}` });
    }
    for (const view of ["/board", "/signin"]) expect(check.apiAnswer(view, "POST", "/api/oauth/request"), view).toMatchObject({ status: 405 });
    expect(check.apiAnswer("/authorize", "PUT", "/api/oauth/request")).toMatchObject({ status: 405 });
  });

  it("answers the event stream with 204, but fails the run for it on /signin", () => {
    expect(check.apiAnswer("/board", "GET", "/api/events")).toEqual({ status: 204 });
    expect(check.apiAnswer("/design", "GET", "/api/events")).toEqual({ status: 204 });
    expect(check.apiAnswer("/signin", "GET", "/api/events")).toMatchObject({ status: 404, error: expect.stringContaining("no fixture for GET /api/events") });
  });

  it("fails the run for a path no table has, and for any request that is not a GET", () => {
    for (const view of ["/board", "/signin"]) {
      expect(check.apiAnswer(view, "GET", "/api/nope")).toMatchObject({ status: 404, error: expect.stringContaining("no fixture for GET /api/nope") });
      expect(check.apiAnswer(view, "POST", "/api/identity")).toMatchObject({ status: 405, error: "unexpected POST /api/identity" });
    }
  });
});

describe("webcheck's run on a phone", () => {
  const body = (path: string) => check.apiAnswer("/phone", "GET", path).body;

  it("answers as the Tailscale page with every view on, with the decisions of /inbox and one that needs no signature", () => {
    const decisions = body("/api/decisions") as DecisionsResponse;
    expect([decisions.remote, decisions.full]).toEqual([true, true]);
    const inbox = (check.apiAnswer("/inbox", "GET", "/api/decisions").body as DecisionsResponse).decisions;
    expect(decisions.decisions.slice(0, -1)).toEqual(inbox);
    expect(decisions.decisions.at(-1)).toMatchObject({ needsSignature: false, decision: { status: "open" } });
  });

  it("has what the shared answers do not show: a finished update, a fix that opens a page, a finished job and a finding with links", () => {
    expect(body("/api/updates")).toMatchObject({ update: { state: "succeeded" } });
    const { checks } = body("/api/health") as { checks: Array<{ fixes?: Array<{ kind: string }> }> };
    expect(checks.some((c) => c.fixes?.some((f) => f.kind === "page"))).toBe(true);
    expect(body("/api/health/jobs")).toHaveProperty("run");
    const { findings } = body("/api/improve") as { findings: Array<{ related?: unknown[] }> };
    expect(findings[0]?.related?.length).toBeGreaterThan(0);
  });

  it("is signed in, with two devices, one of them with a long label", () => {
    expect(body("/api/identity")).toMatchObject({ signIn: true, signedIn: true });
    const { devices } = body("/api/admin/devices") as { devices: Array<{ label: string }> };
    expect(devices.map((d) => d.label)).toEqual([LONG_TITLE, "Phone"]);
  });

  it("answers nothing that is sent but the three previews, and is no view of its own", () => {
    for (const path of ["/api/actions", "/api/sessions/stop", "/api/tickets/claim", "/api/away"]) expect(check.apiAnswer("/phone", "POST", path), path).toMatchObject({ status: 405, error: `unexpected POST ${path}` });
    for (const path of ["/api/jobs/runner", "/api/jobs/clerk", "/api/sessions/peek"]) {
      expect(check.apiAnswer("/phone", "POST", path).error, path).toBeUndefined();
      expect(check.apiAnswer("/board", "POST", path).error, path).toBeDefined();
    }
    expect(check.checkedPaths([])).not.toContain("/phone");
  });
});

describe("webcheck's actions on a phone", () => {
  const peek = { path: "/api/jobs/runner", body: { peek: true } };
  const allowed = (body: string | null, { method = "POST", path = peek.path } = {}) => phone.requestAllowed(peek, method, path, body);

  it("lets a preview through by its path and its whole body", () => {
    expect(allowed('{"peek":true}')).toBe(true);
  });

  it("refuses the real run, which has the same path, and any other body", () => {
    for (const body of ['{"peek":false}', '{"peek":"true"}', '{"peek":true,"force":true}', "{}", "[true]", "null", "peek", "", null]) expect(allowed(body), String(body)).toBe(false);
  });

  it("refuses another path, another method, and everything while nothing is allowed", () => {
    expect(allowed('{"peek":true}', { path: "/api/jobs/clerk" })).toBe(false);
    expect(allowed('{"peek":true}', { path: "/api/jobs/runner?now=1" })).toBe(false);
    expect(allowed('{"peek":true}', { method: "PUT" })).toBe(false);
    expect(phone.requestAllowed(undefined, "POST", peek.path, '{"peek":true}')).toBe(false);
  });

  it("opens every action but the one to copy and the one no link leads to, each at a place of the run, and only previews may be sent", () => {
    const places = phone.PHONE_PLACES.map((p) => p.path);
    const sends: Record<string, unknown> = {};
    const without: string[] = [];
    for (const [kind, action] of Object.entries(phone.PHONE_ACTIONS)) {
      if ("none" in action) {
        without.push(kind);
        continue;
      }
      expect(places, kind).toContain(action.place);
      if (action.sends !== undefined) sends[kind] = [action.sends.path, Object.keys(action.sends.body), action.sends.body.peek ?? action.sends.body.dryRun];
    }
    expect(without.sort()).toEqual(["draft-return", "session-attach"]);
    expect(sends).toEqual({
      "session-choose": ["/api/sessions/peek", ["session", "lines"], undefined],
      "session-peek": ["/api/sessions/peek", ["session", "lines"], undefined],
      runner: ["/api/jobs/runner", ["peek"], true],
      clerk: ["/api/jobs/clerk", ["dryRun"], true],
    });
  });
});

describe("webcheck's Access with no passkey", () => {
  const view = "/settings/access-no-passkey";

  it("opens Access on localhost, where every answer says there is no passkey and the route is not in place", () => {
    expect([check.viewOrigin(view), check.viewAddress(view)]).toEqual(["http://localhost", "/settings?section=access"]);
    const body = (path: string) => check.apiAnswer(view, "GET", path).body;
    expect(body("/api/admin/config")).toMatchObject({ passkey: false });
    expect(body("/api/admin/remote")).toMatchObject({ enabled: true, passkey: { registered: false }, route: { ok: false } });
    expect(body("/api/identity")).toMatchObject({ passkey: false });
    expect(check.checkedPaths([])).not.toContain(view);
  });
});

describe("webcheck's Access of a signed-in browser", () => {
  const view = "/settings/access-signed-in";

  it("opens Access on localhost, with an app client that has a key, one without, and a key without a client", () => {
    expect([check.viewOrigin(view), check.viewAddress(view)]).toEqual(["http://localhost", "/settings?section=access"]);
    expect(check.apiAnswer(view, "GET", "/api/identity").body).toMatchObject({ signIn: true, signedIn: true });
    const { clients, keys } = check.apiAnswer(view, "GET", "/api/admin/devices").body as { clients: Array<{ id: string; kind: string }>; keys: Array<{ client: string; label: string }> };
    const has = (id: string) => keys.some((k) => k.client === id);
    expect(clients.filter((c) => c.kind === "app").map((c) => has(c.id))).toEqual([true, false]);
    expect(keys.filter((k) => !clients.some((c) => c.id === k.client))).toHaveLength(1);
    expect(Math.max(...keys.map((k) => k.label.length))).toBe(80);
    expect(check.checkedPaths([])).not.toContain(view);
  });
});

describe("webcheck's control heights", () => {
  const control = (kind: string, height: number) => ({ kind, selector: `.${kind}`, height });

  it("wants buttons and fields as high as the page's --control-height", () => {
    const controls = [control("button", 40), control("field", 46), control("field", 39.9)];
    expect(check.sizeProblems(controls, "40px")).toEqual([{ selector: ".field", detail: "field is 39.9px high, under 40px" }]);
    expect(check.sizeProblems(controls, "46px").map((p) => p.detail)).toEqual(["button is 40px high, under 46px", "field is 39.9px high, under 46px"]);
  });

  it("holds a link row to --control-height, as a button is", () => {
    expect(check.sizeProblems([control("link-row", 40)], "40px")).toEqual([]);
    expect(check.sizeProblems([control("link-row", 40)], "46px")).toEqual([{ selector: ".link-row", detail: "link-row is 40px high, under 46px" }]);
  });

  it("fails a page whose --control-height is missing or no height in px", () => {
    for (const token of ["", "0px", "2.5rem", "40"]) {
      expect(check.sizeProblems([control("button", 40)], token)).toEqual([{ selector: ":root", detail: `--control-height is "${token}", not a height in px` }]);
    }
  });

  it("keeps every other control within 2px of its height before", () => {
    const kept = [control("small-button", 27.25), control("icon-button", 22.5), control("icon-button-sm", 18.75), control("toggle", 19.58), control("checkbox", 13), control("radio", 13)];
    expect(check.sizeProblems(kept, "46px")).toEqual([]);
    const grown = kept.map((c) => ({ ...c, height: 46 }));
    expect(check.sizeProblems(grown, "46px")).toHaveLength(kept.length);
  });
});

describe("webcheck's list-detail", () => {
  const state: ListDetailState = { listShown: true, listWidth: 300, open: true, beside: true, backShown: false, closeShown: true, focus: "row 2", chosen: "a" };

  it("says nothing about a demo that is as wanted, or about what a step leaves open", () => {
    expect(check.listDetailMismatch(state, state)).toEqual([]);
    expect(check.listDetailMismatch(state, {})).toEqual([]);
  });

  it("names each difference, either way", () => {
    expect(check.listDetailMismatch(state, { open: false, listShown: false, beside: false, backShown: true, closeShown: false, focus: "Back", chosen: null })).toEqual([
      "the item is still open",
      "the list still shows",
      "the item is beside the list",
      "Back does not show",
      "Close shows",
      "the focus is not on Back but on row 2",
      "design-item in the address is a, not missing",
    ]);
    const other: ListDetailState = { ...state, open: false, listShown: false, beside: false, backShown: true, closeShown: false, chosen: null };
    expect(check.listDetailMismatch(other, { open: true, listShown: true, beside: true, backShown: false, closeShown: true, chosen: "a" })).toEqual([
      "no item is open",
      "the list is hidden",
      "the item is not beside the list",
      "Back shows",
      "Close does not show",
      "design-item in the address is missing, not a",
    ]);
  });
});

describe("webcheck's tabs", () => {
  const tab = (name: string, left: number, top = 100, width = 80): TabBox => ({ name, left, top, width });
  const before = [tab("Health", 0), tab("Updates", 86)];

  it("pass tabs that stay within 1px, and name each that moved, sank or grew", () => {
    expect(check.movedTabs(before, [tab("Health", 1), tab("Updates", 85, 101, 81)])).toEqual([]);
    expect(check.movedTabs(before, [tab("Health", 0, 100, 82), tab("Updates", 88, 98)])).toEqual([
      { selector: 'tab "Health"', detail: "moved: width 82px, not 80px" },
      { selector: 'tab "Updates"', detail: "moved: left 88px, not 86px" },
      { selector: 'tab "Updates"', detail: "moved: top 98px, not 100px" },
    ]);
  });

  it("name a tab that is gone", () => {
    expect(check.movedTabs(before, before.slice(1))).toEqual([{ selector: "tabs", detail: "moved: 1 tabs, not the 2 of before" }]);
  });
});
