/**
 * `./zuke webcheck`: opens every view the navigation links to, the System page's other tabs, `/design` and
 * the sign-in screens (`/signin` and, on the Tailscale page, `/signin-tailscale`, names only this check knows, as are
 * `/authorize`, the page that approves an OAuth client, `/inbox-empty`, the Inbox with nothing waiting, and `/studio-approve`, the approval of a draft) of the built web app in the installed Google Chrome, in both themes at 360,
 * 768 and 1280px, and fails on a page that scrolls sideways, an element that
 * escapes the page or is clipped, interactive elements that overlap, an axe
 * WCAG A/AA violation (colour contrast included), or an error the page logs.
 * It also fails on what the look sets that only a browser can tell
 * (`lookProblems`): the sidebar and the phone's bar, the font, control heights, the tabs, the
 * underline of a link in a text, how a list and its open item share the
 * screen, and the layout in the fallback font. Then it checks the Memory page
 * with its form and every Details open (`memoryOpenProblems`), the Board with a ticket open (`boardOpenProblems`) and with the longest reason of a hold (`longHoldProblems`), with the long question of a worker (`longQuestionProblems`) and during a search (`boardSearchProblems`), Shipped with an
 * item open on a phone (`shippedOpenProblems`), the Inbox with a decision and with an item open on one (`inboxOpenProblems`, `inboxItemProblems`), with the item open that a release is due (`releaseOpenProblems`), with a decision that has commands and links (`inboxCommandsProblems`), with the summary of "Check now" open (`checkNowProblems`) and with nothing waiting (`inboxEmptyProblems`), a session opened over Tailscale
 * (`sessionOpenProblems`), the list of the sessions with its tracks (`sessionListProblems`), the frame of its terminal (`terminalFrameProblems`) and the dialog that sends it a message (`actionDialogProblems`), the Inbox item about an edit of an approved section with its dialog (`sectionEditProblems`), the System page's Improve tab with every `details` open
 * on a phone (`improveOpenProblems`), Health's links to settings on one (`healthLinkProblems`), its automatic fixes with every row open (`healthFixesProblems`), a download from its SBOMs tab (`sbomDownloadProblems`), and a helper agent's runtime at its own address
 * (`helperRuntimeProblems`), where it fails when the select does not show or the
 * page fails a check above, General on a phone and with two unsaved changes, Access with everything open, and the other tabs of Settings (`settingsSectionProblems`), and Safety with the form that adds a runtime filled
 * in on a phone (`runtimeFormProblems`), the list of a dropdown open on three pages (`selectOpenProblems`), and that each view uses the whole width of a wide window (`wideProblems`). Last, it opens some sections
 * of Settings as a phone over Tailscale does (`tailscaleProblems`), and fails
 * when one scrolls sideways, and goes through the whole portal by touch as the
 * owner does on a phone (`phoneProblems`, phone.ts).
 *
 * No port is bound: every http://localhost request is answered in-process
 * through `context.route` (the Tailscale pages at an https origin of their own), with dist/ui's files under the server's own
 * headers and the API from fixtures.ts. Before the views, a self-test page
 * (broken.html) proves that each check fires.
 *
 * On Linux in GitHub Actions it also shoots each view of SHOT_PATHS, and the open
 * session of TERMINAL_SHOTS, and compares each with its baseline in web/e2e/screenshots/ (screenshots.ts).
 *
 * Node runs this file with type stripping, so relative imports use `.ts`.
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import axeCore from "axe-core";
import { type Browser, type BrowserContext, chromium, type Locator, type Page, type Route, type WebSocketRoute } from "playwright-core";
import { z } from "zod";
import { MIN_COLS } from "../src/views/terminal/min-cols.ts";
import { decodePng } from "./png.ts";
import { chooseOption, intoSight } from "./select.ts";
import {
  AUTHORIZE_FIXTURES,
  AUTHORIZE_QUERY,
  CLOCK,
  CODE_HOST_SIGN_IN_FIXTURES,
  COMMANDS_QUESTION,
  DRAFT_ID,
  FIXTURES,
  BOARD_FIXTURES,
  ENVIRONMENTS_COMMAND_FIXTURES,
  ENVIRONMENTS_FIXTURES,
  INBOX_EMPTY_FIXTURES,
  INBOX_FIXTURES,
  LONG_HOLD_FIXTURES,
  LONG_HOLD_TICKET,
  LONG_QUESTION,
  LONG_QUESTION_FIXTURES,
  LONG_QUESTION_STATE,
  LONG_QUESTION_TICKET,
  WIDE_COMMAND,
  LONG_REPO,
  NO_PASSKEY_FIXTURES,
  SIGNED_IN_FIXTURES,
  OPEN_SESSION,
  PHONE_FIXTURES,
  SIGN_IN_FIXTURES,
  sessionScreen,
  RUNTIME_SIGN_IN_FIXTURES,
  SBOM_DOCUMENT,
  SIGN_IN_RUNTIME,
  STUDIO_FIXTURES,
  TAILSCALE_FIXTURES,
  TAILSCALE_LAUNCHED_FIXTURES,
  TAILSCALE_READ_FIXTURES,
  TAILSCALE_SIGN_IN_FIXTURES,
  TRACK,
  SECTION_EDIT,
} from "./fixtures.ts";
import {
  axeCheck,
  clipped,
  closedFieldProblems,
  type ControlHeight,
  controlBeside,
  controlHeights,
  controlHeightToken,
  dialogProblems,
  escapes,
  boardButtonText,
  boardCards,
  boardColumns,
  boardHeadSpace,
  boardInside,
  boardPanelTop,
  boardStages,
  boardTools,
  cardStateLines,
  FILLED,
  findingButtons,
  hiddenRevision,
  fontMissing,
  HELD,
  type HeldSelector,
  textLinkUnderline,
  type ListDetailState,
  listDetailState,
  lowTargets,
  navigationProblems,
  openListProblems,
  overlap,
  pageScroll,
  panelHolds,
  saveBarProblems,
  sessionHeadLine,
  openRow,
  type Problem,
  rowUnderHeading,
  sessionHeadings,
  smallFieldText,
  stuckHeading,
  stuckSideways,
  terminalCutOff,
  terminalFrame,
  terminalSpace,
  type TabBox,
  tabBoxes,
  tabProblems,
  blockGaps,
  trackBlocks,
  trackToolsLine,
  viewWidth,
} from "./page-checks.ts";
import { BROKEN_ACTIONS, BROKEN_PLACES, BROKEN_STEPS, type BrokenAction, OPENED_ACTIONS, PHONE_HEIGHT, PHONE_PLACES, PHONE_VIEW, PHONE_WIDTH, phoneRun, type PhoneTools, RELEASE_ITEM, strayProblems, THUMB } from "./phone.ts";
import {
  allShots,
  appendSummary,
  baselineError,
  comparePng,
  fullPageShot,
  OUT_DIR,
  outFiles,
  type Outcome,
  SHOT_MASK,
  SHOT_PATHS,
  SHOTS_DIR,
  type ShotResult,
  screenshotsCompared,
  shotListProblems,
  shotName,
  stableShot,
  staleShots,
  strayPixels,
  summaryMarkdown,
  TERMINAL_SHOT_WIDTH,
  TERMINAL_SHOTS,
  THEMES,
  type Theme,
  VIEWPORT_HEIGHT,
  WIDTHS,
} from "./screenshots.ts";

const ROOT = new URL("../../", import.meta.url);
const UI_DIR = fileURLToPath(new URL("dist/ui/", ROOT));
const E2E_DIR = fileURLToPath(new URL("./", import.meta.url));
const ORIGIN = "http://localhost";
/** Not loopback, which is all the page goes by to know that it is the Tailscale page. */
const TAILSCALE_ORIGIN = "https://klyro.tail0000.ts.net";

const HEIGHT = VIEWPORT_HEIGHT;
/** The width at which `session-open` alone also opens the session: its title and all its buttons fit on one line there. */
const ONE_LINE_WIDTH = 1440;

const CHECKS = ["page-scroll", "escapes", "clipped", "overlap", "axe", "console"] as const;
type CheckName = (typeof CHECKS)[number];

export interface Failure {
  readonly path: string;
  readonly theme: Theme;
  readonly width: number;
  readonly check: CheckName;
  readonly selector: string;
  readonly detail: string;
}

const KnownIssues = z.array(
  z.strictObject({
    path: z.string().startsWith("/"),
    check: z.enum(CHECKS),
    selector: z.string().min(1),
    reason: z.string().min(1),
  }),
);
export type KnownIssue = z.infer<typeof KnownIssues>[number];

/**
 * Sorts one page's failures against the allowlist: an entry matches a failure
 * with the same path, check and exact selector, whatever the theme and width.
 * Returns the failures no entry matches, how many it allowed, and the entries
 * that matched.
 */
export function matchKnownIssues(
  failures: readonly Failure[],
  known: readonly KnownIssue[],
): { fresh: Failure[]; allowed: number; matched: Set<KnownIssue> } {
  const fresh: Failure[] = [];
  const matched = new Set<KnownIssue>();
  for (const f of failures) {
    const entry = known.find((k) => k.path === f.path && k.check === f.check && k.selector === f.selector);
    if (entry === undefined) fresh.push(f);
    else matched.add(entry);
  }
  return { fresh, allowed: failures.length - fresh.length, matched };
}

/** One `stale known issue` line per entry that matched nothing in the run. */
export function staleKnownIssues(known: readonly KnownIssue[], matched: ReadonlySet<KnownIssue>): string[] {
  return known.filter((k) => !matched.has(k)).map((k) => `stale known issue: ${k.path} ${k.check} ${k.selector}`);
}

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

const SELF_TEST: Readonly<Record<string, string>> = {
  "/__webcheck/broken": "broken.html",
  "/__webcheck/broken.css": "broken.css",
  "/__webcheck/broken.js": "broken.js",
};

/**
 * What check.ts uses of the compiled server. It is typed here, not as
 * `typeof import("../../src/web/server.js")`: that would type-check all of
 * src/ under this folder's erasableSyntaxOnly, which src/'s parameter
 * properties fail. `loadServer` checks the shape at run time instead.
 */
interface ServerModule {
  readonly SECURITY_HEADERS: Record<string, string>;
  readonly pagePolicy: (path: string) => string | undefined;
  readonly APP_ROUTES: ReadonlySet<string>;
}

/** The compiled server, loaded as build.ts loads its helpers, for the headers it sends and the routes it serves. */
async function loadServer(): Promise<ServerModule> {
  const mod = (await import("../../dist/web/server" + ".js")) as Partial<ServerModule>;
  if (typeof mod.SECURITY_HEADERS !== "object" || typeof mod.pagePolicy !== "function" || !(mod.APP_ROUTES instanceof Set)) {
    throw new Error("webcheck: dist/web/server.js no longer exports SECURITY_HEADERS, pagePolicy and APP_ROUTES; update web/e2e/check.ts");
  }
  return mod as ServerModule;
}

/** Set first thing in main, so a load failure is reported like any other error. */
let server: ServerModule;

/** Problems with the run itself: an API request with no fixture, or one the views should never send. */
const runErrors: string[] = [];

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function fulfilFile(route: Route, file: string, type: string, headers: Record<string, string>): Promise<void> {
  try {
    await route.fulfill({ status: 200, headers: { ...headers, "Content-Type": type }, body: await readFile(file) });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await route.fulfill({ status: 404, headers: { ...server.SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" }, body: '{"error":"not found"}' });
  }
}

/** Access on the localhost page of a Mac with no passkey. */
const NO_PASSKEY_VIEW = "/settings/access-no-passkey";
/** Access on the localhost page of a signed-in browser, which alone lists the devices, the clients and the app's signing keys. */
const SIGNED_IN_VIEW = "/settings/access-signed-in";

/** The Board with the longest reason a hold can have. */
const LONG_HOLD_VIEW = "/board-long-hold";
/** The Board with a worker that waits on its manager with a long question. */
const LONG_QUESTION_VIEW = "/board-long-question";

/** The address a view opens, where the view's name is not an address of the app. */
const VIEW_ADDRESSES: Readonly<Record<string, string>> = {
  "/signin": "/board",
  "/signin-tailscale": "/inbox",
  "/authorize": `/oauth/authorize?${AUTHORIZE_QUERY}`,
  "/settings/safety": "/settings?section=safety",
  [NO_PASSKEY_VIEW]: "/settings?section=access",
  [SIGNED_IN_VIEW]: "/settings?section=access",
  "/tailscale/safety": "/settings?section=safety",
  "/tailscale/roles": "/settings?section=roles",
  "/tailscale/advanced": "/settings?section=advanced",
  "/tailscale/session": `/sessions?session=${OPEN_SESSION}`,
  "/tailscale/session-launched": `/sessions?session=${OPEN_SESSION}`,
  "/tailscale/session-screen": `/sessions?session=${OPEN_SESSION}`,
  "/tailscale/access": "/settings?section=access",
  "/inbox-empty": "/inbox",
  [LONG_HOLD_VIEW]: "/board",
  [LONG_QUESTION_VIEW]: "/board",
  "/environments-open": "/environments",
  "/environments-command-open": "/environments",
  "/studio-approve": `/studio?draft=${DRAFT_ID}&step=approve`,
  "/runtime-sign-in": `/runtime-sign-in?runtime=${SIGN_IN_RUNTIME}`,
  [PHONE_VIEW]: "/inbox",
};
/** The session `session-open` opens over Tailscale, by whether `remote.full` is on: its live terminal, or its read-only screen. `launched` is `full` with the longest lines its header can have. */
const SESSION_VIEWS = { full: "/tailscale/session", launched: "/tailscale/session-launched", read: "/tailscale/session-screen" } as const;
/** The sections of Settings checked as the Tailscale page. */
const TAILSCALE_VIEWS = ["/tailscale/safety", "/tailscale/roles", "/tailscale/advanced", "/tailscale/access"] as const;

/** What a section shows only as the Tailscale page, where that is not the line of a row that stays on the Mac: General's part Config file says where the file is. */
const TAILSCALE_TEXT: Readonly<Record<string, string>> = { "/tailscale/advanced": "What the config file holds, on Klyro's Mac." };

/** The address `view` opens: its own name, unless VIEW_ADDRESSES has another. */
export function viewAddress(view: string): string {
  return Object.hasOwn(VIEW_ADDRESSES, view) ? (VIEW_ADDRESSES[view] ?? view) : view;
}

/** The origin `view` opens on: the Tailscale page's own, or the localhost page's. */
export function viewOrigin(view: string): string {
  return view === "/signin-tailscale" || view === PHONE_VIEW || (TAILSCALE_VIEWS as readonly string[]).includes(view) ? TAILSCALE_ORIGIN : ORIGIN;
}

/** What a view must show before it is checked and shot: its buttons are off for a moment after they appear. */
const VIEW_READY: Readonly<Record<string, string>> = {
  "/authorize": ".authorize-buttons .k-button-primary:enabled",
  "/studio-approve": ".studio-actions .k-button-primary:enabled",
  "/runtime-sign-in": ".runtime-sign-in .k-button-primary:enabled",
  "/code-host-sign-in": ".sign-in-page .k-button-primary:enabled",
};

/** The views with a bar that sticks at every width, not only on a phone. */
const STICKY_BAR_VIEWS: ReadonlySet<string> = new Set(["/studio-approve"]);

/** The views with fixtures of their own, which replace the shared ones: any other API request there fails the run. A key is a GET's path, or "POST " and a path. */
const VIEW_FIXTURES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "/inbox": INBOX_FIXTURES,
  "/board": BOARD_FIXTURES,
  [LONG_HOLD_VIEW]: LONG_HOLD_FIXTURES,
  [LONG_QUESTION_VIEW]: LONG_QUESTION_FIXTURES,
  "/signin": SIGN_IN_FIXTURES,
  "/signin-tailscale": TAILSCALE_SIGN_IN_FIXTURES,
  "/authorize": AUTHORIZE_FIXTURES,
  "/inbox-empty": INBOX_EMPTY_FIXTURES,
  "/environments-open": ENVIRONMENTS_FIXTURES,
  "/environments-command-open": ENVIRONMENTS_COMMAND_FIXTURES,
  "/studio-approve": STUDIO_FIXTURES,
  "/runtime-sign-in": RUNTIME_SIGN_IN_FIXTURES,
  "/code-host-sign-in": CODE_HOST_SIGN_IN_FIXTURES,
  [PHONE_VIEW]: PHONE_FIXTURES,
  [NO_PASSKEY_VIEW]: NO_PASSKEY_FIXTURES,
  [SIGNED_IN_VIEW]: SIGNED_IN_FIXTURES,
  ...Object.fromEntries(TAILSCALE_VIEWS.map((view) => [view, TAILSCALE_FIXTURES])),
  [SESSION_VIEWS.full]: TAILSCALE_FIXTURES,
  [SESSION_VIEWS.launched]: TAILSCALE_LAUNCHED_FIXTURES,
  [SESSION_VIEWS.read]: TAILSCALE_READ_FIXTURES,
};

/** How the check answers one API request: `body` is absent on a 204, and `error` is a problem of the run. */
export interface ApiAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly error?: string;
}

/** Answers an API request of `view` from its own fixtures, or from the shared ones. The event stream is a 204, but on the sign-in screens and the approval page, which must not open it. */
export function apiAnswer(view: string, method: string, path: string): ApiAnswer {
  const own = Object.hasOwn(VIEW_FIXTURES, view) ? VIEW_FIXTURES[view] : undefined;
  const noStream = own === SIGN_IN_FIXTURES || own === TAILSCALE_SIGN_IN_FIXTURES || own === AUTHORIZE_FIXTURES;
  if (!noStream && path === "/api/events") return { status: 204 };
  if (method === "POST" && own !== undefined && Object.hasOwn(own, `POST ${path}`)) return { status: 200, body: own[`POST ${path}`] };
  if (method !== "GET") return { status: 405, body: { error: "webcheck sends no fixture for this" }, error: `unexpected ${method} ${path}` };
  const fixtures = own ?? FIXTURES;
  if (Object.hasOwn(fixtures, path)) return { status: 200, body: fixtures[path] };
  const hint = own === undefined ? "add one to web/e2e/fixtures.ts" : `${view} may ask only for ${Object.keys(own).join(", ")}`;
  return { status: 404, body: { error: "no fixture" }, error: `no fixture for GET ${path}; ${hint}` };
}

/** Answers one request of `view` as the local server would, from dist/ui, the self-test files and the fixtures; `page` names the page in an error. */
async function answer(route: Route, view: string, page: string): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const path = url.pathname;
  const json = (status: number, body: unknown) =>
    route.fulfill({ status, headers: { ...server.SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });

  if (path.startsWith("/api/")) {
    const { status, body, error } = apiAnswer(view, request.method(), path);
    if (error !== undefined) runErrors.push(`webcheck: ${error} (on ${page})`);
    return body === undefined ? route.fulfill({ status, headers: server.SECURITY_HEADERS }) : json(status, body);
  }
  const selfTest = SELF_TEST[path];
  if (selfTest !== undefined) {
    return fulfilFile(route, `${E2E_DIR}${selfTest}`, TYPES[extname(selfTest) || ".html"] ?? "text/html; charset=utf-8", server.SECURITY_HEADERS);
  }
  if (request.method() === "GET" && server.APP_ROUTES.has(path)) {
    // A page with a terminal gets the looser style policy (server.ts), but not where Sessions shows the read-only screen (remote.ts).
    const policy = view === SESSION_VIEWS.read ? undefined : server.pagePolicy(path);
    const headers = policy === undefined ? server.SECURITY_HEADERS : { ...server.SECURITY_HEADERS, "Content-Security-Policy": policy };
    return fulfilFile(route, `${UI_DIR}index.html`, "text/html; charset=utf-8", headers);
  }
  // serveApp's file pattern: a name in dist/ui or dist/ui/assets, never a path outside it.
  const match = /^\/(assets\/)?([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/.exec(path);
  const type = match === null ? undefined : TYPES[extname(match[2] ?? "")];
  if (request.method() === "GET" && match !== null && type !== undefined) {
    return fulfilFile(route, `${UI_DIR}${match[1] ?? ""}${match[2] ?? ""}`, type, server.SECURITY_HEADERS);
  }
  return json(404, { error: "not found" });
}

async function launch(): Promise<Browser> {
  const channel = process.env.WEBCHECK_CHROME_CHANNEL ?? "chrome";
  try {
    return await chromium.launch({ channel });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/is not found|Executable doesn't exist|not found at/i.test(message)) {
      throw new Error("webcheck: Google Chrome not found; install it to run ./zuke webcheck");
    }
    throw error;
  }
}

async function open(browser: Browser, theme: Theme, width: number, { height = HEIGHT, touch = false }: { height?: number; touch?: boolean } = {}): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  // A fixed locale and time zone, so dates the views format, and selectors that quote them, match on any machine.
  const context = await browser.newContext({ colorScheme: theme, reducedMotion: "reduce", viewport: { width, height }, hasTouch: touch, locale: "en-US", timezoneId: "UTC" });
  // A fixed clock, so relative times such as "5 min ago" read the same on every run.
  await context.clock.setFixedTime(CLOCK);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console.error: ${message.text()}`);
  });
  return { context, page, errors };
}

/** Waits for fonts and two frames, so layout has settled before a check reads it. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

/**
 * Scrolls a phone's page to its end, where the bar stands at its own place, below the view. Above that end it covers
 * part of the view, as a sticky bar does, so `overlap` would report what is only scrolled under it. `always` for a view with a sticky bar at every width.
 */
async function toEnd(page: Page, width: number, always = false): Promise<void> {
  if (width > 720 && !always) return;
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await settle(page);
}

/** Loads the address of the view `path`, waits for it to settle, runs `afterSettle` (the screenshot) before anything moves or reads the page, and runs every check. */
async function checkPage(
  browser: Browser,
  path: string,
  theme: Theme,
  width: number,
  afterSettle?: (page: Page) => Promise<void>,
): Promise<Failure[]> {
  const { context, page, errors } = await open(browser, theme, width);
  try {
    const label = `${path} ${theme} ${width}`;
    await context.route(`${viewOrigin(path)}/**`, (route) => answer(route, path, label));
    await page.goto(`${viewOrigin(path)}${viewAddress(path)}`, { waitUntil: "networkidle" });
    const ready = Object.hasOwn(VIEW_READY, path) ? VIEW_READY[path] : undefined;
    if (ready !== undefined) await page.locator(ready).waitFor();
    await settle(page);
    if (afterSettle !== undefined) await afterSettle(page);
    await toEnd(page, width, STICKY_BAR_VIEWS.has(path));
    const found: Array<[CheckName, Problem[]]> = [
      ["page-scroll", await page.evaluate(pageScroll)],
      ["escapes", await page.evaluate(escapes)],
      ["clipped", await page.evaluate(clipped)],
      ["overlap", await page.evaluate(overlap, "body")],
    ];
    await page.evaluate(axeCore.source);
    found.push(["axe", await page.evaluate(axeCheck)]);
    found.push(["console", errors.map((detail) => ({ selector: "page", detail }))]);
    return found.flatMap(([check, problems]) => problems.map((p) => ({ path, theme, width, check, selector: p.selector, detail: p.detail })));
  } finally {
    await context.close();
  }
}

/**
 * Each kind of control's height before klyro-sh/klyro#448 raised buttons and fields, as this
 * check measured it on main in CI: the same on /design and /settings, at 360 and 1280px.
 * They are measured, not worked out from the tokens, so that a token change that resizes a small
 * control fails here. To update one after a change that is meant (a new Chrome, a new size), take
 * the height the failed control-size line of CI's Web checks job prints for that kind.
 */
const HEIGHT_BEFORE = {
  "small-button": 25.25,
  "icon-button": 24.5,
  "icon-button-sm": 18.75,
  toggle: 20.25,
  checkbox: 13,
  radio: 13,
} as const;
/** How far a control that keeps its height may be off it, in px. */
const HEIGHT_SLACK = 2;

/**
 * What is wrong with the heights of a page's controls: a button, field or link row under `token`, the page's
 * own --control-height, or another control off its height. test/design.test.ts pins the token.
 */
export function sizeProblems(controls: readonly ControlHeight[], token: string): Problem[] {
  const least = Number(/^(\d+(?:\.\d+)?)px$/.exec(token)?.[1] ?? Number.NaN);
  if (!(least > 0)) return [{ selector: ":root", detail: `--control-height is "${token}", not a height in px` }];
  const out: Problem[] = [];
  for (const { kind, selector, height } of controls) {
    if (kind === "button" || kind === "field" || kind === "link-row") {
      if (height < least) out.push({ selector, detail: `${kind} is ${height}px high, under ${least}px` });
    } else if (Math.abs(height - HEIGHT_BEFORE[kind]) > HEIGHT_SLACK) {
      out.push({ selector, detail: `${kind} is ${height}px high, more than ${HEIGHT_SLACK}px off ${HEIGHT_BEFORE[kind]}px` });
    }
  }
  return out;
}

/** Loads `path`, waits for it to settle and answers what `read` finds; `prepare` runs before the page loads. */
async function readPage<T>(browser: Browser, path: string, theme: Theme, width: number, read: (page: Page) => Promise<T>, prepare?: (context: BrowserContext) => Promise<unknown>): Promise<T> {
  const { context, page } = await open(browser, theme, width);
  try {
    await context.route(`${ORIGIN}/**`, (route) => answer(route, path, `${path} ${theme} ${width} (look)`));
    await prepare?.(context);
    await page.goto(`${ORIGIN}${viewAddress(path)}`, { waitUntil: "networkidle" });
    await settle(page);
    return await read(page);
  } finally {
    await context.close();
  }
}

/** What `list-detail` wants of a demo at one step; a key left out may be anything, but each step opens or closes an item. */
type Wanted = Partial<ListDetailState> & Pick<ListDetailState, "open">;

/** The words `list-detail` uses for each part of a demo that is not as wanted. */
export function listDetailMismatch(state: ListDetailState, wanted: Partial<ListDetailState>): string[] {
  const out: string[] = [];
  if (wanted.open !== undefined && state.open !== wanted.open) out.push(wanted.open ? "no item is open" : "the item is still open");
  if (wanted.listShown !== undefined && state.listShown !== wanted.listShown) out.push(wanted.listShown ? "the list is hidden" : "the list still shows");
  if (wanted.beside !== undefined && state.beside !== wanted.beside) out.push(wanted.beside ? "the item is not beside the list" : "the item is beside the list");
  if (wanted.backShown !== undefined && state.backShown !== wanted.backShown) out.push(wanted.backShown ? "Back does not show" : "Back shows");
  if (wanted.closeShown !== undefined && state.closeShown !== wanted.closeShown) out.push(wanted.closeShown ? "Close does not show" : "Close shows");
  if (wanted.focus !== undefined && state.focus !== wanted.focus) out.push(`the focus is not on ${wanted.focus} but on ${state.focus}`);
  if (wanted.chosen !== undefined && state.chosen !== wanted.chosen) out.push(`design-item in the address is ${state.chosen ?? "missing"}, not ${wanted.chosen ?? "missing"}`);
  return out;
}

/** How long one step of `list-detail` may take: going back in the history ends some time after the click. */
const STEP_MS = 5_000;

/** One demo of ListDetail on the page, driven as the owner would; every problem goes to `out`. */
function listDetailDemo(page: Page, caption: string, out: Problem[]) {
  const selector = `ListDetail "${caption}"`;
  const demo = page
    .locator(".design-component", { has: page.locator("h3", { hasText: /^ListDetail$/ }) })
    .locator(".design-demo", { has: page.getByText(caption, { exact: true }) });
  const read = () => page.evaluate(listDetailState, caption);
  return {
    read,
    /**
     * Waits until the item is open or closed, as wanted, then compares the rest; answers false, with a problem per
     * difference. Back is on the page exactly while an item is open, and React moves the focus in the same step.
     */
    async expect(step: string, wanted: Wanted): Promise<boolean> {
      try {
        await demo.locator(".k-list-detail-back").waitFor({ state: wanted.open ? "attached" : "detached", timeout: STEP_MS });
      } catch {
        // Too late: the comparison below says so in the demo's own words.
      }
      const state = await read();
      const wrong = state === null ? ["the demo is missing"] : listDetailMismatch(state, wanted);
      out.push(...wrong.map((detail) => ({ selector, detail: `${step}: ${detail}` })));
      return wrong.length === 0;
    },
    /** Clicks a row, by its number from 1, or a button of the component. */
    async click(target: number | "Back" | "Close"): Promise<boolean> {
      const what = typeof target === "number" ? demo.locator(".k-row").nth(target - 1) : demo.locator(target === "Back" ? ".k-list-detail-back" : ".k-side-panel-close");
      try {
        await what.click({ timeout: STEP_MS });
        return true;
      } catch {
        out.push({ selector, detail: `cannot click ${typeof target === "number" ? `row ${target}` : target}` });
        return false;
      }
    },
  };
}

/**
 * `list-detail`: how a list and its open item share the screen, where the focus goes, and what the
 * browser's Back does, on /design's own demos of ListDetail. `path` is the page's address, which the
 * linked item needs. A demo's steps stop at the first that fails, since the next ones build on it.
 */
async function listDetailProblems(page: Page, path: string, width: number): Promise<Problem[]> {
  const out: Problem[] = [];
  const phone = width <= 720;

  // The side panel first: the address steps below leave the page.
  const panel = listDetailDemo(page, "panel closed", out);
  const before = await panel.read();
  if (before === null) {
    out.push({ selector: 'ListDetail "panel closed"', detail: "the demo is missing" });
  } else if (await panel.click(1)) {
    if (phone) {
      await panel.expect("after a click", { open: true, backShown: true, closeShown: false });
    } else {
      await panel.expect("after a click", { open: true, backShown: false, closeShown: true });
      const opened = await panel.read();
      if (opened !== null && opened.listWidth >= before.listWidth) out.push({ selector: 'ListDetail "panel closed"', detail: "after a click: the list is not narrower" });
      await page.keyboard.press("Escape");
      if ((await panel.expect("after Escape", { open: false, focus: "row 1" })) && (await panel.click(1)) && (await panel.expect("opened again", { open: true })) && (await panel.click("Close"))) {
        await panel.expect("after Close", { open: false, focus: "row 1" });
      }
    }
  }

  const demo = listDetailDemo(page, "nothing chosen", out);
  if ((await demo.read()) === null) {
    out.push({ selector: 'ListDetail "nothing chosen"', detail: "the demo is missing" });
    return out;
  }
  if (!(await demo.click(2))) return out;
  if (phone) {
    if (!(await demo.expect("after a click", { open: true, listShown: false, backShown: true, focus: "Back" }))) return out;
    if (!(await demo.click("Back")) || !(await demo.expect("after Back", { open: false, listShown: true, focus: "row 2", chosen: null }))) return out;
    if (!(await demo.click(3)) || !(await demo.expect("after the third row", { open: true, listShown: false }))) return out;
    await page.goBack();
    await demo.expect("after the browser's Back", { open: false, listShown: true, focus: "row 3", chosen: null });
    return out;
  }
  if (!(await demo.expect("after a click", { open: true, listShown: true, beside: true, backShown: false, focus: "row 2" }))) return out;
  const id = (await demo.read())?.chosen ?? null;
  if (id === null) {
    out.push({ selector: 'ListDetail "nothing chosen"', detail: "after a click: the address has no design-item" });
    return out;
  }
  // The same item, opened by a link. From a blank page: going to the address the page already has would keep the hook's mark.
  await page.goto("about:blank");
  await page.goto(`${ORIGIN}${path}?design-item=${encodeURIComponent(id)}`, { waitUntil: "networkidle" });
  await settle(page);
  if (!(await demo.expect("opened by a link", { open: true, focus: "body", chosen: id }))) return out;
  if (!(await demo.click(3)) || !(await demo.expect("after the third row", { open: true, focus: "row 3" }))) return out;
  await page.goBack();
  await demo.expect("after the browser's Back", { open: false, chosen: null });
  return out;
}

/** What `list-detail` must say about the self-test page's two demos, at either width. */
const LIST_DETAIL_EXPECTS = [
  'ListDetail "nothing chosen" after a click: the list still shows',
  'ListDetail "nothing chosen" after a click: the focus is not on Back but on row 2',
  'ListDetail "panel closed" after Escape: the item is still open',
] as const;

/** `tabs`: each tab that is not where it was, or not as wide, by more than 1px, once another was chosen. */
export function movedTabs(before: readonly TabBox[], after: readonly TabBox[]): Problem[] {
  if (before.length !== after.length) return [{ selector: "tabs", detail: `moved: ${after.length} tabs, not the ${before.length} of before` }];
  return before.flatMap((was, i) => {
    const is = after[i];
    if (is === undefined) return [];
    return (["left", "top", "width"] as const)
      .filter((side) => Math.abs(is[side] - was[side]) > 1)
      .map((side) => ({ selector: `tab "${was.name}"`, detail: `moved: ${side} ${is[side]}px, not ${was[side]}px` }));
  });
}

const SELECTED_TAB = '[role="tab"][aria-selected="true"]';
const OTHER_TAB = '[role="tab"][aria-selected="false"]';
/** The most presses of Tab it may take to reach the selected tab. */
const MOST_TABS = 60;

/** `tabs`: the tabs under the pointer, the selected one among them, and the selected one reached with Tab. */
async function tabStateProblems(page: Page): Promise<Problem[]> {
  const out: Problem[] = [];
  for (const tab of [OTHER_TAB, SELECTED_TAB]) {
    await page.locator(tab).first().hover({ timeout: STEP_MS });
    out.push(...(await page.evaluate(tabProblems, [`${tab}:hover`])));
  }
  await page.mouse.move(0, 0);
  const reached = `${SELECTED_TAB}:focus-visible:not(:hover)`;
  for (let i = 0; i < MOST_TABS && (await page.locator(reached).count()) === 0; i++) await page.keyboard.press("Tab");
  return [...out, ...(await page.evaluate(tabProblems, [reached]))];
}

/** `tabs`: whether a click on another tab selects it and leaves every tab where it was. */
async function tabClickProblems(page: Page): Promise<Problem[]> {
  const before = await page.evaluate(tabBoxes);
  const other = page.locator(OTHER_TAB).first();
  const label = ((await other.textContent({ timeout: STEP_MS })) ?? "").trim();
  await other.click({ timeout: STEP_MS });
  try {
    await page.locator(SELECTED_TAB, { hasText: label }).waitFor({ timeout: STEP_MS });
  } catch {
    return [{ selector: `tab "${label}"`, detail: "moved: a click does not select it" }];
  }
  await settle(page);
  return movedTabs(before, await page.evaluate(tabBoxes));
}

/** The rules of `tabs` the self-test page must break. */
const TAB_RULES = ["count", "state", "selected", "rest", "hover", "focus", "border", "inside", "crossing", "rows", "line"] as const;

/** One check of the look: its name, where it runs, and what it finds. */
interface LookCheck {
  readonly name: string;
  readonly path: string;
  readonly theme: Theme;
  readonly width: number;
  readonly problems: () => Promise<Problem[]>;
}

/** The Inbox with the item open whose text holds a link. */
const FAILED_QUESTION_VIEW = `/inbox?id=${encodeURIComponent(`merge-question:${LONG_REPO}#4243`)}`;

/** The kinds of control the size check must have seen on some page, so that it never passes on an empty one. */
const SIZED_KINDS: ReadonlyArray<ControlHeight["kind"]> = ["button", "field", "small-button", "icon-button", "icon-button-sm", "toggle", "checkbox", "link-row"];

/**
 * The look docs/design.md sets, where only a browser can tell: the navigation is a sidebar or a phone's bar, the font loads under each page
 * policy, controls have their heights, the selected tab is a filled shape and no tab moves, a link in a text is
 * underlined, a setting's control stands beside its name, a list and its open item share the screen, and the page holds together in the fallback font. Not in CHECKS, so
 * known-issues.json cannot allowlist one.
 */
async function lookProblems(browser: Browser): Promise<string[]> {
  const seen = new Set<ControlHeight["kind"]>();
  const checks: LookCheck[] = [];
  const add = (name: string, path: string, theme: Theme, width: number, read: (page: Page) => Promise<Problem[]>, prepare?: (context: BrowserContext) => Promise<unknown>) =>
    checks.push({ name, path, theme, width, problems: () => readPage(browser, path, theme, width, read, prepare) });

  for (const theme of THEMES) {
    for (const [path, width] of [["/board", 1280], ["/board", 768], ["/board", 360], ["/more", 360]] as const) {
      add("navigation", path, theme, width, async (page) => {
        await toEnd(page, width);
        return page.evaluate(navigationProblems);
      });
    }
  }
  // One page per Content-Security-Policy.
  for (const path of ["/board", "/sessions"]) add("font", path, "light", 1280, (page) => page.evaluate(fontMissing));
  for (const path of ["/design", "/settings"]) {
    for (const width of [360, 1280]) {
      add("control-size", path, "light", width, async (page) => {
        const controls = await page.evaluate(controlHeights);
        for (const c of controls) seen.add(c.kind);
        return sizeProblems(controls, await page.evaluate(controlHeightToken));
      });
    }
  }
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      add("tabs", "/design", theme, width, (page) => page.evaluate(tabProblems, [".k-demo-hover *", ".k-demo-focus *"]));
      for (const path of ["/system", "/settings"]) {
        // Up to 720px wide Settings is a list of its sections, with no tabs.
        if (path === "/settings" && width <= 720) continue;
        add("tabs", path, theme, width, async (page) => {
          const out = await page.evaluate(tabProblems, []);
          // The steps below need two tabs, one of them selected.
          if (width !== 1280 || out.some((p) => p.detail.startsWith("count:"))) return out;
          if (path === "/system") out.push(...(await tabStateProblems(page)));
          return [...out, ...(await tabClickProblems(page))];
        });
      }
    }
  }
  add("control-beside", SECTION_VIEW, "light", 1280, (page) => page.evaluate(controlBeside, "timeZone"));
  for (const theme of THEMES) add("link-underline", FAILED_QUESTION_VIEW, theme, 1280, (page) => page.evaluate(textLinkUnderline));
  for (const width of [360, 1280]) add("list-detail", "/design", "light", width, (page) => listDetailProblems(page, "/design", width));
  for (const width of WIDTHS) {
    add(
      "fallback-font",
      "/board",
      "light",
      width,
      async (page) => {
        // The page must really be in the fallback font, or this proves nothing.
        if ((await page.evaluate(fontMissing)).length === 0) return [{ selector: "body", detail: "Archivo loaded although its request was blocked" }];
        await toEnd(page, width);
        return [...(await page.evaluate(pageScroll)), ...(await page.evaluate(escapes)), ...(await page.evaluate(clipped)), ...(await page.evaluate(overlap, "body"))];
      },
      (context) => context.route("**/*.woff2", (route) => route.abort()),
    );
  }

  const lines: string[] = [];
  for (const c of checks) {
    const problems = await c.problems();
    for (const p of problems) lines.push(`${c.path} ${c.theme} ${c.width} ${c.name} ${p.selector} ${p.detail}`);
    console.log(`${c.name} ${c.path} ${c.theme} ${c.width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  for (const kind of SIZED_KINDS) if (!seen.has(kind)) lines.push(`webcheck: control-size found no ${kind} on /design or /settings`);
  return lines;
}

/** The address of a helper agent's runtime row; fixtures.ts binds that helper to a second runtime. */
const HELPER_RUNTIME_VIEW = "/settings?setting=sessions.agentRuntimes.klyro-code-reviewer";

async function helperRuntimeAt(browser: Browser, view: string, width: number): Promise<string[]> {
  let shown = false;
  const failures = await checkPage(browser, view, "light", width, async (page) => {
    shown = await page.locator('[data-setting="sessions.agentRuntimes.klyro-code-reviewer"] .k-select').isVisible();
  });
  return [...(shown ? [] : [`${view} light ${width} helper-runtime dropdown the code reviewer's runtime select does not show`]), ...failures.map(line)];
}

/**
 * `helper-runtime`: HELPER_RUNTIME_VIEW opens the helper's `details` with its runtime
 * select in view, and that page passes every check of checkPage. No screenshot,
 * and known-issues.json cannot allowlist it.
 */
async function helperRuntimeProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const width of [360, 1280]) {
    const found = await helperRuntimeAt(browser, HELPER_RUNTIME_VIEW, width);
    lines.push(...found);
    console.log(`helper-runtime ${HELPER_RUNTIME_VIEW} light ${width}: ${found.length === 0 ? "ok" : `${found.length} failed`}`);
  }
  return lines;
}

/** A section of Settings with rows of every kind. At 360px `/settings` is the list of the sections, so its own check sees no row there. */
const SECTION_VIEW = "/settings?section=general";

/** A section `settings-section` checks: its view, the widths, and for Access, Roles and History what must show in it, with every `details` open. */
interface SectionCheck {
  readonly view: string;
  readonly widths: readonly number[];
  readonly open?: { readonly shows: readonly string[] };
  /** What a row of the section is; `.setting-row` when left out. */
  readonly rows?: string;
  /** An element whose parts stand two beside each other, and one per line up to 720px. */
  readonly pairs?: string;
  /** Two settings are changed first, so that the bar with the one Save shows, with its list open (`changeTwo`). */
  readonly changed?: true;
  /** At 1280px the space between its blocks is read (`blockGaps`). */
  readonly blocks?: true;
  /** The section's name in its picture at 1280px, taken before anything on the page is opened or changed. */
  readonly picture?: string;
}

/** The labels an open role begins with (`roleHelpParts` in src/web/shared-role-help.ts). */
const ROLE_PARTS = ["Who starts it", "What it may do", "Model", "Prompt additions"];

/** Access is checked with a passkey on the Mac, with none and a route that is not in place, and signed in: each has rows of its own. */
const SECTION_CHECKS: readonly SectionCheck[] = [
  { view: SECTION_VIEW, widths: [360] },
  { view: SECTION_VIEW, widths: [360, 1280], changed: true, picture: "general" },
  { view: "/settings?section=access", widths: [360, 1280], blocks: true, picture: "access", open: { shows: ['.setting-control button:text-is("Replace")', ".setting-under input"] } },
  { view: NO_PASSKEY_VIEW, widths: [360, 1280], open: { shows: ['.setting-control button:text-is("Register a passkey")', ".setting-error", ".setting-under button:disabled"] } },
  { view: SIGNED_IN_VIEW, widths: [360, 1280], blocks: true, open: { shows: ['.setting-under button:text-is("Register its signing key")', ".signing-key-command code"] } },
  { view: "/settings?section=roles", widths: [360, 1280], picture: "roles", open: { shows: [...ROLE_PARTS.map((label) => `.setting-role .k-fact dt:text-is("${label}")`), '.setting-role p:has-text("A worker for small tickets")'] } },
  { view: "/settings?section=tracks", widths: [360, 1280], blocks: true, picture: "tracks" },
  { view: "/settings?section=safety", widths: [360, 1280], blocks: true, picture: "safety" },
  { view: "/settings?section=housekeeping", widths: [360, 1280], blocks: true, picture: "housekeeping" },
  {
    view: "/settings?section=history",
    widths: [360, 1280],
    rows: ".setting-history > li",
    pairs: ".setting-filters",
    open: { shows: ['.setting-more code:text-is("klyro config set maxWorkingSessions 8")', ".setting-more time", '.setting-text > p:has-text("/backups to /ccc")', '.setting-fold > summary:has-text("3 changes of Snapshot folder")', ".setting-fold-lines .setting-more code", ".setting-filters input"] },
  },
];

/** The most parts of `selector` that stand on one line, by their tops; 0 when it is not there or has none. */
const mostOnALine = (selector: string): number => {
  const tops = [...(document.querySelector(selector)?.children ?? [])].map((part) => Math.round(part.getBoundingClientRect().top));
  return Math.max(0, ...tops.map((top) => tops.filter((other) => other === top).length));
};

/** Changes two settings of General, opens the bar's list, and looks at where the bar stands while the section's last control has the focus. The page is then left at its end, where the bar is below the section. */
async function changeTwo(page: Page, width: number): Promise<Problem[]> {
  await page.getByRole("button", { name: "Increase Most workers at once", exact: true }).click();
  await page.getByLabel("Time zone", { exact: true }).fill("Europe/London");
  await page.locator('.setting-bar-list > summary:text-is("All 2 changes")').click();
  await page.evaluate(() => scrollTo(0, 0));
  await settle(page);
  await page.locator(".settings-body > div:not([hidden]) :is(button, input, .k-select, summary):visible").last().focus();
  await settle(page);
  const found = await page.evaluate(saveBarProblems, { selector: ".setting-bar", within: ".settings-body" });
  if (width <= 720) found.push(...(await page.evaluate(lowTargets, THUMB)));
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await settle(page);
  return found;
}

/**
 * `settings-section`: each of SECTION_CHECKS passes every check of checkPage, and its controls have their heights
 * (`sizeProblems`). General is checked again with two unsaved changes (`changeTwo`). Access, Roles and History are checked with every `details` open, and at 360px everything to tap in them is THUMB high. At
 * 1280px the space between two blocks is read (`blockGaps`), and with `shoot` a full-page picture of each tab but History
 * goes to OUT_DIR, with no baseline. known-issues.json cannot allowlist it.
 */
async function settingsSectionProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  for (const { view, widths, open: opened, rows = ".setting-row", pairs, changed, blocks, picture } of SECTION_CHECKS) {
    for (const theme of THEMES) {
      for (const width of widths) {
        const own: Problem[] = [];
        const failures = await checkPage(browser, view, theme, width, async (page) => {
          if (blocks && width === 1280) own.push(...(await page.evaluate(blockGaps)));
          if (shoot && picture !== undefined && width === 1280) await page.screenshot({ path: join(OUT_DIR, `settings-section-${picture}-${theme}-${width}.png`), fullPage: true, animations: "disabled", caret: "hide", scale: "css" });
          if (opened !== undefined) {
            const count = await page.evaluate(() => {
              const all = [...document.querySelectorAll<HTMLDetailsElement>(".settings-body > div:not([hidden]) details")];
              for (const details of all) details.open = true;
              return all.length;
            });
            await settle(page);
            if (count === 0) own.push({ selector: "details", detail: "the section has none" });
            for (const selector of opened.shows) if (!(await page.locator(`.settings-body > div:not([hidden]) ${selector}`).first().isVisible())) own.push({ selector, detail: "does not show" });
            if (width <= 720) own.push(...(await page.evaluate(lowTargets, THUMB)));
          }
          if (pairs !== undefined) {
            const [most, wanted] = [await page.evaluate(mostOnALine, pairs), width <= 720 ? 1 : 2];
            if (most !== wanted) own.push({ selector: pairs, detail: `${most} parts on one line, not ${wanted}` });
          }
          if (changed) own.push(...(await changeTwo(page, width)));
          own.push(...sizeProblems(await page.evaluate(controlHeights), await page.evaluate(controlHeightToken)));
          // On the list the checks would prove nothing. Every section is on the page, so only one that shows counts.
          if (!(await page.locator(`.settings-body > div:not([hidden]) ${rows}`).first().isVisible())) own.push({ selector: rows, detail: "the section shows no row" });
        });
        const found = [...own.map((p) => `${view} ${theme} ${width} settings-section${changed ? " changed" : ""} ${p.selector} ${p.detail}`), ...failures.map(line)];
        lines.push(...found);
        console.log(`settings-section${changed ? " changed" : ""} ${view} ${theme} ${width}: ${found.length === 0 ? "ok" : `${found.length} failed`}`);
      }
    }
  }
  return lines;
}

/**
 * `tailscale`: each of TAILSCALE_VIEWS at 360px must not scroll sideways with every <details> of its section
 * open. General with its part Config file must break no axe rule either: no other view opens that part. Not in CHECKS, so known-issues.json cannot
 * allowlist it.
 */
async function tailscaleProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const view of TAILSCALE_VIEWS) {
    const label = `${view} light 360`;
    const { context, page } = await open(browser, "light", 360);
    try {
      await context.route(`${viewOrigin(view)}/**`, (route) => answer(route, view, label));
      await page.goto(`${viewOrigin(view)}${viewAddress(view)}`, { waitUntil: "networkidle" });
      const shown = await page.evaluate(() => {
        const section = document.querySelector(".settings-body > div:not([hidden])");
        for (const details of section?.querySelectorAll("details") ?? []) details.open = true;
        return section?.textContent ?? "";
      });
      await settle(page);
      const problems = await page.evaluate(pageScroll);
      // The section must be the Tailscale page's, or this proves nothing.
      const text = TAILSCALE_TEXT[view] ?? "Change this on Klyro's Mac.";
      if (!shown.includes(text)) problems.push({ selector: ".settings-body", detail: `does not show "${text}"` });
      if (view === "/tailscale/advanced") {
        await page.evaluate(axeCore.source);
        problems.push(...(await page.evaluate(axeCheck)));
      }
      for (const p of problems) lines.push(`${label} tailscale ${p.selector} ${p.detail}`);
      console.log(`tailscale ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    } finally {
      await context.close();
    }
  }
  return lines;
}

/**
 * `memory-open`: /memory at 360px with the ruling form and every Details open must not scroll sideways, let nothing
 * past its edge, and break no axe rule. The view's own check sees them closed. Not in CHECKS, so known-issues.json
 * cannot allowlist it.
 */
async function memoryOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const problems = await readPage(browser, "/memory", theme, 360, async (page) => {
      await page.getByRole("button", { name: "Add a ruling" }).click();
      const opened = await page.evaluate(() => {
        const all = [...document.querySelectorAll<HTMLDetailsElement>(".memory-details")];
        for (const details of all) details.open = true;
        return { form: document.querySelector(".memory-form") !== null, details: all.length };
      });
      await settle(page);
      await toEnd(page, 360);
      const found: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      await page.evaluate(axeCore.source);
      found.push(["axe", await page.evaluate(axeCheck)]);
      // With nothing open, the checks above prove nothing.
      if (!opened.form) found.push(["form", [{ selector: ".memory-form", detail: "did not open" }]]);
      if (opened.details === 0) found.push(["details", [{ selector: ".memory-details", detail: "the page has none" }]]);
      return found.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
    });
    for (const p of problems) lines.push(`/memory ${theme} 360 memory-open ${p.selector} ${p.detail}`);
    console.log(`memory-open /memory ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** The views of `environments-open`, each with what fills its form: an edit of a secret, and one of a broker command. */
const ENVIRONMENTS_FORMS: Readonly<Record<string, (page: Page) => Promise<void>>> = {
  "/environments-open": async (page) => {
    await page.getByRole("button", { name: "Edit: openai in prod", exact: true }).click();
    await page.getByLabel("Add to Hosts").fill(`*.${"h".repeat(60)}.example.com`);
    await page.getByLabel("Allow any subdomain").check();
  },
  "/environments-command-open": async (page) => {
    await page.getByRole("button", { name: "Edit: send-mail in prod", exact: true }).click();
    // The stored command has fixed texts and a place, so the form has both kinds of row; this adds one more of each list.
    await page.getByRole("button", { name: "Add an argument", exact: true }).click();
    await page.getByLabel("Argument 5: text", { exact: true }).fill("y".repeat(200));
    await page.getByRole("button", { name: "Add a variable", exact: true }).click();
    await page.getByLabel("Variable 2: secret", { exact: true }).fill("s".repeat(60));
  },
};

/**
 * `environments-open`: /environments at 360px, with the form of a secret open and then with the dialog that shows what
 * the passkey signs, and the same for a broker command, must not scroll sideways, let nothing past its edge, and break
 * no axe rule. The view's own check sees all of them closed. With `shoot` a picture of each goes to OUT_DIR, with no
 * baseline. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function environmentsOpenProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  for (const [view, fill, theme] of Object.entries(ENVIRONMENTS_FORMS).flatMap(([view, fill]) => THEMES.map((theme) => [view, fill, theme] as const))) {
    const problems = await readPage(browser, view, theme, 360, async (page) => {
      const found: Array<[string, Problem[]]> = [];
      const look = async (part: string) => {
        await settle(page);
        found.push([`${part} page-scroll`, await page.evaluate(pageScroll)], [`${part} escapes`, await page.evaluate(escapes)]);
        await page.evaluate(axeCore.source);
        found.push([`${part} axe`, await page.evaluate(axeCheck)]);
        const target = page.locator(part === "form" ? ".environments-form" : "dialog[open]");
        if (shoot) await target.screenshot({ path: join(OUT_DIR, `${view.slice(1)}-${part}-${theme}-360.png`), animations: "disabled", caret: "hide", scale: "css" });
      };
      await fill(page);
      await look("form");
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.locator("dialog[open]").waitFor();
      await look("dialog");
      found.push(["dialog", await page.evaluate(dialogProblems)]);
      return found.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
    });
    for (const p of problems) lines.push(`${view} ${theme} 360 environments-open ${p.selector} ${p.detail}`);
    console.log(`environments-open ${view} ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** One problem per element of `selector` under THUMB high, and one when the page shows none. */
async function lowControls(page: Page, selector: string): Promise<Problem[]> {
  const boxes = await Promise.all((await page.locator(selector).all()).map((l) => l.boundingBox()));
  const heights = boxes.flatMap((b) => (b === null ? [] : [b.height]));
  if (heights.length === 0) return [{ selector, detail: "height: none shows" }];
  return heights.filter((h) => h < THUMB).map((h) => ({ selector, detail: `height: ${h}px high, under ${THUMB}px` }));
}

/** What fills the form that adds a runtime, by kind, each at its longest. */
const RUNTIME_FORMS: Readonly<Record<string, (page: Page) => Promise<Problem[]>>> = {
  "local-pi": async (page) => {
    await page.getByLabel("New runtime id").fill("n".repeat(32));
    await chooseOption(page.getByLabel("New runtime kind"), "local-pi");
    await chooseOption(page.getByLabel("New runtime server"), "openai-compatible");
    await page.getByLabel("New runtime model").fill("m".repeat(160));
    await page.getByLabel("New runtime address").fill("http://127.0.0.1:8080/v1");
    return [];
  },
  opencode: runtimeKeyProblems,
};

/** Fills the form for an `opencode` runtime with the keys alone: Tab goes from each field to the next one, and at the end to "Add runtime". */
async function runtimeKeyProblems(page: Page): Promise<Problem[]> {
  const found: Problem[] = [];
  const at = async (label: string) => {
    await settle(page);
    const name = await page.evaluate(() => {
      const element = document.activeElement;
      return (element instanceof HTMLInputElement || element instanceof HTMLButtonElement ? element.labels?.[0]?.textContent : undefined) ?? element?.textContent ?? "";
    });
    if (name.trim() !== label) found.push({ selector: `form.setting-form "${label}"`, detail: `keys: the focus is on "${name.trim()}"` });
  };
  /** Types into a text field, or opens a dropdown on the option that starts so and takes it; then goes on. */
  const enter = async (label: string, text: string, dropdown = false) => {
    await at(label);
    await page.keyboard.type(text);
    if (dropdown) await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
  };
  await page.getByLabel("New runtime id").focus();
  await enter("New runtime id", "n".repeat(32));
  await enter("New runtime kind", "opencode", true);
  await enter("New runtime command", `/${"c".repeat(199)}`);
  await enter("New runtime provider", "openai", true);
  await enter("New runtime model", "m".repeat(160));
  await enter("New runtime key", "openai", true);
  await at("Read the names again");
  await page.keyboard.press("Tab");
  await at("Add runtime");
  return found;
}

/**
 * `runtime-form`: Safety on the localhost page at 360px, with the form that adds a runtime at its longest, for a local
 * server and for OpenCode, must not scroll sideways, let nothing past its edge and break no axe rule, and a thumb must hit
 * each control of the form, "Check again", each Remove and each link to what names a runtime. The form for OpenCode is
 * filled in with the keys alone. With `shoot` a picture of that form and of the card of such a runtime goes to OUT_DIR,
 * with no baseline. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function runtimeFormProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  for (const [kind, fill, theme] of Object.entries(RUNTIME_FORMS).flatMap(([kind, fill]) => THEMES.map((theme) => [kind, fill, theme] as const))) {
    const problems = await readPage(browser, "/settings/safety", theme, 360, async (page) => {
      const found: Array<[string, Problem[]]> = [["fill", await fill(page)]];
      await settle(page);
      await toEnd(page, 360);
      found.push(["page-scroll", await page.evaluate(pageScroll)], ["escapes", await page.evaluate(escapes)]);
      for (const selector of ["form.setting-form input", "form.setting-form .k-select", "form.setting-form button", ".setting-runtimes-head button", ".setting-remove button", ".setting-remove a"]) found.push(["thumb", await lowControls(page, selector)]);
      await page.evaluate(axeCore.source);
      found.push(["axe", await page.evaluate(axeCheck)]);
      // A form the page does not take as filled in would hide its command, the longest text here.
      if (await page.getByRole("button", { name: "Add runtime" }).isDisabled()) found.push(["form", [{ selector: "form.setting-form", detail: "is not ready to send" }]]);
      if (shoot && kind === "opencode") {
        const parts = { form: page.locator("form.setting-form"), card: page.locator('.setting-runtime[aria-labelledby="runtime-oc"]') };
        for (const [part, target] of Object.entries(parts)) await target.screenshot({ path: join(OUT_DIR, `runtime-${part}-${theme}-360.png`), animations: "disabled", caret: "hide", scale: "css" });
      }
      return found.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
    });
    for (const p of problems) lines.push(`/settings/safety ${theme} 360 runtime-form ${kind} ${p.selector} ${p.detail}`);
    console.log(`runtime-form /settings/safety ${kind} ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** The ticket `board-open` opens, which an entry of fixtures.ts names. */
const BOARD_TICKET = "klyro-sh/klyro#205";
/** The end of the name of the one card on the Board with two short numbers. */
const BOARD_NUMBERS = / Issue #204, PR #979$/;
/** The blocks of /board: the five tracks of fixtures.ts and the triage's. */
const BOARD_BLOCKS = 6;
/** The name of a block of /board: a track's is the link in its heading, the triage's the heading itself, which leads nowhere. */
const BOARD_BLOCK_NAME = "h2 a, .now-board:has(.now-triage) h2";
/** The least space between the buttons of the Board's head and its first track, in px. */
const BOARD_HEAD_SPACE = 16;

/** `page-scroll`, `escapes` and `axe` on the page as it is, scrolled to its end, each problem with the check's name. */
async function layoutProblems(page: Page, width: number): Promise<Problem[]> {
  await toEnd(page, width);
  const checks: Array<[string, Problem[]]> = [
    ["page-scroll", await page.evaluate(pageScroll)],
    ["escapes", await page.evaluate(escapes)],
  ];
  await page.evaluate(axeCore.source);
  checks.push(["axe", await page.evaluate(axeCheck)]);
  return checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
}

/** The Board on a phone with no ticket open: everything to tap is THUMB high and no button's text is wider than it (`boardButtonText`), with all tracks and with one picked, whose layout is checked too. */
async function boardPhoneProblems(page: Page): Promise<Problem[]> {
  const found: Problem[] = [];
  const picker = page.locator(".now-picker .k-select");
  const stages = [".now-picker .k-select", ".now-ticket", '[data-part="fewer"]', '[data-part="count"]', '[data-part="more-counted"]'];
  // The track with a manager, so that "Open terminal" shows.
  for (const [track, controls] of [["", [".now-aside .k-button"]], [TRACK, [".now-aside .k-button", ".now-issue-link", ".now-aside .session-terminal-link"]]] as const) {
    try {
      await chooseOption(picker, track, { timeout: STEP_MS });
      // "N more" goes once it has shown all, so its height is read first.
      found.push(...(await lowControls(page, '[data-part="more"]')));
      await page.locator('[data-part="more"]').first().click({ timeout: STEP_MS });
      await page.locator('[data-part="count"]', { hasText: "done" }).click({ timeout: STEP_MS });
    } catch {
      found.push({ selector: ".now-phone", detail: `${track === "" ? "all tracks" : track}: cannot be picked, or has no "N more" or no count to open` });
      return found;
    }
    await settle(page);
    for (const selector of [...stages, ...controls]) found.push(...(await lowControls(page, selector)));
    found.push(...(await page.evaluate(boardButtonText)));
  }
  found.push(...(await layoutProblems(page, 360)));
  // Only with all tracks do the three buttons show, which the open ticket must cover.
  await chooseOption(picker, "", { timeout: STEP_MS });
  return found;
}

/**
 * `board-open`: /board with a ticket open must not scroll sideways, let nothing past its edge, and break no axe rule,
 * at each width; before it opens, one card's name ends in its two numbers (`BOARD_NUMBERS`). From 768px on, before it opens, each track is a block (`trackBlocks`), the triage's pull requests are one more after them, the first is clear of the
 * buttons of the head and of the jobs' strip (`boardHeadSpace`), whose stages have their headings and a line before them (`boardStages`), with its five columns side by side at 1280px (`boardColumns`), and its cards
 * stand off it (`boardCards`); with it open, its card is marked and nothing goes past a block's content edge
 * (`boardInside`), and the ticket starts at the height of the search field (`boardPanelTop`). At 360px the phone's cards and layout are checked before it opens (`boardPhoneProblems`); open, the
 * ticket is a screen of its own, with its link to the Inbox, Change and its own link, all THUMB high, and neither the
 * picker, a stage nor the page's buttons show. No ticket opens by itself, so the view's own check sees only the board.
 * Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function boardOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/board", theme, width, async (page) => {
        const phone = width <= 720;
        const tools = await page.evaluateHandle(boardTools);
        const found: Problem[] = await page.evaluate(boardCards, phone ? { tools, within: ".now-phone", surface: "--panel", open: false } : { tools, within: ".now-board", surface: "--bg", open: false });
        if (!phone) found.push(...(await page.evaluate(trackBlocks, { tools, block: ".now-board", name: BOARD_BLOCK_NAME, count: BOARD_BLOCKS })), ...(await page.evaluate(boardHeadSpace, BOARD_HEAD_SPACE)), ...(await page.evaluate(boardStages, tools)));
        if (width >= 1280) found.push(...(await page.evaluate(boardColumns, tools)));
        if (phone) found.push(...(await boardPhoneProblems(page)));
        // Only a browser with the stylesheets says how the comma that is there for a screen reader reads.
        if ((await page.getByRole("button", { name: BOARD_NUMBERS }).count()) !== 1) found.push({ selector: ".now-ticket-numbers", detail: `not one card has a name that ends as ${BOARD_NUMBERS}` });
        const panel = page.locator(".k-side-panel");
        try {
          await page.locator(`.now-ticket[title="${BOARD_TICKET}"]`).first().click({ timeout: STEP_MS });
          await panel.waitFor({ timeout: STEP_MS });
        } catch {
          found.push({ selector: ".k-side-panel", detail: `${BOARD_TICKET} does not open` });
        }
        await settle(page);
        if (phone) {
          const wanted = { "Answer in the Inbox": panel.getByRole("link", { name: "Answer in the Inbox", exact: true }), Change: panel.getByRole("button", { name: "Change", exact: true }), "the ticket's link": panel.getByRole("link", { name: /^Ticket and brief/ }) };
          for (const [name, control] of Object.entries(wanted)) if (!(await control.isVisible())) found.push({ selector: ".k-side-panel", detail: `${name} does not show` });
          const buttons = ["Start ready tickets", "Check and merge pull requests", "Add a track"].map((name) => `.now-aside .k-button:text-is("${name}")`);
          for (const selector of [".now > .view-head h1", ".now-picker", ".now-phone .now-stage", ...buttons]) {
            const covered = page.locator(selector).first();
            if ((await covered.count()) === 0) found.push({ selector, detail: "is not on the page" });
            else if (await covered.isVisible()) found.push({ selector, detail: "still shows over the open ticket" });
          }
          for (const selector of [".k-list-detail-back", ".now-actions .k-button", ".now-status", ".now-status button", ".k-side-panel .k-link-row", ".now-missing"]) found.push(...(await lowControls(page, selector)));
        } else {
          await page.evaluate(() => scrollTo(0, 0));
          await settle(page);
          found.push(...(await page.evaluate(boardPanelTop)));
          // boardStages again, on purpose: the open ticket narrows the list, which moves the line from the stages' left to their top.
          found.push(...(await page.evaluate(boardInside, tools)), ...(await page.evaluate(boardStages, tools)), ...(await page.evaluate(boardCards, { tools, within: ".now-board", surface: "--bg", open: true })));
        }
        return [...found, ...(await layoutProblems(page, width))];
      });
      for (const p of problems) lines.push(`/board ${theme} ${width} board-open ${p.selector} ${p.detail}`);
      console.log(`board-open /board ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/** A shipped ticket of the first track, which stands behind the count of done ones. */
const SEARCHED_NUMBER = "117";

/**
 * `board-search`: /board during a search that finds a ticket behind a count, and during one that finds nothing, at each
 * width. Each must pass the checks of a view. At 360px the field and "Clear the search" are THUMB high, and the field's
 * text is at least 16px. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function boardSearchProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/board", theme, width, async (page) => {
        const found: Problem[] = [];
        const card = page.locator(`.now-ticket[title="klyro-sh/klyro#${SEARCHED_NUMBER}"]`);
        const clear = page.getByRole("button", { name: "Clear the search", exact: true });
        const measure = async (during: string, controls: readonly string[]) => {
          await settle(page);
          if (width <= 720) {
            for (const selector of controls) found.push(...(await lowControls(page, selector)));
            found.push(...(await page.evaluate(smallFieldText, 16)));
          }
          const layout = [...(await layoutProblems(page, width)), ...(await page.evaluate(clipped)), ...(await page.evaluate(overlap, "body"))];
          found.push(...layout.map((p) => ({ selector: p.selector, detail: `${during}: ${p.detail}` })));
        };
        if ((await card.count()) > 0) found.push({ selector: ".now-ticket", detail: `#${SEARCHED_NUMBER} shows before the search, so it stands behind no count` });
        let step = `the search for ${SEARCHED_NUMBER}`;
        try {
          const field = page.getByRole("searchbox", { name: "Find a ticket" });
          await field.fill(SEARCHED_NUMBER, { timeout: STEP_MS });
          await card.waitFor({ timeout: STEP_MS });
          await measure("with a match", [".now-search input", ".now-ticket"]);
          step = "the search that finds nothing";
          await field.fill("no ticket says this", { timeout: STEP_MS });
          await clear.waitFor({ timeout: STEP_MS });
          await measure("with no match", [".now-search input", ".now-clear"]);
          step = '"Clear the search"';
          await clear.click({ timeout: STEP_MS });
          await page.locator('[data-part="count"]').first().waitFor({ timeout: STEP_MS });
        } catch (error) {
          found.push({ selector: ".now-search", detail: `${step} does not work: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` });
        }
        return found;
      });
      for (const p of problems) lines.push(`/board ${theme} ${width} board-search ${p.selector} ${p.detail}`);
      console.log(`board-search /board ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/** `long-hold`: the Board with a hold's reason of 200 characters without a space must keep it inside its card, and inside the open ticket, at each width. */
async function longHoldProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, LONG_HOLD_VIEW, theme, width, async (page) => {
        const found = await layoutProblems(page, width);
        const reason = "x".repeat(200);
        try {
          const card = page.locator(`.now-ticket[title="${LONG_HOLD_TICKET}"]`, { hasText: reason });
          await card.first().click({ timeout: STEP_MS });
          await page.locator(".now-standing", { hasText: reason }).waitFor({ timeout: STEP_MS });
        } catch {
          return [...found, { selector: ".now-standing", detail: `the reason of ${LONG_HOLD_TICKET} does not show on its card and in the open ticket` }];
        }
        await settle(page);
        return [...found, ...(await layoutProblems(page, width))];
      });
      for (const p of problems) lines.push(`/board ${theme} ${width} long-hold ${p.selector} ${p.detail}`);
      console.log(`long-hold /board ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/** `long-question`: the card of a worker that waits on its manager shows only the state and the time, on one line where it fits (`cardStateLines`), and the open ticket holds the whole question (`panelHolds`), at each width. */
async function longQuestionProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, LONG_QUESTION_VIEW, theme, width, async (page) => {
        const found = [...(await page.evaluate(cardStateLines, { ticket: LONG_QUESTION_TICKET, text: LONG_QUESTION_STATE, oneLine: width === 360 })), ...(await layoutProblems(page, width))];
        try {
          await page.locator(`.now-ticket[title="${LONG_QUESTION_TICKET}"]`).first().click({ timeout: STEP_MS });
          await page.locator(".k-side-panel .now-standing").waitFor({ timeout: STEP_MS });
        } catch {
          return [...found, { selector: ".k-side-panel", detail: `${LONG_QUESTION_TICKET} does not open` }];
        }
        await settle(page);
        return [...found, ...(await page.evaluate(panelHolds, LONG_QUESTION)), ...(await layoutProblems(page, width))];
      });
      for (const p of problems) lines.push(`/board ${theme} ${width} long-question ${p.selector} ${p.detail}`);
      console.log(`long-question /board ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `release-open`: the Inbox at 360px with the item open that a release is due, with its 20 entries and the four
 * blocks of commands, each with a Copy button THUMB high, must not scroll sideways, let nothing past its edge, and break no axe rule. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function releaseOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const problems = await readPage(browser, PHONE_VIEW, theme, 360, async (page) => {
      const found: Problem[] = [];
      const entries = page.locator(".inbox-need .inbox-need-reason > li");
      try {
        await page.locator(RELEASE_ITEM.row).first().click({ timeout: STEP_MS });
        await entries.first().waitFor({ timeout: STEP_MS });
      } catch {
        found.push({ selector: ".inbox-need", detail: "the entries do not show" });
      }
      await settle(page);
      const count = await entries.count();
      // With fewer, the checks below prove less.
      if (count !== 20) found.push({ selector: ".inbox-need-reason", detail: `has ${count} entries, not 20` });
      const blocks = page.locator(".inbox-need .inbox-command");
      const [shown, withCopy] = [await blocks.locator("code:visible").count(), await blocks.filter({ has: page.getByRole("button", { name: /^Copy: / }) }).count()];
      if (shown !== 4 || withCopy !== 4) found.push({ selector: ".inbox-need .inbox-command", detail: `${shown} commands, ${withCopy} with a Copy button, not 4 with 4` });
      found.push(...(await lowControls(page, ".inbox-need .inbox-command button")));
      return [...found, ...(await layoutProblems(page, 360))];
    });
    for (const p of problems) lines.push(`/inbox ${theme} 360 release-open ${p.selector} ${p.detail}`);
    console.log(`release-open /inbox ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** A row of each part of the summary that fixtures.ts has: what it is, and what finds it in the dialog. */
const SUMMARY_ROWS: Readonly<Record<string, string>> = {
  "an item that needs the owner": '[aria-label="Needs you"] .k-row',
  "a signal": '[aria-label="What slows work down"] li:has(a)',
  "the group that waits": '[data-group="waits"]',
  "how many more the long group has": '[data-group="building"]:has-text("and 3 more")',
  "the track that could not be read": '[aria-label="Tracks"] li:has-text("Could not be read:")',
};

/** `check-now-open`: what is out of the open dialog's sight once it is scrolled to, of its last track and "Close". */
function dialogEnd(): Problem[] {
  const dialog = document.querySelector("dialog[open]");
  const last = dialog?.querySelector(".inbox-now-tracks > li:last-child");
  const close = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Close");
  return [["the last track", last] as const, ['"Close"', close] as const].flatMap(([what, element]) => {
    if (!dialog || !element) return [{ selector: "dialog[open]", detail: `${what} is missing` }];
    element.scrollIntoView({ block: "nearest" });
    const [box, room] = [element.getBoundingClientRect(), dialog.getBoundingClientRect()];
    const inside = box.height > 0 && box.top >= Math.max(0, room.top) - 1 && box.bottom <= Math.min(innerHeight, room.bottom) + 1;
    return inside ? [] : [{ selector: "dialog[open]", detail: `${what} cannot be reached by scrolling: from ${box.top} to ${box.bottom} in ${room.top}..${room.bottom}` }];
  });
}

/**
 * `check-now-open`: the Inbox with the summary of "Check now" open, at each width, must show a row of each part, not
 * scroll sideways, let nothing past an edge and break no axe rule; its last track and "Close" can be reached by
 * scrolling the dialog, and at 360px each of its buttons and links is THUMB high. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function checkNowProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/inbox", theme, width, async (page) => {
        const found: Problem[] = [];
        const dialog = page.locator("dialog[open]");
        try {
          await page.getByRole("button", { name: "Check now", exact: true }).click({ timeout: STEP_MS });
          await dialog.waitFor({ timeout: STEP_MS });
        } catch {
          return [{ selector: "dialog[open]", detail: "does not open" }];
        }
        for (const [what, selector] of Object.entries(SUMMARY_ROWS)) {
          try {
            await dialog.locator(selector).first().waitFor({ timeout: STEP_MS });
          } catch {
            found.push({ selector, detail: `${what} does not show` });
          }
        }
        await settle(page);
        if (width === 360) found.push(...(await lowControls(page, "dialog[open] :is(button, a)")));
        found.push(...(await layoutProblems(page, width)), ...(await page.evaluate(dialogProblems)), ...(await page.evaluate(dialogEnd)));
        return found;
      });
      for (const p of problems) lines.push(`/inbox ${theme} ${width} check-now-open ${p.selector} ${p.detail}`);
      console.log(`check-now-open /inbox ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `shipped-open`: /shipped at 360px with an item open must not scroll sideways, let nothing past its edge, and break
 * no axe rule; the item is a screen of its own, with its details, and everything to tap is THUMB high. On a phone no
 * item opens by itself, so the view's own check there sees only the list. Not in CHECKS, so known-issues.json cannot
 * allowlist it.
 */
async function shippedOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const problems = await readPage(browser, "/shipped", theme, 360, async (page) => {
      const found = [...(await lowControls(page, ".shipped-row")), ...(await lowControls(page, ".shipped-filter .k-select"))];
      const panel = page.locator(".k-side-panel");
      try {
        await page.locator(".shipped-row").first().click({ timeout: STEP_MS });
        await panel.getByText("Comes next", { exact: true }).waitFor({ timeout: STEP_MS });
      } catch {
        found.push({ selector: ".k-side-panel", detail: "details: Comes next does not show" });
      }
      await settle(page);
      if (!(await panel.getByRole("link", { name: /^Pull request/ }).isVisible())) found.push({ selector: ".k-side-panel", detail: "details: the pull request's link does not show" });
      for (const selector of [".shipped-top h1", ".shipped-filter"]) if (await page.locator(selector).isVisible()) found.push({ selector, detail: "still shows over the open item" });
      found.push(...(await lowControls(page, ".k-list-detail-back")), ...(await lowControls(page, ".k-side-panel a")));
      await toEnd(page, 360);
      const checks: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      await page.evaluate(axeCore.source);
      checks.push(["axe", await page.evaluate(axeCheck)]);
      return [...found, ...checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })))];
    });
    for (const p of problems) lines.push(`/shipped ${theme} 360 shipped-open ${p.selector} ${p.detail}`);
    console.log(`shipped-open /shipped ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/**
 * `inbox-open`: /inbox at 360px with the trust decision open must not scroll sideways, let nothing past its edge, and
 * break no axe rule; the decision is a screen of its own, with its options as wide as the page, and everything to tap
 * is THUMB high. On a phone no decision opens by itself, so the view's own check there sees only the list. Not in
 * CHECKS, so known-issues.json cannot allowlist it.
 */
async function inboxOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const problems = await readPage(browser, "/inbox", theme, 360, async (page) => {
      const found = [...(await lowControls(page, ".inbox .k-row")), ...(await lowControls(page, ".inbox button"))];
      const item = page.locator(".inbox-decision");
      try {
        await page.locator(".inbox .k-row", { hasText: "Trust the folder of the worker on the release check?" }).click({ timeout: STEP_MS });
        await item.waitFor({ timeout: STEP_MS });
      } catch {
        found.push({ selector: ".inbox-decision", detail: "the trust decision does not open" });
      }
      await settle(page);
      for (const name of ["Sign: Trust the folder", "Sign: Do not trust it", "Withdraw"]) {
        if (!(await item.getByRole("button", { name, exact: true }).isVisible())) found.push({ selector: ".inbox-decision", detail: `the button ${name} does not show` });
      }
      if (!(await item.getByRole("heading", { name: "What Klyro checked" }).isVisible())) found.push({ selector: ".inbox-decision", detail: "What Klyro checked does not show" });
      for (const selector of [".inbox > .view-head h1", ".inbox > .view-head .head-tools"]) if (await page.locator(selector).isVisible()) found.push({ selector, detail: "still shows over the open decision" });
      if ((await item.locator(".inbox-settings a").count()) === 0) found.push({ selector: ".inbox-settings", detail: "the decision links to no setting" });
      for (const selector of [".k-list-detail-back", ".inbox-decision button", ".inbox-select", ".inbox-settings a"]) found.push(...(await lowControls(page, selector)));
      const narrow = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("button[data-option]")].flatMap((b) => {
          const [own, room] = [b.getBoundingClientRect().width, b.parentElement?.getBoundingClientRect().width ?? 0];
          return own < room - 1 ? [`width: ${own}px, under its container's ${room}px`] : [];
        }),
      );
      found.push(...narrow.map((detail) => ({ selector: "button[data-option]", detail })));
      await toEnd(page, 360);
      const checks: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      await page.evaluate(axeCore.source);
      checks.push(["axe", await page.evaluate(axeCheck)]);
      return [...found, ...checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })))];
    });
    for (const p of problems) lines.push(`/inbox ${theme} 360 inbox-open ${p.selector} ${p.detail}`);
    console.log(`inbox-open /inbox ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** What only a browser can tell of the commands of the open decision: the lines the long one takes, and the width of its two spaces beside that of one. */
function commandLayout(long: string): { commands: number; copies: number; lines: number; spaces: number; space: number } | undefined {
  const codes = [...document.querySelectorAll(".inbox-command > code")];
  const text = codes.find((c) => c.textContent === long)?.firstChild;
  if (!text) return undefined;
  const boxes = (from: number, to: number) => {
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    return [...range.getClientRects()];
  };
  const width = (from: number, to: number) => boxes(from, to).reduce((n, b) => n + b.width, 0);
  const at = long.indexOf("  ");
  return {
    commands: codes.length,
    copies: document.querySelectorAll(".inbox-command button").length,
    lines: new Set(boxes(0, long.length).map((b) => Math.round(b.top))).size,
    spaces: width(at, at + 2),
    // The font is monospaced, so a letter is as wide as one space, and never at a line's end here.
    space: width(0, 1),
  };
}

/**
 * `inbox-commands`: /inbox with the decision open that has steps, commands and links. At each width it must not scroll
 * sideways, let nothing past its edge, cut nothing off and break no axe rule; each command has its Copy button, and two
 * spaces in a row take the width of two. At 360px the long command takes more than one line, and Copy is THUMB high.
 * Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function inboxCommandsProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/inbox", theme, width, async (page) => {
        const found: Problem[] = [];
        try {
          await page.locator(".inbox .k-row", { hasText: COMMANDS_QUESTION }).click({ timeout: STEP_MS });
          await page.locator(".inbox-question", { hasText: COMMANDS_QUESTION }).waitFor({ timeout: STEP_MS });
        } catch {
          return [{ selector: ".inbox-decision", detail: "the decision with commands does not open" }];
        }
        await settle(page);
        const seen = await page.evaluate(commandLayout, WIDE_COMMAND);
        if (seen === undefined) return [{ selector: ".inbox-command", detail: "the long command does not show" }];
        if (seen.commands !== 2 || seen.copies !== 2) found.push({ selector: ".inbox-command", detail: `${seen.commands} commands with ${seen.copies} Copy buttons, not 2 with 2` });
        if (Math.abs(seen.spaces - 2 * seen.space) > 0.5) found.push({ selector: ".inbox-command > code", detail: `two spaces: ${seen.spaces}px wide, not ${2 * seen.space}px` });
        if (width <= 720) {
          if (seen.lines < 2) found.push({ selector: ".inbox-command > code", detail: "the long command takes one line" });
          found.push(...(await lowControls(page, ".inbox-command button")));
        }
        found.push(...(await page.evaluate(clipped)).map((p) => ({ selector: p.selector, detail: `clipped: ${p.detail}` })), ...(await layoutProblems(page, width)));
        return found;
      });
      for (const p of problems) lines.push(`/inbox ${theme} ${width} inbox-commands ${p.selector} ${p.detail}`);
      console.log(`inbox-commands /inbox ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `inbox-empty`: /inbox with nothing waiting. At 360px the heading, the sentence and the link show, the picture has
 * loaded and is 120px high, and the link and each row of "Moving without you" are THUMB high. Wider, the list has the
 * whole width and the open item's column does not show. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function inboxEmptyProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/inbox-empty", theme, width, async (page) => {
        const found: Problem[] = [];
        if (width > 720) {
          if (await page.locator(".inbox .k-list-detail-item").isVisible()) found.push({ selector: ".k-list-detail-item", detail: "the open item's column shows" });
          const [list, room] = await Promise.all([".inbox .k-list-detail-list", ".inbox .k-list-detail"].map((selector) => page.locator(selector).boundingBox({ timeout: STEP_MS })));
          const [own, whole] = [list?.width ?? 0, room?.width ?? 0];
          if (whole === 0 || own < whole - 1) found.push({ selector: ".k-list-detail-list", detail: `width: ${own}px, under its container's ${whole}px` });
          return found;
        }
        for (const selector of [".inbox-moving .k-link-row", ".inbox-shipped"]) found.push(...(await lowControls(page, selector)));
        if (!(await page.getByRole("heading", { level: 1, name: "Nothing needs you" }).isVisible())) found.push({ selector: ".inbox h1", detail: "Nothing needs you does not show" });
        if (!(await page.getByText("Klyro asks here when it needs you.", { exact: true }).isVisible())) found.push({ selector: ".inbox-nothing > p", detail: "the sentence does not show" });
        if (!(await page.getByRole("link", { name: "See what shipped" }).isVisible())) found.push({ selector: ".inbox-shipped", detail: "the link does not show" });
        const picture = await page.evaluate(() => {
          const image = document.querySelector<HTMLImageElement>(".inbox-nothing > img");
          return image === null ? undefined : { loaded: image.complete && image.naturalWidth > 0, height: image.getBoundingClientRect().height };
        });
        if (picture?.loaded !== true) found.push({ selector: ".inbox-nothing > img", detail: "the picture has not loaded" });
        else if (Math.abs(picture.height - 120) > 0.5) found.push({ selector: ".inbox-nothing > img", detail: `height: ${picture.height}px, not 120px` });
        return found;
      });
      for (const p of problems) lines.push(`/inbox-empty ${theme} ${width} inbox-empty ${p.selector} ${p.detail}`);
      console.log(`inbox-empty /inbox-empty ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `studio-revision`: on the page that approves a draft, nothing of the whole revision is cut, folded or in a scroll area
 * of its own, and its last line stands clear of the bar at the page's end. At 360px its buttons and those of the dialog that sends the draft back are THUMB high. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function studioProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/studio-approve", theme, width, async (page) => {
        await settle(page);
        const found = await page.evaluate(hiddenRevision);
        if (width > 720) return found;
        found.push(...(await lowControls(page, ".studio-approve button")));
        await page.getByRole("button", { name: "Send back", exact: true }).click({ timeout: STEP_MS });
        await settle(page);
        found.push(...(await lowControls(page, DIALOG_CONTROLS)), ...(await page.evaluate(dialogProblems)));
        return found;
      });
      for (const p of problems) lines.push(`/studio-approve ${theme} ${width} studio-revision ${p.selector} ${p.detail}`);
      console.log(`studio-revision /studio-approve ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `inbox-item`: the same for /inbox with the item that asks for a merge approval open: its main button shows and is as
 * wide as its container, the heading and Past answers do not show, and everything to tap is THUMB high.
 */
async function inboxItemProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const problems = await readPage(browser, "/inbox", theme, 360, async (page) => {
      const found: Problem[] = [];
      const item = page.locator(".inbox-need");
      try {
        await page.locator(".inbox .k-row", { hasText: "Merge Add a short ticket?" }).click({ timeout: STEP_MS });
        await item.waitFor({ timeout: STEP_MS });
      } catch {
        found.push({ selector: ".inbox-need", detail: "the item does not open" });
      }
      await settle(page);
      if (!(await item.getByRole("button", { name: "Approve merge", exact: true }).isVisible())) found.push({ selector: ".inbox-need", detail: "the button Approve merge does not show" });
      for (const selector of [".inbox > .view-head h1", ".inbox > .view-head .head-tools"]) if (await page.locator(selector).isVisible()) found.push({ selector, detail: "still shows over the open item" });
      for (const selector of [".k-list-detail-back", ".inbox-need button", ".inbox-need a"]) found.push(...(await lowControls(page, selector)));
      const main = ".inbox-actions > .k-button-primary";
      const narrow = await page.evaluate((selector) => {
        const button = document.querySelector<HTMLElement>(selector);
        if (button === null) return ["width: none shows"];
        const [own, room] = [button.getBoundingClientRect().width, button.parentElement?.getBoundingClientRect().width ?? 0];
        return own < room - 1 ? [`width: ${own}px, under its container's ${room}px`] : [];
      }, main);
      found.push(...narrow.map((detail) => ({ selector: main, detail })));
      await toEnd(page, 360);
      const checks: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      await page.evaluate(axeCore.source);
      checks.push(["axe", await page.evaluate(axeCheck)]);
      return [...found, ...checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })))];
    });
    for (const p of problems) lines.push(`/inbox ${theme} 360 inbox-item ${p.selector} ${p.detail}`);
    console.log(`inbox-item /inbox ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/** The windows `wide` checks, in px. WIDTHS leaves them out: it also sets which pictures are made. */
const WIDE_WIDTHS = [1440, 1920, 2560] as const;
/** From this width on a track's part and an open ticket's panel must have taken some of the new width. */
const ROOMY_WIDTH = 1920;
/** The most an open ticket's panel is wide up to a window of about 1550px, in px. */
const PANEL_WIDTH = 390;
/** The signed-out pages, which keep a width of their own. */
const NARROW_VIEWS: readonly string[] = ["/signin", "/signin-tailscale", "/authorize"];

/** One page `wide` opens beyond the views, or what it expects on a view. */
interface WidePage {
  /** The held elements the fixtures show there. */
  readonly holds?: readonly HeldSelector[];
  /** What is done on the page before it is read. */
  readonly prepare?: (page: Page) => Promise<unknown>;
}

const WIDE_PAGES: Readonly<Record<string, WidePage>> = {
  "/inbox": {
    holds: [".inbox-decision"],
    prepare: (page) => page.locator(".inbox .k-row", { hasText: "Trust the folder of the worker on the release check?" }).click({ timeout: STEP_MS }),
  },
  [FAILED_QUESTION_VIEW]: { holds: [".inbox-need"] },
  "/system?tab=health": { holds: [".health-row", ".health-group > summary", ".health-fix summary", ".health-needs .k-banner"] },
  "/system?tab=updates": { holds: [".updates-list"] },
  "/system?tab=improve": { holds: [".improve-row"] },
  "/memory": { holds: [".memory-item", ".memory-filters"] },
  "/environments": { holds: [".environments-row", ".environments-head"] },
  "/studio-approve": { holds: [".studio-approve"] },
  "/settings?section=general": { holds: [".setting-row"] },
  // The prompts are in the roles' details.
  "/settings?section=roles": {
    holds: [".setting-row", ".setting-prompt"],
    prepare: (page) =>
      page.evaluate(() => {
        for (const details of document.querySelectorAll<HTMLDetailsElement>(".settings-body > div:not([hidden]) details")) details.open = true;
      }),
  },
  "/settings?section=safety": { holds: [".setting-row", ".setting-note", "form.setting-form", ".setting-runtime-status"] },
  "/settings?section=access": { holds: [".setting-row"] },
  "/settings?section=history": { holds: [".setting-history"] },
};

/** `page-scroll`, `escapes`, `clipped` and `overlap` on the page as it is, each problem with the check's name. */
async function wideLayout(page: Page): Promise<Problem[]> {
  const checks: Array<[string, Problem[]]> = [
    ["page-scroll", await page.evaluate(pageScroll)],
    ["escapes", await page.evaluate(escapes)],
    ["clipped", await page.evaluate(clipped)],
    ["overlap", await page.evaluate(overlap, "body")],
  ];
  return checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
}

/** The Board on a wide window: its columns with no ticket open, then a ticket open, whose panel has taken some of the width. */
async function wideBoard(page: Page, width: number): Promise<Problem[]> {
  const tools = await page.evaluateHandle(boardTools);
  const found = await page.evaluate(boardColumns, tools);
  if (width >= ROOMY_WIDTH) found.push(...(await page.evaluate(trackToolsLine)));
  const panel = page.locator(".k-side-panel");
  try {
    await page.locator(`.now-ticket[title="${BOARD_TICKET}"]`).first().click({ timeout: STEP_MS });
    await panel.waitFor({ timeout: STEP_MS });
  } catch {
    return [...found, { selector: ".k-side-panel", detail: `${BOARD_TICKET} does not open` }];
  }
  await settle(page);
  found.push(...(await page.evaluate(boardInside, tools)), ...(await page.evaluate(viewWidth, { held: HELD, expected: [], fills: true, parts: FILLED })), ...(await wideLayout(page)));
  const own = (await panel.boundingBox())?.width ?? 0;
  if (width >= ROOMY_WIDTH && own <= PANEL_WIDTH) found.push({ selector: ".k-side-panel", detail: `${own}px wide, not over ${PANEL_WIDTH}px` });
  return found;
}

/** The open session on a wide window, as `terminal-frame` opens it. */
async function wideSession(browser: Browser): Promise<Problem[]> {
  const { context, page } = await open(browser, "light", ROOMY_WIDTH);
  try {
    const view = SESSION_VIEWS.full;
    if ((await showSession(context, page, view, `${view} light ${ROOMY_WIDTH} (wide)`)) === undefined) return [{ selector: ".terminal", detail: "no session opened" }];
    await settle(page);
    const terminal = ".terminal-screen";
    return await page.evaluate(viewWidth, { held: HELD, expected: [terminal], fills: true, parts: [...FILLED, { part: terminal, within: ".k-list-detail-item" }] });
  } finally {
    await context.close();
  }
}

/**
 * `wide`: each view of `paths` but the signed-out ones, each page of WIDE_PAGES and the Board with a ticket open, in the
 * light theme at each of WIDE_WIDTHS, takes the whole width beside the sidebar, holds its rows, forms and texts to
 * their tokens (`viewWidth`) and passes `page-scroll`, `escapes`, `clipped` and `overlap`; a finding's buttons share a
 * line at its row's end (`findingButtons`); and an open session's terminal takes its column. No screenshot, and not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function wideProblems(browser: Browser, paths: readonly string[]): Promise<string[]> {
  const lines: string[] = [];
  const report = (label: string, problems: readonly Problem[]) => {
    for (const p of problems) lines.push(`${label} wide ${p.selector} ${p.detail}`);
    console.log(`wide ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  };
  for (const path of new Set([...paths.filter((p) => !NARROW_VIEWS.includes(p)), ...Object.keys(WIDE_PAGES)])) {
    const { holds = [], prepare }: WidePage = WIDE_PAGES[path] ?? {};
    for (const width of WIDE_WIDTHS) {
      const problems = await readPage(browser, path, "light", width, async (page) => {
        const found: Problem[] = [];
        try {
          await prepare?.(page);
        } catch (error) {
          found.push({ selector: ".app > main", detail: `cannot be made ready to read: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` });
        }
        await settle(page);
        found.push(...(await page.evaluate(viewWidth, { held: HELD, expected: holds, fills: path !== "/more", parts: path === "/design" ? [] : FILLED })), ...(await wideLayout(page)));
        if (path === "/board") found.push(...(await wideBoard(page, width)));
        if (path === "/system?tab=improve") found.push(...(await page.evaluate(findingButtons)));
        return found;
      });
      report(`${path} light ${width}`, problems);
    }
  }
  report(`${SESSION_VIEWS.full} light ${ROOMY_WIDTH}`, await wideSession(browser));
  return lines;
}

/** The most space, in px, between the end of the terminal's status line and the bottom of its column on a wide window. */
const COLUMN_GAP = 32;

/** The name of each of a phone's keys under the terminal. */
const SESSION_KEYS = ["Esc", "Ctrl C", "Up", "Down", "Enter"] as const;

/**
 * What stands under the live terminal. Wider than 720px, no field: the terminal's box and its status line end inside
 * the window, and the line ends inside the item's column, at most COLUMN_GAP above its bottom. On a phone, the field, the
 * keys and the terminal's height, in windows 800 and 500px high: each control shows, inside the page's width and
 * THUMB high, the input's text is at least 16px, so iOS does not zoom, and the terminal's box is at most 45% of the
 * window.
 */
async function writeProblems(page: Page, width: number): Promise<Problem[]> {
  const problems: Problem[] = [];
  const input = page.getByRole("textbox", { name: "Write to this session", exact: true });
  if (width > 720) {
    if ((await page.locator(".session-field").count()) > 0) problems.push({ selector: ".session-field", detail: "shows under the terminal on a wide window" });
    const end = async (selector: string): Promise<number | undefined> => {
      const box = await page.locator(selector).boundingBox();
      if (box === null) problems.push({ selector, detail: "does not show" });
      return box === null ? undefined : box.y + box.height;
    };
    const terminal = await end(".terminal-screen");
    const line = await end(".terminal-status");
    const column = await end(".sessions-workspace > .k-list-detail-item");
    for (const [selector, bottom] of [[".terminal-screen", terminal], [".terminal-status", line]] as const) {
      if (bottom !== undefined && bottom > HEIGHT) problems.push({ selector, detail: `ends at ${bottom}px, below the window's ${HEIGHT}px` });
    }
    // Past its column's end the line shows only once the column is scrolled.
    if (line !== undefined && column !== undefined && line > column) problems.push({ selector: ".terminal-status", detail: `ends at ${line}px, below its column's ${column}px` });
    if (line !== undefined && column !== undefined && column - line > COLUMN_GAP) problems.push({ selector: ".terminal-status", detail: `ends ${column - line}px above its column's bottom, over ${COLUMN_GAP}px` });
    return problems;
  }
  const keys = page.getByRole("group", { name: "Keys for this session", exact: true });
  const controls = [
    ...SESSION_KEYS.map((name) => [name, keys.getByRole("button", { name, exact: true })] as const),
    ["the input", input] as const,
    ["Send", page.getByRole("button", { name: "Send", exact: true })] as const,
  ];
  for (const height of [800, 500]) {
    await page.setViewportSize({ width, height });
    await settle(page);
    const at = `in a window ${height}px high`;
    for (const [name, control] of controls) {
      const box = (await control.count()) === 1 ? await control.boundingBox() : null;
      if (box === null) problems.push({ selector: name, detail: `does not show ${at}` });
      else {
        if (box.height < THUMB) problems.push({ selector: name, detail: `height: ${box.height}px high, under ${THUMB}px, ${at}` });
        if (box.x < 0 || box.x + box.width > width) problems.push({ selector: name, detail: `from ${box.x} to ${box.x + box.width}px, outside the page's ${width}px, ${at}` });
      }
    }
    if ((await input.count()) === 1) {
      const size = await input.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
      if (size < 16) problems.push({ selector: "the input", detail: `text of ${size}px, under 16px, ${at}` });
    }
    const terminal = await page.locator(".terminal-screen").boundingBox();
    if (terminal === null || terminal.height > height * 0.45) problems.push({ selector: ".terminal-screen", detail: `${terminal?.height ?? 0}px high, not at most 45% of the window, ${at}` });
  }
  await page.setViewportSize({ width, height: HEIGHT });
  return problems;
}

/** The terminal's WebSocket as the check answers it: the first message of each connection gets one screen. */
interface TerminalStream {
  /** The widths the terminal asked for, a list that grows as it does. */
  readonly cols: unknown[];
  /** Whether the first screen waits for `release`. */
  readonly held: boolean;
  release(): void;
  /** Closes the open connection with a code after which the page tries again. */
  drop(): Promise<void>;
}

async function answerTerminal(page: Page, held = false): Promise<TerminalStream> {
  const cols: unknown[] = [];
  let release = () => {};
  const released = held ? new Promise<void>((resolve) => (release = resolve)) : undefined;
  let open: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/terminal$/, (ws) => {
    open = ws;
    let answered = false;
    ws.onMessage(async (message) => {
      if (typeof message !== "string") return;
      cols.push((JSON.parse(message) as { cols?: unknown }).cols);
      if (answered) return;
      answered = true;
      if (released !== undefined) await released;
      ws.send(Buffer.from(sessionScreen.screen.replaceAll("\n", "\r\n")));
    });
  });
  // 1011: TERMINAL_CLOSE.failed (src/web/shared.ts), which is not final.
  return { cols, held, release: () => release(), drop: async () => open?.close({ code: 1011, reason: "webcheck" }) };
}

/** What the live terminal's status line starts with: until the stream comes, once it is live, and while keys go to it. */
const TERMINAL_LINE = { connecting: /^Connecting to /, live: /^Click the terminal to type into /, typing: /^Typing into /, away: /^Not connected/ } as const;

/**
 * Opens the session of `view` over Tailscale, its terminal's WebSocket answered by `stream`, and gives the widths
 * the terminal asks for, a list that grows as it does; undefined when the session does not show.
 */
async function showSession(context: BrowserContext, page: Page, view: string, label: string, stream?: TerminalStream): Promise<unknown[] | undefined> {
  const { cols, held } = stream ?? (await answerTerminal(page));
  await context.route(`${TAILSCALE_ORIGIN}/**`, (route) => answer(route, view, label));
  // The read-only screen is read every second, so the network is never idle for sure.
  await page.goto(`${TAILSCALE_ORIGIN}${viewAddress(view)}`, { waitUntil: "load" });
  const shown = view !== SESSION_VIEWS.read ? page.getByText(held ? TERMINAL_LINE.connecting : TERMINAL_LINE.live) : page.locator(".terminal-plain", { hasText: "Do you want to proceed?" });
  try {
    await shown.waitFor({ timeout: STEP_MS });
    return cols;
  } catch {
    return undefined;
  }
}

/**
 * `session-open`: a session opened over Tailscale at each width, with `remote.full` on and off. The page must not
 * scroll sideways, let nothing past its edge and break no axe rule, with More closed and open; on a phone the terminal's
 * box scrolls sideways inside itself and each control is high enough to press; and no size sent for the session's window
 * is under 80 columns. No two buttons of the header overlap, and at ONE_LINE_WIDTH they share one line with the title.
 * A phone's field and keys show only with `remote.full` on, where `writeProblems` checks
 * them, and that a wide window has no field and a terminal down to its column's end; not with the longest lines its header
 * can have (`launched`), where the column scrolls. The terminal's WebSocket is
 * answered here, with one screen. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function sessionOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const view of [SESSION_VIEWS.full, SESSION_VIEWS.launched, SESSION_VIEWS.read]) {
    for (const theme of THEMES) {
      for (const width of [...WIDTHS, ONE_LINE_WIDTH]) {
        const label = `${view} ${theme} ${width}`;
        const problems: Problem[] = [];
        const { context, page, errors } = await open(browser, theme, width);
        try {
          const cols = await showSession(context, page, view, label);
          if (cols === undefined) {
            lines.push(`${label} session-open .terminal no session opened`);
            console.log(`session-open ${label}: failed`);
            continue;
          }
          await page.evaluate(axeCore.source);
          const layout = async (when: string) => {
            await settle(page);
            for (const [check, found] of [
              ["page-scroll", await page.evaluate(pageScroll)],
              ["escapes", await page.evaluate(escapes)],
              ["axe", await page.evaluate(axeCheck)],
            ] as const) {
              problems.push(...found.map((p) => ({ selector: p.selector, detail: `${check} with More ${when}: ${p.detail}` })));
            }
          };
          const short = async (selector: string) => {
            if (width <= 720) problems.push(...(await lowControls(page, selector)));
          };
          if (view !== SESSION_VIEWS.full && (await page.locator(".session-head-text > p", { hasText: "Helpers: " }).count()) !== 1) problems.push({ selector: ".session-head-text > p", detail: "no line names the helpers" });
          await layout("closed");
          problems.push(...(await page.evaluate(overlap, ".session-tools")));
          if (width === ONE_LINE_WIDTH) problems.push(...(await page.evaluate(sessionHeadLine)));
          if (width <= 720) problems.push(...(await page.evaluate(stuckSideways, ".terminal-screen")));
          await short(".k-list-detail-back");
          await short(".session-tools a, .session-tools button");
          // With the longest header a wide window's terminal keeps its least height, and its column scrolls.
          if (view === SESSION_VIEWS.launched) {
            if (width <= 720) problems.push(...(await writeProblems(page, width)));
          } else if (view === SESSION_VIEWS.full) {
            if (width !== ONE_LINE_WIDTH) problems.push(...(await writeProblems(page, width)));
          } else if ((await page.locator(".session-field, .session-keys").count()) > 0) problems.push({ selector: ".session-field, .session-keys", detail: "shows beside the read-only screen" });
          await page.getByRole("button", { name: "More", exact: true }).click();
          await page.getByRole("menu").waitFor({ timeout: STEP_MS });
          await layout("open");
          await short(".k-menu-item");
          if (width <= 720) {
            await page.keyboard.press("Escape");
            await page.getByRole("button", { name: "Back", exact: true }).click();
            await settle(page);
            await short(".k-row");
          }
          if (view !== SESSION_VIEWS.read && cols.length === 0) problems.push({ selector: ".terminal", detail: "sent no size" });
          for (const n of cols) if (typeof n !== "number" || n < MIN_COLS) problems.push({ selector: ".terminal", detail: `asked for ${String(n)} columns, under ${MIN_COLS}` });
          problems.push(...errors.map((detail) => ({ selector: "page", detail })));
          for (const p of problems) lines.push(`${label} session-open ${p.selector} ${p.detail}`);
          console.log(`session-open ${label}: ${problems.length === 0 ? `ok${cols.length > 0 ? `, ${cols.join(" and ")} columns` : ""}` : `${problems.length} failed`}`);
        } finally {
          await context.close();
        }
      }
    }
  }
  return lines;
}

/** How many groups fixtures.ts gives /sessions: five tracks and "No track". */
const SESSION_GROUPS = 6;
/** The height of the window in which `session-list` scrolls a group's rows under its heading. */
const LOW_HEIGHT = 400;

/** The Sessions list in a window LOW_HEIGHT high: a group's heading stays in sight, and no row that takes the focus is under one, from the last row to the first. */
async function scrolledListProblems(page: Page, width: number): Promise<Problem[]> {
  await page.setViewportSize({ width, height: LOW_HEIGHT });
  await settle(page);
  const found = await page.evaluate(stuckHeading, await page.evaluateHandle(boardTools));
  const rows = page.locator(".session-group .k-row");
  const last = (await rows.count()) - 1;
  await rows.nth(last).focus();
  for (let i = last; i >= 0; i--) {
    if (i < last) await page.keyboard.press("Shift+Tab");
    await settle(page);
    found.push(...(await page.evaluate(rowUnderHeading, i)));
  }
  return found;
}

/** The list beside an open session at 1280px, with the pointer on a row that is not open. */
async function openRowProblems(browser: Browser, theme: Theme, label: string): Promise<Problem[]> {
  const { context, page, errors } = await open(browser, theme, 1280);
  try {
    if ((await showSession(context, page, SESSION_VIEWS.full, label)) === undefined) return [{ selector: ".terminal", detail: "no session opened" }];
    await page.locator('.session-group .k-row[aria-pressed="false"]').first().hover();
    await settle(page);
    return [...(await page.evaluate(openRow, { tools: await page.evaluateHandle(boardTools), hovered: ".session-group .k-row:hover" })), ...errors.map((detail) => ({ selector: "page", detail }))];
  } finally {
    await context.close();
  }
}

/**
 * `session-list`: /sessions with no session open, at each width: each track and "No track" is a block (`trackBlocks`)
 * with a line under its heading (`sessionHeadings`), and in a low window the heading stays in sight while its rows
 * scroll (`stuckHeading`) and covers no row that takes the focus (`rowUnderHeading`); at 360px each row is at least
 * `--control-height` high. With a session open at 1280px, its row differs from one under the pointer (`openRow`). With
 * `shoot` a full-page picture at 1280px goes to OUT_DIR, with no baseline. Not in CHECKS, so known-issues.json cannot
 * allowlist it.
 */
async function sessionListProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  const report = (label: string, problems: readonly Problem[]) => {
    for (const p of problems) lines.push(`${label} session-list ${p.selector} ${p.detail}`);
    console.log(`session-list ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  };
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const problems = await readPage(browser, "/sessions", theme, width, async (page) => {
        const tools = await page.evaluateHandle(boardTools);
        const found = [...(await page.evaluate(trackBlocks, { tools, block: ".session-group", name: "h2", count: SESSION_GROUPS })), ...(await page.evaluate(sessionHeadings, tools))];
        if (width <= 720) {
          const least = Number.parseFloat(await page.evaluate(controlHeightToken));
          for (const row of await page.locator(".session-group .k-row").all()) {
            const height = (await row.boundingBox())?.height ?? 0;
            if (!(height >= least - 0.5)) found.push({ selector: ".session-group .k-row", detail: `${height}px high, under --control-height (${least}px)` });
          }
        }
        if (shoot && width === 1280) await page.screenshot({ path: join(OUT_DIR, `session-list-${theme}-${width}.png`), fullPage: true, animations: "disabled", caret: "hide", scale: "css" });
        return [...found, ...(await scrolledListProblems(page, width))];
      });
      report(`/sessions ${theme} ${width}`, problems);
    }
    const label = `${SESSION_VIEWS.full} ${theme} 1280`;
    report(label, await openRowProblems(browser, theme, label));
  }
  return lines;
}

/** The sides of the space around the live terminal's text that are not all in the box's own colour, read with the box scrolled to its start and to its end. */
async function spaceProblems(page: Page, when: string): Promise<Problem[]> {
  const selector = ".terminal-screen";
  const box = page.locator(selector);
  const problems: Problem[] = [];
  // On a phone the bar would cover the box at the page's top.
  if ((page.viewportSize()?.width ?? 0) <= 720) await box.evaluate((element) => element.scrollIntoView({ block: "center" }));
  for (const scrolled of ["start", "end"] as const) {
    await page.evaluate(terminalSpace, scrolled);
    await settle(page);
    // Measured once it has settled, where the picture is taken.
    const space = await page.evaluate(terminalSpace, scrolled);
    if (typeof space === "string") return [{ selector, detail: `${space}, ${when}` }];
    const image = decodePng(await box.screenshot({ animations: "disabled", caret: "hide", scale: "css" }));
    for (const [side, area] of Object.entries(space.sides)) {
      const at = `scrolled to its ${scrolled}, ${when}`;
      if (area.right <= area.left || area.bottom <= area.top) {
        problems.push({ selector, detail: `${side}: no space around the text, ${at}` });
        continue;
      }
      const stray = strayPixels(image, area, space.colour);
      if (stray !== undefined) problems.push({ selector, detail: `${side}: ${stray.count} pixels are not rgb(${space.colour.join(", ")}), the first ${stray.first.colour} at ${stray.first.x},${stray.first.y}, ${at}` });
    }
  }
  await box.evaluate((element) => (element.scrollLeft = 0));
  return problems;
}

/** Takes the shot `path` of TERMINAL_SHOTS. */
type TakeTerminalShot = (path: (typeof TERMINAL_SHOTS)[number], page: Page, theme: Theme) => Promise<void>;

/**
 * The live terminal's frame at one width: its space, its edge at rest and while it takes keys, and that nothing is cut off. At
 * 1280px the space is also read before the stream sends anything, after the colour scheme changes and after a reconnect.
 * With `black`, the self-test's, xterm's own black is put back first.
 */
async function liveFrameProblems(browser: Browser, theme: Theme, width: number, { black = false, shoot }: { black?: boolean; shoot?: TakeTerminalShot } = {}): Promise<Problem[]> {
  const view = SESSION_VIEWS.full;
  const wide = width > 720;
  const { context, page, errors } = await open(browser, theme, width);
  const problems: Problem[] = [];
  /** Waits for the status line of `state`; false, with a problem, when it does not come. */
  const line = async (state: keyof typeof TERMINAL_LINE, when: string): Promise<boolean> => {
    try {
      await page.locator(".terminal-status", { hasText: TERMINAL_LINE[state] }).waitFor({ timeout: STEP_MS });
      await settle(page);
      return true;
    } catch {
      problems.push({ selector: ".terminal-status", detail: `does not say ${String(TERMINAL_LINE[state])} ${when}` });
      return false;
    }
  };
  const steps = async (stream: TerminalStream): Promise<void> => {
    if (black) await page.locator(".xterm-viewport").evaluate((element) => element.style.setProperty("background-color", "#000"));
    if (stream.held) {
      problems.push(...(await spaceProblems(page, "before the stream")));
      stream.release();
      if (!(await line("live", "once the stream came"))) return;
    }
    problems.push(...(await spaceProblems(page, "live")));
    problems.push(...(await page.evaluate(terminalCutOff)), ...(await page.evaluate(terminalFrame, "rest" as const)));
    const overflow = await page.locator(".xterm-viewport").evaluate((element) => getComputedStyle(element).overflowY);
    if (overflow !== "hidden") problems.push({ selector: ".xterm-viewport", detail: `overflow-y is ${overflow}, not hidden` });
    await shoot?.("/terminal-rest", page, theme);

    await page.locator(".terminal-screen").click();
    if (!(await line("typing", "after a click into it"))) return;
    problems.push(...(await page.evaluate(terminalFrame, "typing" as const)));
    await shoot?.("/terminal-typing", page, theme);
    await page.keyboard.press("Control+Escape");
    if (!(await line("live", "after Ctrl+Escape"))) return;
    problems.push(...(await page.evaluate(terminalFrame, "rest" as const)));
    if (!wide) return;

    const background = () => page.locator(".terminal-screen").evaluate((element) => getComputedStyle(element).backgroundColor);
    const before = await background();
    await page.emulateMedia({ colorScheme: theme === "light" ? "dark" : "light" });
    await settle(page);
    if ((await background()) === before) problems.push({ selector: ".terminal-screen", detail: `still ${before} after the colour scheme changed` });
    problems.push(...(await spaceProblems(page, "after the colour scheme changed")));

    await stream.drop();
    if (!(await line("away", "after the socket closed")) || !(await line("live", "after it reconnected"))) return;
    problems.push(...(await spaceProblems(page, "after it reconnected")));
  };
  try {
    const stream = await answerTerminal(page, wide);
    if ((await showSession(context, page, view, `${view} ${theme} ${width}`, stream)) === undefined) return [{ selector: ".terminal", detail: "no session opened" }];
    await settle(page);
    await steps(stream);
    if (stream.cols.length === 0) problems.push({ selector: ".terminal", detail: "sent no size" });
    for (const n of stream.cols) if (typeof n !== "number" || n < MIN_COLS) problems.push({ selector: ".terminal", detail: `asked for ${String(n)} columns, under ${MIN_COLS}` });
    problems.push(...errors.map((detail) => ({ selector: "page", detail })));
    return problems;
  } finally {
    await context.close();
  }
}

/** The read-only screen's frame at one width: the live terminal's at rest. */
async function readFrameProblems(browser: Browser, theme: Theme, width: number): Promise<Problem[]> {
  const view = SESSION_VIEWS.read;
  const { context, page, errors } = await open(browser, theme, width);
  try {
    if ((await showSession(context, page, view, `${view} ${theme} ${width}`)) === undefined) return [{ selector: ".terminal", detail: "no session opened" }];
    await settle(page);
    return [...(await page.evaluate(terminalFrame, "rest" as const)), ...errors.map((detail) => ({ selector: "page", detail }))];
  } finally {
    await context.close();
  }
}

/**
 * `terminal-frame`: the open session's terminal at 360 and 1280px. A picture of the live one shows nothing but its own
 * background around the text, no last column or row is cut off, no size sent is under 80 columns, and its edge is `--line`,
 * or `--warn` while keys go to it; the read-only screen has the same edge at rest. `shoot` takes TERMINAL_SHOTS. Not in
 * CHECKS, so known-issues.json cannot allowlist it.
 */
async function terminalFrameProblems(browser: Browser, shoot: TakeTerminalShot | undefined): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    for (const width of [360, 1280]) {
      const shots = width === TERMINAL_SHOT_WIDTH && shoot !== undefined ? { shoot } : {};
      for (const [view, problems] of [
        [SESSION_VIEWS.full, await liveFrameProblems(browser, theme, width, shots)],
        [SESSION_VIEWS.read, await readFrameProblems(browser, theme, width)],
      ] as const) {
        const label = `${view} ${theme} ${width}`;
        for (const p of problems) lines.push(`${label} terminal-frame ${p.selector} ${p.detail}`);
        console.log(`terminal-frame ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
      }
    }
  }
  return lines;
}

/** What a thumb must hit in the open dialog. */
const DIALOG_CONTROLS = "dialog[open] :is(button, input, .k-select, textarea)";

/** The open Send a message dialog of `page`: as it opens, then with a long message, whose command is one long word. */
async function sendDialogProblems(page: Page, width: number): Promise<Problem[]> {
  const dialog = page.getByRole("dialog", { name: `Send a message to ${OPEN_SESSION}`, exact: true });
  try {
    await dialog.waitFor({ timeout: STEP_MS });
  } catch {
    return [{ selector: "dialog", detail: "Send a message did not open" }];
  }
  await settle(page);
  const found = await page.evaluate(dialogProblems);
  const field = dialog.getByLabel("Message", { exact: true });
  if (!(await field.evaluate((element) => element === document.activeElement))) found.push({ selector: "textarea", detail: "does not have the focus" });
  await field.fill(LONG_REPO.repeat(3));
  await settle(page);
  found.push(...(await page.evaluate(dialogProblems)));
  if (width <= 720) found.push(...(await lowControls(page, DIALOG_CONTROLS)));
  await page.evaluate(axeCore.source);
  found.push(...(await page.evaluate(axeCheck)).map((p) => ({ selector: p.selector, detail: `axe: ${p.detail}` })));
  return found;
}

/**
 * `section-edit`: the Inbox item about an edit of an approved section and the dialog of its "Settle", on a phone and at 1280px:
 * the dialog stays inside the window, on a phone a thumb hits each control, and nothing is sent. With `shoot` a picture of
 * each goes to OUT_DIR, with no baseline. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function sectionEditProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  const view = `/inbox?id=${encodeURIComponent(SECTION_EDIT)}`;
  for (const theme of THEMES) {
    for (const width of [360, 1280]) {
      const label = `${view} ${theme} ${width}`;
      const { context, page, errors } = await open(browser, theme, width);
      const picture = async (part: string) => {
        if (shoot) await page.screenshot({ path: join(OUT_DIR, `section-edit-${part}-${theme}-${width}.png`), animations: "disabled", caret: "hide", scale: "css" });
      };
      try {
        await context.route(`${ORIGIN}/**`, (route) => answer(route, "/inbox", label));
        await page.goto(`${ORIGIN}${view}`, { waitUntil: "networkidle" });
        const problems: Problem[] = [];
        page.on("request", (request) => {
          if (request.method() !== "GET") problems.push({ selector: "dialog", detail: `sent ${request.method()} ${new URL(request.url()).pathname}` });
        });
        const item = page.locator(".inbox-need");
        try {
          await item.waitFor({ timeout: STEP_MS });
          await settle(page);
          await picture("item");
          await item.getByRole("button", { name: "Settle", exact: true }).click({ timeout: STEP_MS });
          await page.locator("dialog[open]").waitFor({ timeout: STEP_MS });
          await settle(page);
          await picture("dialog");
          problems.push(...(await page.evaluate(dialogProblems)));
          if (width <= 720) problems.push(...(await lowControls(page, DIALOG_CONTROLS)));
        } catch (error) {
          problems.push({ selector: ".inbox-need", detail: `the item or its dialog did not open: ${(error as Error).message.split("\n")[0]}` });
        }
        problems.push(...errors.map((detail) => ({ selector: "page", detail })));
        for (const p of problems) lines.push(`${label} section-edit ${p.selector} ${p.detail}`);
        console.log(`section-edit ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
      } finally {
        await context.close();
      }
    }
  }
  return lines;
}

/**
 * `action-dialog`: Send a message, opened from More of the open session, on a phone and at 1280px: the dialog stays inside the
 * window, does not scroll sideways, has its field focused, sends nothing, breaks no axe rule, and on a phone a thumb hits each
 * control. With `shoot` its picture goes to OUT_DIR, with no baseline. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function actionDialogProblems(browser: Browser, shoot: boolean): Promise<string[]> {
  const lines: string[] = [];
  const view = SESSION_VIEWS.full;
  for (const theme of THEMES) {
    for (const width of [360, 1280]) {
      const label = `${view} ${theme} ${width}`;
      const { context, page, errors } = await open(browser, theme, width);
      try {
        const problems: Problem[] = [];
        if ((await showSession(context, page, view, label)) === undefined) problems.push({ selector: ".terminal", detail: "no session opened" });
        else {
          page.on("request", (request) => {
            if (request.method() !== "GET") problems.push({ selector: "dialog", detail: `sent ${request.method()} ${new URL(request.url()).pathname}` });
          });
          await page.getByRole("button", { name: "More", exact: true }).click();
          await page.getByRole("menuitem", { name: "Send a message", exact: true }).click();
          problems.push(...(await sendDialogProblems(page, width)));
          if (shoot) await page.screenshot({ path: join(OUT_DIR, `action-dialog-${theme}-${width}.png`), animations: "disabled", caret: "hide", scale: "css" });
        }
        problems.push(...errors.map((detail) => ({ selector: "page", detail })));
        for (const p of problems) lines.push(`${label} action-dialog ${p.selector} ${p.detail}`);
        console.log(`action-dialog ${label}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
      } finally {
        await context.close();
      }
    }
  }
  return lines;
}

/** Where `select-open` opens a list: the view, its dropdown, and whether the field must stand so low that the list goes above it. */
const SELECT_CASES = [
  { view: "/shipped", field: ".shipped-filter .k-select", low: false },
  { view: "/board", field: "dialog[open] .k-select", low: false },
  { view: SECTION_VIEW, field: '[data-setting="providers.tracker"] .k-select', low: true },
] as const;

/** Scrolls until `field` ends just above the window's bottom, or the phone's bar; a page too short for that gets a lower window. */
async function toLowest(page: Page, field: string, width: number): Promise<void> {
  const above = () =>
    page.locator(field).evaluate((element, phone) => {
      const bar = phone ? document.querySelector("header:not(main header)")?.getBoundingClientRect().height ?? 0 : 0;
      return innerHeight - bar - 4 - element.getBoundingClientRect().bottom;
    }, width <= 720);
  await page.evaluate((by) => scrollBy(0, -by), await above());
  await settle(page);
  const left = Math.floor(await above());
  if (left > 0) await page.setViewportSize({ width, height: HEIGHT - left });
  await settle(page);
}

/** The filter of /shipped with the keys and a second press: it opens and chooses with Enter and with Space, closes on a press, and Tab goes on to the control it goes to from the closed field. */
async function selectKeyProblems(page: Page, selector: string): Promise<Problem[]> {
  const found: Problem[] = [];
  const field = page.locator(selector);
  const isOpen = async () => {
    await settle(page);
    return (await field.getAttribute("aria-expanded")) === "true";
  };
  const value = () => field.evaluate((element) => (element as HTMLButtonElement).value);
  const add = (detail: string) => void found.push({ selector, detail });
  await field.focus();
  for (const [key, name, arrow] of [["Enter", "Enter", "ArrowDown"], [" ", "Space", "ArrowUp"]] as const) {
    const before = await value();
    await page.keyboard.press(key);
    if (!(await isOpen())) add(`${name} does not open the list`);
    await page.keyboard.press(arrow);
    await page.keyboard.press(key);
    if (await isOpen()) add(`the list is open after ${name} chose`);
    if ((await value()) === before) add(`${name} chooses nothing`);
  }
  await field.click({ timeout: STEP_MS });
  if (!(await isOpen())) add("a press does not open the list");
  await field.click({ timeout: STEP_MS });
  if (await isOpen()) add("a second press does not close the list");
  await field.focus();
  await page.keyboard.press("Tab");
  const next = await page.evaluateHandle(() => document.activeElement);
  await field.click({ timeout: STEP_MS });
  if (!(await isOpen())) add("a third press does not open the list");
  await page.keyboard.press("Tab");
  if (await isOpen()) add("Tab does not close the list");
  if (!(await page.evaluate((element) => element !== document.body && !element?.matches(".k-select-list") && element === document.activeElement, next))) add("Tab on the open list does not go on to the next control");
  return found;
}

/**
 * `select-open`: the list of a dropdown open on /shipped, in the dialog that changes a ticket's status on /board, and for
 * "Tracker" in General with the field as low as it can be pressed, where it must stand above it: it lies inside the
 * window, as wide as its field or wider and not over it, with the mark on the chosen option, and Escape closes it alone.
 * On /shipped also what the keys and a second press do, and there and on /design the space around the closed field's
 * text and arrow. On a phone each option is THUMB high. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function selectOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  const report = (view: string, theme: Theme, width: number, problems: readonly Problem[]) => {
    for (const p of problems) lines.push(`${view} ${theme} ${width} select-open ${p.selector} ${p.detail}`);
    console.log(`select-open ${view} ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  };
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      for (const { view, field, low } of SELECT_CASES) {
        const problems = await readPage(browser, view, theme, width, async (page) => {
          const found: Problem[] = [];
          const dialog = view === "/board";
          try {
            if (dialog) {
              await page.locator(`.now-ticket[title="${BOARD_TICKET}"]`).first().click({ timeout: STEP_MS });
              await page.locator(".k-side-panel").getByRole("button", { name: "Change", exact: true }).click({ timeout: STEP_MS });
            }
            await page.locator(field).waitFor({ timeout: STEP_MS });
            if (low) await toLowest(page, field, width);
            else await intoSight(page.locator(field), { timeout: STEP_MS });
            if (view === "/shipped") found.push(...(await page.evaluate(closedFieldProblems, false)));
            await page.locator(field).click({ timeout: STEP_MS });
          } catch {
            return [...found, { selector: field, detail: "cannot be reached or pressed" }];
          }
          await settle(page);
          found.push(...(await page.evaluate(openListProblems, { field, above: low, least: width <= 720 ? THUMB : 0 })));
          await page.evaluate(axeCore.source);
          for (const [check, list] of [
            ["page-scroll", await page.evaluate(pageScroll)],
            ["clipped", await page.evaluate(clipped)],
            ["axe", await page.evaluate(axeCheck)],
          ] as const) found.push(...list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })));
          await page.keyboard.press("Escape");
          await settle(page);
          if ((await page.locator(".k-select-list:popover-open").count()) > 0) found.push({ selector: field, detail: "Escape does not close the list" });
          if (dialog && (await page.locator("dialog[open]").count()) === 0) found.push({ selector: "dialog", detail: "Escape closes the dialog with the list" });
          if (view === "/shipped") found.push(...(await selectKeyProblems(page, field)));
          return found;
        });
        report(view, theme, width, problems);
      }
      report("/design", theme, width, await readPage(browser, "/design", theme, width, (page) => page.evaluate(closedFieldProblems, true)));
    }
  }
  return lines;
}

/** The kinds of `details` on the Improve tab. */
const IMPROVE_DETAILS = [".improve-more", ".improve-handled", ".improve-runs", ".improve-scorecard", ".improve-digest"] as const;

/** Presses Tab until `target` has the focus; false when it never does. */
async function tabTo(page: Page, target: Locator): Promise<boolean> {
  for (let presses = 0; presses < 150; presses++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return true;
  }
  return false;
}

/** Ticks F1 and F3 with Tab and Space, looks at where the bar stands while a control in the middle of the list has the focus, and goes on with Tab to each button of the bar. */
async function tickTwo(page: Page): Promise<Problem[]> {
  const found: Problem[] = [];
  const all = page.locator(".improve-select-all input");
  if ((await all.count()) === 0) return [{ selector: ".improve-select-all input", detail: "does not show" }];
  await page.locator(".improve-finding").first().scrollIntoViewIfNeeded();
  await all.focus();
  for (const id of ["F1", "F3"]) {
    const box = page.getByRole("checkbox", { name: `Select ${id}`, exact: true });
    if ((await box.count()) === 0) return [...found, { selector: ".improve-select", detail: `${id} has no checkbox` }];
    if (!(await tabTo(page, box))) found.push({ selector: ".improve-select", detail: `Tab does not reach the checkbox of ${id}` });
    await page.keyboard.press("Space");
    if (!(await box.isChecked())) found.push({ selector: ".improve-select", detail: `Space does not tick ${id}` });
  }
  await page.locator(".improve-finding").nth(6).locator("button").last().focus();
  await settle(page);
  found.push(...(await page.evaluate(saveBarProblems, { selector: ".improve-bar", within: ".improve-finding" })));
  for (const name of ["Make one ticket", "Dismiss", "Clear the selection"]) {
    const button = page.locator(".improve-bar").getByRole("button", { name, exact: true });
    if ((await button.count()) === 0 || !(await tabTo(page, button))) found.push({ selector: ".improve-bar", detail: `Tab does not reach ${name}` });
  }
  return found;
}

/**
 * `improve-open`: /system?tab=improve at 360px with "Show more" pressed, every `details` open and two findings of two
 * repos ticked with the keys alone (`tickTwo`), so that the bar of the selected ones shows, must not scroll sideways, let nothing past its edge, and break no axe rule; each kind of `details` is there, its buttons, summaries
 * and filters are THUMB high, the label of each checkbox is so in height and width, and Start triage is as wide as the tab. The view's own check sees them closed. Not in
 * CHECKS, so known-issues.json cannot allowlist it.
 */
async function improveOpenProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  const view = "/system?tab=improve";
  for (const theme of THEMES) {
    const problems = await readPage(browser, view, theme, 360, async (page) => {
      const found: Problem[] = [];
      try {
        // The digest comes from a request of its own.
        await page.locator(".improve-digest").waitFor({ timeout: STEP_MS });
      } catch {
        // Reported below, as any other kind that is missing.
      }
      // Measured here, since the press takes it away; lowControls reports it when it is missing.
      const more = "role=button[name=/^Show more/]";
      found.push(...(await lowControls(page, more)));
      if ((await page.locator(more).count()) > 0) await page.locator(more).click({ timeout: STEP_MS });
      await page.evaluate(() => {
        for (const details of document.querySelectorAll<HTMLDetailsElement>("[role=tabpanel] details")) details.open = true;
      });
      await settle(page);
      found.push(...(await tickTwo(page)));
      for (const label of await page.locator(".improve-select-all label, .improve-select label").all()) {
        const box = await label.boundingBox();
        if (box === null || box.height < THUMB || box.width < THUMB) found.push({ selector: ".improve-select label", detail: `${box?.width}px by ${box?.height}px, under ${THUMB}px` });
      }
      for (const selector of IMPROVE_DETAILS) if ((await page.locator(`${selector}[open]`).count()) === 0) found.push({ selector, detail: "details: the page has none" });
      for (const selector of ["[role=tabpanel] button", "[role=tabpanel] summary", ".improve-filters .k-select", ".improve-filters input"]) found.push(...(await lowControls(page, selector)));
      const start = await page.getByRole("button", { name: "Start triage" }).boundingBox();
      const tab = await page.locator("[role=tabpanel] > .view").boundingBox();
      if (start === null || tab === null) found.push({ selector: ".improve-start", detail: "width: Start triage does not show" });
      else if (start.width < tab.width - 1) found.push({ selector: ".improve-start", detail: `width: Start triage is ${start.width}px wide, under the tab's ${tab.width}px` });
      await toEnd(page, 360);
      const checks: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      await page.evaluate(axeCore.source);
      checks.push(["axe", await page.evaluate(axeCheck)]);
      return [...found, ...checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })))];
    });
    for (const p of problems) lines.push(`${view} ${theme} 360 improve-open ${p.selector} ${p.detail}`);
    console.log(`improve-open ${view} ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/**
 * `health-links`: /system?tab=health at 360px must have a check that links to a setting, each such link THUMB high, and
 * must not scroll sideways or let anything past its edge. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function healthLinkProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  const view = "/system?tab=health";
  for (const theme of THEMES) {
    const problems = await readPage(browser, view, theme, 360, async (page) => {
      const found: Problem[] = [];
      try {
        await page.locator(".health-setting").first().waitFor({ timeout: STEP_MS });
      } catch {
        found.push({ selector: ".health-setting", detail: "no check links to a setting" });
      }
      await settle(page);
      found.push(...(await lowControls(page, ".health-setting")));
      await toEnd(page, 360);
      const checks: Array<[string, Problem[]]> = [
        ["page-scroll", await page.evaluate(pageScroll)],
        ["escapes", await page.evaluate(escapes)],
      ];
      return [...found, ...checks.flatMap(([check, list]) => list.map((p) => ({ selector: p.selector, detail: `${check}: ${p.detail}` })))];
    });
    for (const p of problems) lines.push(`${view} ${theme} 360 health-links ${p.selector} ${p.detail}`);
    console.log(`health-links ${view} ${theme} 360: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  }
  return lines;
}

/**
 * `health-fixes`: /system?tab=health at 360 and 1280px with every automatic fix shown and open must not scroll sideways,
 * let nothing past its edge and break no axe rule; at 360px its summaries, links and button are THUMB high. Not in
 * CHECKS, so known-issues.json cannot allowlist it.
 */
async function healthFixesProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  const view = "/system?tab=health";
  const showAll = ".health-fixes .k-button";
  for (const theme of THEMES) {
    for (const width of [360, 1280]) {
      const problems = await readPage(browser, view, theme, width, async (page) => {
        const found: Problem[] = [];
        try {
          await page.locator(showAll).waitFor({ timeout: STEP_MS });
        } catch {
          return [{ selector: showAll, detail: "Show all does not show" }];
        }
        await settle(page);
        if (width === 360) found.push(...(await lowControls(page, showAll)));
        await page.locator(showAll).click();
        await page.evaluate(() => {
          for (const details of document.querySelectorAll<HTMLDetailsElement>(".health-fixes details")) details.open = true;
        });
        await settle(page);
        const rows = await page.locator(".health-fixes details[open]").count();
        if (rows < 12) found.push({ selector: ".health-fixes details", detail: `rows: ${rows} open, under 12` });
        if (width === 360) for (const selector of [".health-fixes summary", ".health-fixes a"]) found.push(...(await lowControls(page, selector)));
        return [...found, ...(await layoutProblems(page, width))];
      });
      for (const p of problems) lines.push(`${view} ${theme} ${width} health-fixes ${p.selector} ${p.detail}`);
      console.log(`health-fixes ${view} ${theme} ${width}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
    }
  }
  return lines;
}

/**
 * `sbom-download`: a press on a download button of /system?tab=sboms saves the document under its name, with the
 * page's own Content-Security-Policy. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function sbomDownloadProblems(browser: Browser): Promise<string[]> {
  const view = "/system?tab=sboms";
  const button = "CycloneDX of web/package-lock.json in klyro-sh/klyro";
  const wanted = "klyro-sh-klyro-1a2b3c4-web-package-lock.json.cdx.json";
  const { context, page, errors } = await open(browser, "light", 1280);
  const problems: Problem[] = [];
  try {
    await context.route(`${ORIGIN}/**`, (route) => answer(route, view, `${view} light 1280 (download)`));
    await page.goto(`${ORIGIN}${view}`, { waitUntil: "networkidle" });
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: STEP_MS }), page.getByRole("button", { name: button, exact: true }).click({ timeout: STEP_MS })]);
    if (download.suggestedFilename() !== wanted) problems.push({ selector: button, detail: `name: ${download.suggestedFilename()}, not ${wanted}` });
    const text = await readFile(await download.path(), "utf8");
    if (text !== `${JSON.stringify(SBOM_DOCUMENT, null, 2)}\n`) problems.push({ selector: button, detail: `content: ${text.slice(0, 80)}` });
  } catch (error) {
    problems.push({ selector: button, detail: `no file arrived: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` });
  } finally {
    await context.close();
  }
  problems.push(...errors.map((detail) => ({ selector: button, detail })));
  console.log(`sbom-download ${view} light 1280: ${problems.length === 0 ? "ok" : `${problems.length} failed`}`);
  return problems.map((p) => `${view} light 1280 sbom-download ${p.selector} ${p.detail}`);
}

/** What phone.ts needs of this file. */
function phoneTools(browser: Browser): PhoneTools {
  return {
    origin: viewOrigin(PHONE_VIEW),
    // No isMobile: with it Chrome zooms out a page that is too wide, and page-scroll could miss it.
    open: (theme) => open(browser, theme, PHONE_WIDTH, { height: PHONE_HEIGHT, touch: true }),
    answer: (route, label) => answer(route, PHONE_VIEW, label),
    settle,
    toEnd: (page) => toEnd(page, PHONE_WIDTH),
  };
}

/**
 * `phone-run`: the portal gone through by touch on a phone, in both themes: each place of PHONE_PLACES from the bar or
 * More, with its items, tabs and details open, then the dialog of each action there. An action that no place opens is a
 * problem too. Not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function phoneProblems(browser: Browser): Promise<string[]> {
  const lines: string[] = [];
  for (const theme of THEMES) {
    const reports = await phoneRun(phoneTools(browser), theme, PHONE_PLACES, OPENED_ACTIONS);
    for (const { path, opened, problems } of reports) {
      for (const p of problems) lines.push(`${path} ${theme} ${PHONE_WIDTH} phone-run ${p.selector} ${p.check}: ${p.detail}`);
      console.log(`phone-run ${path} ${theme} ${PHONE_WIDTH}: ${problems.length === 0 ? "ok" : `${problems.length} failed`}${opened.length === 0 ? "" : `, opened ${opened.join(", ")}`}`);
    }
    const opened = new Set(reports.flatMap((r) => r.opened));
    for (const { name, place } of OPENED_ACTIONS) if (!opened.has(name)) lines.push(`${place} ${theme} ${PHONE_WIDTH} phone-run ${name} dialog: was not opened and closed`);
  }
  return lines;
}

/** What the self-test page must have `thumb` and `field-text` report, by id, and nothing else whose id starts with `fine-`. */
const LOW_TARGETS = ["#low-button", "#low-list-link", "#low-dated-link", "#low-checkbox"] as const;
const SMALL_FIELDS = ["#small-field"] as const;
/** Where the self-test sends a page of the run: an address nobody can have. */
const STRAY_URL = "https://example.invalid/";

/** What `phone-run` does not say of an action that is wrong on purpose. Its style goes in as a constructed sheet, which the page's policy lets through. */
async function brokenActionMissed(browser: Browser, { place, action, style, check, detail }: BrokenAction): Promise<string[]> {
  const tools = phoneTools(browser);
  const open: PhoneTools["open"] = async (theme) => {
    const opened = await tools.open(theme);
    if (style !== undefined) {
      await opened.page.addInitScript((css) => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        document.adoptedStyleSheets = [sheet];
      }, style);
    }
    return opened;
  };
  const before = runErrors.length;
  const reports = await phoneRun({ ...tools, open }, "light", [place], [action]);
  const problems = reports.flatMap((r) => r.problems);
  const missed: string[] = [];
  if (!problems.some((p) => p.check === check && p.detail.startsWith(detail))) {
    missed.push(`webcheck self-test: phone-run said "${problems.map((p) => `${p.check}: ${p.detail}`).join("; ")}" of ${action.name}, not "${check}: ${detail}"`);
  }
  // Its fixture answers, so only the run's own look at what is sent can tell.
  if (runErrors.length > before) missed.push(`webcheck self-test: ${action.name} asked for what has no fixture: ${runErrors.slice(before).join("; ")}`);
  return missed;
}

/** What `phone-run` and its two checks fail to report on the self-test page, on wrong tables, and for a request that leaves the origin. */
async function phoneSelfTest(browser: Browser): Promise<string[]> {
  const missed: string[] = [];
  const found = await readPage(browser, "/__webcheck/broken", "light", 360, async (page) => ({
    thumb: { problems: await page.evaluate(lowTargets, THUMB), wanted: LOW_TARGETS },
    "field-text": { problems: await page.evaluate(smallFieldText, 16), wanted: SMALL_FIELDS },
  }));
  for (const [name, { problems, wanted }] of Object.entries(found)) {
    const named = problems.map((p) => p.selector);
    for (const id of wanted) if (!named.includes(id)) missed.push(`webcheck self-test: ${name} did not report ${id}`);
    for (const id of named) if (id.startsWith("#fine-")) missed.push(`webcheck self-test: ${name} reported ${id}, which is right`);
  }

  const tools = phoneTools(browser);
  const reports = await phoneRun(tools, "light", BROKEN_PLACES, []);
  BROKEN_STEPS.forEach((wanted, i) => {
    const report = reports[i];
    const steps = report?.problems.filter((p) => p.check === "step").map((p) => p.detail) ?? [];
    if (steps.join("; ") !== (wanted ?? "")) missed.push(`webcheck self-test: phone-run said "${steps.join("; ")}" of ${BROKEN_PLACES[i]?.path}, not "${wanted ?? ""}"`);
    if (wanted === undefined && (report?.measured ?? 0) === 0) missed.push(`webcheck self-test: phone-run did not check ${BROKEN_PLACES[i]?.path} after the places that failed`);
  });
  for (const broken of BROKEN_ACTIONS) missed.push(...(await brokenActionMissed(browser, broken)));
  if (!(await strayProblems(tools, STRAY_URL)).some((p) => p.check === "origin" && p.detail === `asked for ${STRAY_URL}`)) missed.push(`webcheck self-test: origin did not report ${STRAY_URL}`);
  return missed;
}

function line(f: Failure): string {
  return `${f.path} ${f.theme} ${f.width} ${f.check} ${f.selector} ${f.detail}`;
}

/** The rules of `navigation` the self-test page must break at each width: the sidebar's, then the bar's. */
const NAVIGATION_RULES: ReadonlyArray<readonly [number, readonly string[]]> = [
  [1280, ["header-width", "header-left", "header-height", "link-lines", "more-hidden"]],
  [360, ["header-bottom", "focus-room", "link-count", "link-row", "link-lines", "view-above"]],
];

/** What the self-test page must report: each check, and the element it must name (any for console). */
const SELF_TEST_EXPECTS: ReadonlyArray<{ check: CheckName; selector?: string; detail?: string }> = [
  { check: "page-scroll", selector: "#wide" },
  { check: "escapes", selector: "#wide" },
  { check: "clipped", selector: "#clip" },
  { check: "overlap", selector: "#overlap-a" },
  { check: "axe", selector: "#grey", detail: "color-contrast" },
  { check: "console" },
];

async function selfTest(browser: Browser): Promise<string[]> {
  const found = await checkPage(browser, "/__webcheck/broken", "light", 360);
  const missed = SELF_TEST_EXPECTS.filter(
    (e) =>
      !found.some(
        (f) => f.check === e.check && (e.selector === undefined || f.selector === e.selector) && (e.detail === undefined || f.detail.startsWith(e.detail)),
      ),
  ).map((e) => `webcheck self-test: ${e.check} did not fire`);
  for (const [width, rules] of NAVIGATION_RULES) {
    const broken = await readPage(browser, "/__webcheck/broken", "light", width, async (page) => {
      await toEnd(page, width);
      return page.evaluate(navigationProblems);
    });
    for (const rule of rules) if (!broken.some((p) => p.detail.startsWith(`${rule}:`))) missed.push(`webcheck self-test: navigation ${rule} did not fire at ${width}`);
  }
  // The self-test page has no Archivo, no link in a text, no open dialog and a setting with its control under its name, so each of these must report it.
  const look = await readPage(browser, "/__webcheck/broken", "light", 360, async (page) => ({
    font: await page.evaluate(fontMissing),
    "link-underline": await page.evaluate(textLinkUnderline),
    "control-beside": await page.evaluate(controlBeside, "timeZone"),
    "action-dialog": await page.evaluate(dialogProblems),
  }));
  for (const [name, found] of Object.entries(look)) if (found.length === 0) missed.push(`webcheck self-test: ${name} did not fire`);
  const tabs = await readPage(browser, "/__webcheck/broken", "light", 360, (page) => page.evaluate(tabProblems, [".k-demo-none *"]));
  for (const rule of TAB_RULES) if (!tabs.some((p) => p.detail.startsWith(`${rule}:`))) missed.push(`webcheck self-test: tabs ${rule} did not fire`);
  // Nor has it the code reviewer's runtime select.
  if (!(await helperRuntimeAt(browser, "/__webcheck/broken", 360)).some((l) => l.includes(" helper-runtime "))) missed.push("webcheck self-test: helper-runtime did not fire");
  const lists: string[] = [];
  for (const width of [360, 1280]) {
    const found = await readPage(browser, "/__webcheck/broken", "light", width, (page) => listDetailProblems(page, "/__webcheck/broken", width));
    lists.push(...found.map((p) => `${p.selector} ${p.detail}`));
  }
  for (const wanted of LIST_DETAIL_EXPECTS) if (!lists.includes(wanted)) missed.push(`webcheck self-test: list-detail did not report: ${wanted}`);
  for (const l of lists) if (l.endsWith("the demo is missing")) missed.push(`webcheck self-test: list-detail found no demo: ${l}`);
  // With xterm's own black put back, `terminal-frame` must see it on each of these sides; a session that does not open reports none.
  const frame = await liveFrameProblems(browser, "light", 360, { black: true });
  for (const side of ["top", "bottom", "left"]) {
    if (!frame.some((p) => p.detail.startsWith(`${side}: `) && p.detail.includes("the first rgb(0, 0, 0) "))) missed.push(`webcheck self-test: terminal-frame did not report a black pixel on the ${side}`);
  }
  missed.push(...(await phoneSelfTest(browser)));
  return missed;
}

/** One picture of `page` as the shot of `path` shows it. */
function shotOf(page: Page, path: string): Promise<Buffer> {
  return page.screenshot({ fullPage: fullPageShot(path), animations: "disabled", caret: "hide", scale: "css", mask: SHOT_MASK.map((s) => page.locator(s)) });
}

/** One shot's outcome: its summary row, and the problem line a failed one adds. */
async function recordShot(path: string, theme: Theme, width: number, taken: { shot: Uint8Array; stable: boolean }): Promise<{ result: ShotResult; problem?: string }> {
  const name = shotName(path, theme, width);
  const rel = `web/e2e/screenshots/${name}.png`;
  let outcome: Outcome;
  let detail: string;
  let problem: string;
  let baseline: Buffer | undefined;
  let diff: Buffer | undefined;
  if (!taken.stable) {
    outcome = "unstable";
    detail = "unstable: two shots in a row differ";
    problem = detail;
  } else {
    try {
      baseline = await readFile(join(SHOTS_DIR, `${name}.png`));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (baseline === undefined) {
      outcome = "missing";
      detail = "no baseline";
      problem = `no baseline ${rel}`;
    } else {
      const unusable = baselineError(rel, baseline);
      if (unusable !== undefined) throw new Error(unusable);
      const result = comparePng(taken.shot, baseline);
      if (result.kind === "same") {
        outcome = "same";
        detail = "";
        problem = "";
      } else if (result.kind === "size") {
        const a = `${result.actual.width}x${result.actual.height}`;
        const e = `${result.expected.width}x${result.expected.height}`;
        outcome = "size";
        detail = `is ${a}, the baseline ${e}`;
        problem = `is ${a}, ${rel} is ${e}`;
      } else {
        outcome = "differs";
        detail = `${result.pixels} pixels differ (max delta ${result.maxDelta})`;
        problem = `differs from ${rel}: ${detail}`;
        diff = result.diff;
      }
    }
  }
  const bytes: Record<string, Uint8Array | undefined> = { [`${name}.png`]: taken.shot, [`${name}.expected.png`]: baseline, [`${name}.diff.png`]: diff };
  for (const file of outFiles(name, outcome)) {
    const data = bytes[file];
    if (data !== undefined) await writeFile(join(OUT_DIR, file), data);
  }
  const result = { name, outcome, detail };
  return outcome === "same" ? { result } : { result, problem: `${path} ${theme} ${width} screenshot ${problem}` };
}

/** The entries of the baseline folder, or undefined when there is none. */
async function baselineEntries(): Promise<string[] | undefined> {
  try {
    return await readdir(SHOTS_DIR);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Views the navigation does not link to: the System page's other tabs, `/design`, the two sign-in screens, the page that approves an OAuth client, the Inbox with nothing waiting, the approval of a draft and the sign-ins to a runtime and to GitHub. `viewAddress` has the address of each that does not open at its own name. */
export const UNLISTED_VIEWS = ["/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/design", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"] as const;

/** The paths to check: `nav` in order, then each of UNLISTED_VIEWS that `nav` does not already hold. */
export function checkedPaths(nav: readonly string[]): string[] {
  return [...nav, ...UNLISTED_VIEWS.filter((v) => !nav.includes(v))];
}

/** The views, as the app's own navigation lists them. */
async function views(browser: Browser): Promise<string[]> {
  const { context, page } = await open(browser, "light", 1280);
  try {
    await context.route(`${ORIGIN}/**`, (route) => answer(route, "/board", "/board (reading the views)"));
    await page.goto(`${ORIGIN}/board`, { waitUntil: "networkidle" });
    const hrefs = await page.locator('nav[aria-label="Views"] a').evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
    return hrefs.filter((h) => h.startsWith("/"));
  } finally {
    await context.close();
  }
}

async function main(): Promise<number> {
  server = await loadServer();
  const known: KnownIssue[] = KnownIssues.parse(JSON.parse(await readFile(`${E2E_DIR}known-issues.json`, "utf8")));
  const used = new Set<KnownIssue>();
  const problems: string[] = [];

  const browser = await launch();
  try {
    const self = await selfTest(browser);
    if (self.length > 0) {
      for (const p of self) console.error(p);
      return 1;
    }
    console.log("webcheck self-test: every check fired");

    const compared = screenshotsCompared(process.platform, process.env);
    const shots: ShotResult[] = [];
    if (compared) {
      await rm(OUT_DIR, { recursive: true, force: true });
      await mkdir(OUT_DIR, { recursive: true });
    } else {
      console.log("webcheck screenshots: skipped (compared on Linux in GitHub Actions only)");
    }
    const shotPaths: readonly string[] = SHOT_PATHS;

    const nav = await views(browser);
    if (nav.length === 0) problems.push('webcheck: found no views under nav[aria-label="Views"]');
    const paths = checkedPaths(nav);
    problems.push(...shotListProblems(compared, SHOT_PATHS, paths));
    for (const path of paths) {
      for (const theme of THEMES) {
        for (const width of WIDTHS) {
          const taken: { value?: { shot: Uint8Array; stable: boolean } } = {};
          const shoot =
            compared && shotPaths.includes(path)
              ? async (page: Page) => {
                  taken.value = await stableShot(() => shotOf(page, path));
                }
              : undefined;
          const failures = await checkPage(browser, path, theme, width, shoot);
          if (taken.value !== undefined) {
            const { result, problem } = await recordShot(path, theme, width, taken.value);
            shots.push(result);
            if (problem !== undefined) {
              problems.push(problem);
              console.error(problem);
            }
          }
          const { fresh, allowed, matched } = matchKnownIssues(failures, known);
          for (const entry of matched) used.add(entry);
          for (const f of fresh) {
            problems.push(line(f));
            console.error(line(f));
          }
          console.log(`${path} ${theme} ${width}: ${fresh.length === 0 ? "ok" : `${fresh.length} failed`}${allowed > 0 ? `, ${allowed} known` : ""}`);
        }
      }
    }

    for (const l of await lookProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await wideProblems(browser, paths)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await memoryOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await environmentsOpenProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await runtimeFormProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await boardOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await boardSearchProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await longHoldProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await longQuestionProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await shippedOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await releaseOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await checkNowProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await inboxOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await inboxCommandsProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await inboxItemProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await inboxEmptyProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await studioProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await sessionOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await sessionListProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }

    const shootTerminal: TakeTerminalShot = async (path, page, theme) => {
      await page.evaluate(() => scrollTo(0, 0));
      const { result, problem } = await recordShot(path, theme, TERMINAL_SHOT_WIDTH, await stableShot(() => shotOf(page, path)));
      shots.push(result);
      if (problem !== undefined) {
        problems.push(problem);
        console.error(problem);
      }
    };
    for (const l of await terminalFrameProblems(browser, compared ? shootTerminal : undefined)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await actionDialogProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }
    for (const l of await sectionEditProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await selectOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await healthLinkProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await healthFixesProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await improveOpenProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await sbomDownloadProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await helperRuntimeProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await settingsSectionProblems(browser, compared)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await tailscaleProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    for (const l of await phoneProblems(browser)) {
      problems.push(l);
      console.error(l);
    }

    if (compared) {
      for (const file of staleShots(await baselineEntries(), allShots())) {
        shots.push({ name: file, outcome: "stale", detail: "stale baseline: no shot of this run" });
        const l = `stale screenshot: web/e2e/screenshots/${file}`;
        problems.push(l);
        console.error(l);
      }
      await appendSummary(process.env, summaryMarkdown(shots, browser.version()));
      console.log(`webcheck screenshots: ${shots.filter((s) => s.outcome === "same").length} of ${shots.length} match`);
    }
  } finally {
    await browser.close();
  }

  problems.push(...staleKnownIssues(known, used));
  for (const e of runErrors) problems.push(e);
  if (problems.length === 0) {
    console.log("webcheck: every view passed");
    return 0;
  }
  console.error(`\nwebcheck: ${problems.length} problem(s):`);
  for (const p of problems) console.error(p);
  return 1;
}

// Run only as the entry point, so test/webcheck.test.ts can import the matching without starting Chrome.
if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
