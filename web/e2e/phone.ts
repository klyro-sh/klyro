/**
 * `phone-run`: goes through the portal by touch as the owner does on a phone, over Tailscale with `remote.full` on: from
 * the bar and More to each place, to an open item and back, and measures everything there is to tap. At each place it then
 * opens the dialog of every action of PHONE_ACTIONS there and cancels it: nothing may be sent but a preview. check.ts starts it
 * and hands it what it needs of its own (`PhoneTools`), since an import the other way round would be a circle.
 *
 * Node runs this file with type stripping, so relative imports use `.ts`.
 */

import type { BrowserContext, Locator, Page, Request, Route } from "playwright-core";
import type { ActionRequest } from "../../src/web/shared-actions.ts";
import { EDITED_TICKET, LONG_REF, LONG_TITLE, MISUSED_SECRET, NEW_DEVICE, OPEN_SESSION, RELEASE_DUE, sessionScreen, TRACK, UNSIGNED_DECISION } from "./fixtures.ts";
import { dialogProblems, escapes, hiddenFieldText, lowTargets, navigationProblems, pageScroll, type Problem, smallFieldText } from "./page-checks.ts";
import type { Theme } from "./screenshots.ts";
import { chooseOption } from "./select.ts";

export const PHONE_WIDTH = 390;
export const PHONE_HEIGHT = 844;
/** The view whose address, origin and fixtures the run has (check.ts). */
export const PHONE_VIEW = "/phone";
/** The least height of a control a thumb must hit, in px. */
export const THUMB = 44;
/** The least text size of a field that iOS does not zoom into, in px. */
const FIELD_TEXT = 16;
/** How long one step of the run may take. */
const STEP_MS = 5_000;

/** Something the run opens in a place's list with a tap, and closes with Back. */
export interface PhoneItem {
  /** What a problem calls it. */
  readonly name: string;
  /** Its row; the first match counts. */
  readonly row: string;
  /** What shows once it is open. */
  readonly shows: readonly string[];
  /**
   * The Back of an item that is a page of its own, with an address. It is then opened twice, and closed with this Back and
   * with the browser's: each time it opens at its top with the focus on Back, and leaves the focus on its row, in sight.
   */
  readonly back?: string;
  /** A field of the open item that stands out of sight, whose text must be as large as any other's. */
  readonly hiddenField?: string;
  /** Every `details` this finds in the open item is opened with a tap, and the item is then measured again; none is a problem. */
  readonly details?: string;
  /** What is changed in the open item by touch and, once it is measured so, undone again. */
  readonly changes?: { readonly make: (page: Page) => Promise<void>; readonly undo: (page: Page) => Promise<void> };
}

/** What a place or a tab must show before it is checked, and what is opened there. */
interface PhoneScreen {
  /** Its address: a path and its query. */
  readonly path: string;
  /** Elements of its own content. */
  readonly content: readonly string[];
  /** Every `details` this finds is opened; none is a problem. */
  readonly details?: string;
}

export interface PhonePlace extends PhoneScreen {
  readonly from: "load" | "bar" | "more";
  /** A form behind a button: the button's name, and what shows once it is pressed. */
  readonly form?: { readonly button: string; readonly shows: string };
  /** A search on the place: its field, a word to type and what shows then. The field is emptied before an item is opened. */
  readonly search?: { readonly field: string; readonly word: string; readonly shows: string };
  readonly items?: readonly PhoneItem[];
  readonly tabs?: ReadonlyArray<PhoneScreen & { readonly name: string }>;
}

/** The row of a section in Settings' list, the last one, and a section's Back. */
const sectionRow = (id: string) => `.setting-sections > .k-link-row[href="/settings?section=${id}"]`;
const LAST_SECTION = sectionRow("history");
const SECTION_BACK = ".setting-back";

/** A section of Settings, opened from the list; `details` are those in it. */
const section = (id: string, name: string, details?: string): PhoneItem => ({
  name: `the section ${name}`,
  row: sectionRow(id),
  shows: [`main h1:text-is("${name}")`, SECTION_BACK],
  back: SECTION_BACK,
  ...(details === undefined ? {} : { details }),
});
/** The closed part at the end of General. */
const CONFIG_FILE = '.settings-body > div:not([hidden]) .setting-config > summary:text-is("Config file")';
/** What a section holds one press away: its tracks or roles, General's part Config file with the file in it, and More of each row. */
const SECTION_DETAILS = ".settings-body > div:not([hidden]) details";

const withConfigFile = (item: PhoneItem): PhoneItem => ({ ...item, shows: [...item.shows, CONFIG_FILE] });

const BAR = ".setting-bar";

/** Two unsaved changes in General, for the bar that has the one Save. */
const TWO_CHANGES: NonNullable<PhoneItem["changes"]> = {
  make: (page) =>
    step(BAR, "two changes in General do not show in the bar", async () => {
      await page.getByRole("button", { name: "Increase Most workers at once", exact: true }).tap({ timeout: STEP_MS });
      const zone = page.getByLabel("Time zone", { exact: true });
      await zone.tap({ timeout: STEP_MS });
      await zone.fill("Europe/London", { timeout: STEP_MS });
      await page.locator(`${BAR} summary:text-is("All 2 changes")`).tap({ timeout: STEP_MS });
      await page.locator(`${BAR} li button`).nth(1).waitFor({ timeout: STEP_MS });
    }),
  undo: (page) =>
    step(BAR, "the two changes in General cannot be undone", async () => {
      // One in the bar, the other in its row.
      await page.locator(BAR).getByRole("button", { name: "Undo", exact: true }).tap({ timeout: STEP_MS });
      await page.locator(`${BAR} li`).first().waitFor({ state: "detached", timeout: STEP_MS });
      await page.getByRole("button", { name: "Undo Most workers at once", exact: true }).tap({ timeout: STEP_MS });
      await page.locator(BAR).waitFor({ state: "detached", timeout: STEP_MS });
    }),
};

/** A pressed switch in Housekeeping, which waits in the bar as every other change does. */
const SWITCH = '.settings-body > div:not([hidden]) [data-setting="janitor.docker"] [role=switch]';
const PRESSED_SWITCH: NonNullable<PhoneItem["changes"]> = {
  make: (page) =>
    step(BAR, "a pressed switch in Housekeeping does not show in the bar", async () => {
      await page.locator(SWITCH).tap({ timeout: STEP_MS });
      await page.locator(`${BAR} code:text-is("klyro config set janitor.docker false")`).waitFor({ timeout: STEP_MS });
    }),
  undo: (page) =>
    step(BAR, "the pressed switch in Housekeeping cannot be undone", async () => {
      await page.locator(BAR).getByRole("button", { name: "Undo", exact: true }).tap({ timeout: STEP_MS });
      await page.locator(BAR).waitFor({ state: "detached", timeout: STEP_MS });
      await page.locator(`${SWITCH}:checked`).waitFor({ timeout: STEP_MS });
    }),
};

export const RELEASE_ITEM: PhoneItem = { name: "the item that a release is due", row: `.inbox .k-row:has-text("${RELEASE_DUE}")`, shows: [".inbox-need"] };
const MERGE_ITEM: PhoneItem = { name: "the item that asks for a merge approval", row: '.inbox .k-row:has-text("Merge Add a short ticket?")', shows: [".inbox-need"] };
const SESSION_ITEM: PhoneItem = {
  name: `the session ${OPEN_SESSION}`,
  row: `.sessions-workspace .k-row:has-text("${LONG_TITLE}")`,
  shows: ['.terminal-status:has-text("Click the terminal to type into")', ".session-keys", ".session-field input"],
  // xterm.js takes the keys through it.
  hiddenField: ".terminal-screen .xterm-helper-textarea",
};

/** The places in the order the run goes through them. */
export const PHONE_PLACES: readonly PhonePlace[] = [
  {
    from: "load",
    path: "/inbox",
    content: [".inbox-batch", '.inbox .k-row:has-text("Merge Add a short ticket?")'],
    items: [
      { name: "the trust decision", row: '.inbox .k-row:has-text("Trust the folder of the worker on the release check?")', shows: [".inbox-decision"] },
      MERGE_ITEM,
    ],
  },
  { from: "bar", path: "/board", content: [".now-phone .now-ticket"], items: [{ name: "the first ticket", row: ".now-ticket", shows: [".k-side-panel .k-link-row"] }] },
  {
    from: "bar",
    path: "/sessions",
    content: [".sessions-workspace .k-row"],
    items: [SESSION_ITEM],
  },
  { from: "bar", path: "/more", content: [".more-places", ".more .away-line .k-button"] },
  { from: "more", path: "/shipped", content: [".shipped-row"], items: [{ name: "the first item", row: ".shipped-row", shows: [".k-side-panel .k-facts"] }] },
  { from: "more", path: "/memory", content: [".memory-item"], form: { button: "Add a ruling", shows: ".memory-form" }, details: ".memory-details" },
  {
    from: "more",
    path: "/system?tab=health",
    content: ["[role=tablist]"],
    tabs: [
      // The last job's output, and on Improve the digest, come with a request of their own.
      { name: "Health", path: "/system?tab=health", content: [".health-needs", '[aria-labelledby="maintenance"] .k-card > details'], details: "[role=tabpanel] details" },
      { name: "Updates", path: "/system?tab=updates", content: [".updates-list", ".view .k-card > details"], details: "[role=tabpanel] details" },
      { name: "Improve", path: "/system?tab=improve", content: [".improve-start", ".improve-digest"], details: "[role=tabpanel] details" },
      { name: "Activity", path: "/system?tab=activity", content: [".activity-filters", ".activity-list > li"] },
      { name: "SBOMs", path: "/system?tab=sboms", content: [".sboms-lockfiles > li"] },
    ],
  },
  {
    from: "more",
    path: "/settings",
    content: [LAST_SECTION],
    search: { field: ".setting-search input", word: "merge", shows: ".setting-results a" },
    items: [
      { ...withConfigFile(section("general", "General", SECTION_DETAILS)), changes: TWO_CHANGES },
      section("roles", "Roles", SECTION_DETAILS),
      section("tracks", "Tracks", SECTION_DETAILS),
      section("safety", "Safety", SECTION_DETAILS),
      { ...section("housekeeping", "Housekeeping", SECTION_DETAILS), changes: PRESSED_SWITCH },
      section("access", "Access", SECTION_DETAILS),
      section("history", "History", SECTION_DETAILS),
    ],
  },
];

/** One step on the way to an action's dialog. */
type ActionStep =
  /** Opens an item of the place's list. */
  | { readonly item: PhoneItem }
  /** Picks a track, by its ref, in the Board's picker. */
  | { readonly track: string }
  /** Opens a tab of the place, by its name. */
  | { readonly tab: string }
  /** Opens a menu by its button's name, and measures it. The next tap is on an item of it. */
  | { readonly menu: string }
  /** Taps a button by its name. The last step is one, and opens the dialog. */
  | { readonly tap: string };

/** A request a dialog sends to show itself: a POST with exactly this body. */
export interface PreviewRequest {
  readonly path: string;
  readonly body: Readonly<Record<string, string | number | boolean>>;
}

/** How the run opens an action's dialog. */
export interface PhoneAction {
  /** The path of its place in PHONE_PLACES. */
  readonly place: string;
  readonly steps: readonly ActionStep[];
  /** A part of the dialog's title. */
  readonly title: string;
  /** What the dialog must show before it is measured, where it reads something first. */
  readonly shows?: string;
  /** What it may send, from the tap that opens it until it is closed. */
  readonly sends?: PreviewRequest;
  /** The button that closes it; Cancel unless it says otherwise. */
  readonly closes?: "Close";
}

const TICKET_ITEM: PhoneItem = { name: "the ticket klyro-sh/klyro#208", row: '.now-ticket:has-text("Start this one first")', shows: [".k-side-panel .now-actions"] };
const TICKET: readonly ActionStep[] = [{ track: TRACK }, { item: TICKET_ITEM }];
const SESSION_MENU: readonly ActionStep[] = [{ item: SESSION_ITEM }, { menu: "More" }];
const IMPROVE = { place: "/system?tab=health", steps: [{ tab: "Improve" }] } as const;
const PREVIEW = '.action-result[aria-label="Preview"] pre';

/** Every action the page has, by its kind, so that a new one with no entry fails the type check: how a phone opens it, or why it has no dialog. */
export const PHONE_ACTIONS: Readonly<Record<ActionRequest["kind"], PhoneAction | { readonly none: string }>> = {
  "track-add": { place: "/board", steps: [{ tap: "Add a track" }], title: "Add a track" },
  "track-remove": { place: "/board", steps: [{ track: TRACK }, { tap: "Remove track" }], title: "Remove " },
  "track-name": { place: "/board", steps: [{ track: TRACK }, { tap: "Rename" }], title: "Rename " },
  "track-pause": { place: "/board", steps: [{ track: TRACK }, { tap: "Pause" }], title: "Pause " },
  // The track with no manager.
  "session-start": { place: "/board", steps: [{ track: LONG_REF }, { tap: "Start manager" }], title: "Start the manager for " },
  "ticket-claim": { place: "/board", steps: [...TICKET, { tap: "Start worker" }], title: "Claim " },
  "session-stop": { place: "/sessions", steps: [{ item: SESSION_ITEM }, { tap: "Stop session" }], title: `Stop ${OPEN_SESSION}` },
  "session-send": { place: "/sessions", steps: [...SESSION_MENU, { tap: "Send a message" }], title: "Send a message to " },
  "session-choose": {
    place: "/sessions",
    steps: [...SESSION_MENU, { tap: "Choose an option" }],
    title: "Choose an option in ",
    shows: PREVIEW,
    sends: { path: "/api/sessions/peek", body: { session: OPEN_SESSION, lines: 30 } },
  },
  // It runs as it opens, so there is nothing left to cancel.
  "session-peek": {
    place: "/sessions",
    steps: [...SESSION_MENU, { tap: "Show the last lines" }],
    title: "The last lines of ",
    shows: '.action-result[aria-label="Result"] pre',
    sends: { path: "/api/sessions/peek", body: { session: OPEN_SESSION, lines: 40 } },
    closes: "Close",
  },
  "ticket-status": { place: "/board", steps: [...TICKET, { tap: "Change" }], title: "Set the status of " },
  "approve-merge": { place: "/inbox", steps: [{ item: MERGE_ITEM }, { tap: "Approve merge" }], title: "Approve the merge of ", shows: 'p:text-is("Your passkey signs this approval.")' },
  "ticket-priority": { place: "/board", steps: [...TICKET, { tap: "Remove priority" }], title: "Remove the priority of " },
  "settle-notice": {
    place: "/inbox",
    steps: [{ item: { name: "the item about a new device", row: `.inbox .k-row:has-text("${NEW_DEVICE}")`, shows: [".inbox-need"] } }, { tap: "It was me" }],
    title: "Confirm this device?",
    shows: 'p:text-is("Your passkey signs this.")',
  },
  "release-not-now": {
    place: "/inbox",
    steps: [{ item: RELEASE_ITEM }, { tap: "Not now" }],
    title: "Put off the release?",
  },
  "settle-misuse": {
    place: "/inbox",
    steps: [{ item: { name: "the item about a misused secret", row: `.inbox .k-row:has-text("${MISUSED_SECRET}")`, shows: [".inbox-need"] } }, { tap: "Settle" }],
    title: "Settle the misuses of ",
  },
  "settle-section-edit": {
    place: "/inbox",
    steps: [{ item: { name: "the item about an edit of an approved section", row: '.inbox .k-row:has-text("Did you make the changes to the approved section")', shows: [".inbox-need"] } }, { tap: "Settle" }],
    title: `Settle the edits of ${EDITED_TICKET}?`,
  },
  "decision-withdraw": {
    place: "/inbox",
    steps: [{ item: { name: "the decision with no signature", row: '.inbox .k-row:has-text("Name the new check?")', shows: [".inbox-decision"] } }, { tap: "Withdraw" }],
    title: `Withdraw ${UNSIGNED_DECISION}?`,
  },
  runner: { place: "/board", steps: [{ tap: "Start ready tickets" }], title: "Start ready tickets now", shows: PREVIEW, sends: { path: "/api/jobs/runner", body: { peek: true } } },
  clerk: { place: "/board", steps: [{ tap: "Check and merge pull requests" }], title: "Check and merge pull requests now", shows: PREVIEW, sends: { path: "/api/jobs/clerk", body: { dryRun: true } } },
  away: { place: "/more", steps: [{ tap: "Turn on" }], title: "Turn away mode on?" },
  "finding-promote": { place: IMPROVE.place, steps: [...IMPROVE.steps, { tap: "Make a ticket: F1" }], title: "Make a ticket from F1" },
  "finding-dismiss": { place: IMPROVE.place, steps: [...IMPROVE.steps, { tap: "Dismiss: F1" }], title: "Dismiss F1" },
  "memory-forget": { place: "/memory", steps: [{ tap: "Retire M-0a1b2c" }], title: "Retire M-0a1b2c" },
  "draft-return": { none: "no link leads to the approval of a draft until klyro-sh/klyro#712; studio-revision in check.ts opens its dialog" },
  "session-attach": { none: "a command to copy, which the page never runs" },
};

/** The actions the run opens, each with its kind as its name. */
export type NamedAction = PhoneAction & { readonly name: string };
export const OPENED_ACTIONS: readonly NamedAction[] = Object.entries(PHONE_ACTIONS).flatMap(([name, action]) => ("none" in action ? [] : [{ name, ...action }]));

/** Whether a request that is no GET is `allowed`: by its path and its whole body, since a preview and its action share a route. */
export function requestAllowed(allowed: PreviewRequest | undefined, method: string, path: string, body: string | null): boolean {
  if (allowed === undefined || method !== "POST" || path !== allowed.path || body === null) return false;
  let sent: unknown;
  try {
    sent = JSON.parse(body);
  } catch {
    return false;
  }
  if (typeof sent !== "object" || sent === null || Array.isArray(sent)) return false;
  const entries = Object.entries(sent);
  return entries.length === Object.keys(allowed.body).length && entries.every(([key, value]) => Object.hasOwn(allowed.body, key) && allowed.body[key] === value);
}

/** What the run needs of check.ts. */
export interface PhoneTools {
  /** The origin the run opens. */
  readonly origin: string;
  /** Opens a page of its own context, in a window of the run's size, with touch. `errors` gets what the page logs or throws. */
  open(theme: Theme): Promise<{ context: BrowserContext; page: Page; errors: string[] }>;
  /** Answers a request to `origin`; `label` names the place in a problem. */
  answer(route: Route, label: string): Promise<void>;
  settle(page: Page): Promise<void>;
  toEnd(page: Page): Promise<void>;
}

/** One problem of a place, with the check that found it; `step` is one that could not be done. */
export interface PhoneProblem extends Problem {
  readonly check: "step" | "page-scroll" | "escapes" | "thumb" | "field-text" | "navigation" | "console" | "origin" | "dialog" | "sent";
}

export interface PlaceReport {
  readonly path: string;
  /** How often the place was measured: as it stands, and with each thing open. */
  readonly measured: number;
  /** The actions whose dialog was opened, checked and closed. */
  readonly opened: readonly string[];
  readonly problems: readonly PhoneProblem[];
}

/** A step that cannot be done, which ends its place. */
class Stuck extends Error {
  readonly selector: string;
  constructor(selector: string, detail: string) {
    super(detail);
    this.selector = selector;
  }
}

/** Does one step. When it cannot be done, the place ends with `detail`, and with the reason when that is not only the time. */
async function step(selector: string, detail: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const reason = error instanceof Error && error.name !== "TimeoutError" ? `: ${error.message.split("\n")[0] ?? ""}` : "";
    throw new Stuck(selector, `${detail}${reason}`);
  }
}

/** A started run: its page, and the problems no check looks for, which wait for the place that takes them. */
interface Run {
  readonly tools: PhoneTools;
  readonly page: Page;
  /** The place the run is at. */
  at: string;
  /** The action whose way the run is on, for a request that is a problem. */
  action: string | undefined;
  /** The one request that is no GET which may be sent now. */
  allowed: PreviewRequest | undefined;
  /** Takes what the page logged, threw, sent and asked of another address since the last call. */
  taken(): PhoneProblem[];
  close(): Promise<void>;
}

async function start(tools: PhoneTools, theme: Theme): Promise<Run> {
  const { context, page, errors } = await tools.open(theme);
  const strays: string[] = [];
  const sent: string[] = [];
  const run: Run = {
    tools,
    page,
    at: "",
    action: undefined,
    allowed: undefined,
    taken: () => [
      ...errors.splice(0).map((detail) => ({ check: "console" as const, selector: "page", detail })),
      ...strays.splice(0).map((url) => ({ check: "origin" as const, selector: "page", detail: `asked for ${url}` })),
      ...sent.splice(0).map((detail) => ({ check: "sent" as const, selector: "page", detail })),
    ],
    close: () => context.close(),
  };
  // The route that is registered last is asked first, so this one gets only what the origin's does not match.
  await context.route("**/*", (route) => {
    strays.push(route.request().url());
    return route.abort();
  });
  await context.route(`${tools.origin}/**`, (route) => {
    const problem = sentProblem(run, route.request());
    if (problem !== undefined) sent.push(problem);
    return tools.answer(route, `${run.at} ${theme} ${PHONE_WIDTH} (phone-run)`);
  });
  // Before the first load: a page takes the route only when it loads after it.
  await page.routeWebSocket(/\/terminal$/, (ws) => {
    let drawn = false;
    ws.onMessage(() => {
      if (!drawn) ws.send(Buffer.from(sessionScreen.screen.replaceAll("\n", "\r\n")));
      drawn = true;
    });
  });
  return run;
}

/** What is wrong with a request: undefined for a GET, and for the preview of the action whose dialog is open. */
function sentProblem({ action, allowed }: Run, request: Request): string | undefined {
  const method = request.method();
  if (method === "GET") return undefined;
  const { pathname, search } = new URL(request.url());
  const body = request.postData();
  if (requestAllowed(allowed, method, pathname + search, body)) return undefined;
  return `sent ${method} ${pathname}${search} ${body ?? "with no body"}${action === undefined ? "" : ` (for ${action})`}`;
}

const barLink = (path: string) => `nav[aria-label="Views"] a[href="${path}"]`;

/** Waits until `screen` shows: its address, a heading, its mark in the bar, its content, and nothing that still loads. */
async function arrive({ page, tools }: Run, screen: PhoneScreen, mark: string, name: string): Promise<void> {
  const shown = (selector: string) => page.locator(selector).first().waitFor({ timeout: STEP_MS });
  const missing = (what: string) => `${name} is not reached: ${what}`;
  await step(screen.path, missing("the address is another"), () => page.waitForURL((url) => url.origin === tools.origin && url.pathname + url.search === screen.path, { timeout: STEP_MS, waitUntil: "commit" }));
  await step("main h1", missing("no heading shows"), () => shown("main h1"));
  await step(mark, missing("the bar does not mark it"), () => shown(mark));
  for (const selector of screen.content) await step(selector, missing("its content does not show"), () => shown(selector));
  await loaded(page, name);
}

/** Waits until nothing in the view still loads. */
async function loaded(page: Page, name: string): Promise<void> {
  await step("main .k-loading", `${name} still loads`, () => page.locator("main .k-loading").first().waitFor({ state: "detached", timeout: STEP_MS }));
}

async function goTo(run: Run, place: PhonePlace): Promise<void> {
  const { page, tools } = run;
  const more = { path: "/more", content: [".more-places"] };
  const tap = (selector: string) => step(selector, `${place.path} is not reached: its link cannot be tapped`, () => page.locator(selector).tap({ timeout: STEP_MS }));
  if (place.from === "load") {
    await step(place.path, `${place.path} is not reached: it does not load`, () => page.goto(`${tools.origin}${place.path}`, { waitUntil: "commit" }));
  } else if (place.from === "bar") {
    await tap(barLink(place.path));
  } else {
    await tap(barLink(more.path));
    await arrive(run, more, `${barLink(more.path)}[aria-current="page"]`, more.path);
    await tap(`.more-places a[href="${place.path}"]`);
  }
  await arrive(run, place, markOf(place), place.path);
}

/** The bar's link while the place is open: its own, or More's for the places behind it. */
const markOf = (place: PhonePlace) => (place.from === "more" ? `${barLink("/more")}[aria-current="true"]` : `${barLink(place.path)}[aria-current="page"]`);

/** Opens every `details` that `selector` finds, each with a tap. An outer one comes before those in it. */
async function openDetails(page: Page, selector: string, name: string): Promise<void> {
  const all = page.locator(selector);
  const count = await all.count();
  if (count === 0) throw new Stuck(selector, `${name} has no details to open`);
  for (let i = 0; i < count; i++) {
    const details = all.nth(i);
    if ((await details.getAttribute("open")) !== null) continue;
    await step(selector, `details ${i + 1} of ${count} on ${name} does not open`, async () => {
      await details.locator(":scope > summary").tap({ timeout: STEP_MS });
      await details.and(page.locator("[open]")).waitFor({ timeout: STEP_MS });
    });
  }
}

/** Waits until `element` itself has the focus, not something in it or around it. */
async function hasFocus(page: Page, element: Locator, selector: string, detail: string): Promise<void> {
  await step(selector, detail, () => element.and(page.locator(":focus")).waitFor({ timeout: STEP_MS }));
}

const focused = (page: Page, selector: string, detail: string) => hasFocus(page, page.locator(selector).first(), selector, detail);

async function openItem({ page, tools }: Run, item: PhoneItem): Promise<void> {
  await step(item.row, `${item.name} does not open`, async () => {
    await page.locator(item.row).first().tap({ timeout: STEP_MS });
    for (const selector of item.shows) await page.locator(selector).first().waitFor({ timeout: STEP_MS });
  });
  await loaded(page, item.name);
  if (item.back === undefined) return;
  await focused(page, item.back, `${item.name} opens with no focus on Back`);
  await tools.settle(page);
  const top = await page.evaluate(() => scrollY);
  if (top !== 0) throw new Stuck(item.back, `${item.name} opens ${top}px down, not at its top`);
}

/** Closes an item that is a page of its own, with its Back or the browser's, and looks where that leaves the owner. */
async function leaveItem({ page, tools }: Run, item: PhoneItem, back: string, by: "Back" | "the browser's Back"): Promise<void> {
  await step(back, `${item.name} does not close with ${by}`, async () => {
    if (by === "Back") await page.locator(back).tap({ timeout: STEP_MS });
    else await page.goBack({ waitUntil: "commit", timeout: STEP_MS });
    await page.locator(back).waitFor({ state: "detached", timeout: STEP_MS });
    await page.locator(item.row).first().waitFor({ timeout: STEP_MS });
  });
  await focused(page, item.row, `${item.name} leaves no focus on its row after ${by}`);
  await tools.settle(page);
  const row = await page.locator(item.row).first().boundingBox();
  const bar = await page.locator('nav[aria-label="Views"]').boundingBox();
  if (row === null || bar === null || row.y < 0 || row.y + row.height > bar.y) throw new Stuck(item.row, `${item.name} leaves its row out of sight after ${by}`);
}

async function closeItem(page: Page, item: PhoneItem): Promise<void> {
  await step(".k-list-detail-back", `${item.name} does not close`, async () => {
    await page.locator(".k-list-detail-back").tap({ timeout: STEP_MS });
    await page.locator(".k-list-detail-back").waitFor({ state: "detached", timeout: STEP_MS });
    await page.locator(item.row).first().waitFor({ timeout: STEP_MS });
  });
}

type Found = ReadonlyArray<readonly [PhoneProblem["check"], readonly Problem[]]>;
const named = (found: Found): PhoneProblem[] => found.flatMap(([check, problems]) => problems.map((p) => ({ check, ...p })));

/** Every check on the page as it stands, with what lies over it. */
async function measureAsIs({ page, tools }: Run): Promise<PhoneProblem[]> {
  await tools.settle(page);
  return named([
    ["page-scroll", await page.evaluate(pageScroll)],
    ["escapes", await page.evaluate(escapes)],
    ["thumb", await page.evaluate(lowTargets, THUMB)],
    ["field-text", await page.evaluate(smallFieldText, FIELD_TEXT)],
  ]);
}

/** Every check on the page as it stands, then the bar with the page scrolled to its end. */
async function measure(run: Run): Promise<PhoneProblem[]> {
  const found = await measureAsIs(run);
  await run.tools.toEnd(run.page);
  return [...found, ...named([["navigation", await run.page.evaluate(navigationProblems)]])];
}

/** The same with a dialog open, which must lie inside the window. The bar under it is as it was. */
const measureDialog = async (run: Run): Promise<PhoneProblem[]> => [...(await measureAsIs(run)), ...named([["dialog", await run.page.evaluate(dialogProblems)]])];

/** Measures one state of a place with `by`; `when` says which state it is. */
type Check = (when?: string, by?: (run: Run) => Promise<PhoneProblem[]>) => Promise<void>;

async function openTab(run: Run, place: PhonePlace, tab: PhoneScreen & { readonly name: string }): Promise<void> {
  await step("[role=tab]", `the tab ${tab.name} cannot be tapped`, () => run.page.getByRole("tab", { name: tab.name, exact: true }).tap({ timeout: STEP_MS }));
  await arrive(run, tab, markOf(place), `the tab ${tab.name}`);
}

const PICKER = ".now-picker .k-select";
const pickTrack = (page: Page, ref: string) =>
  step(PICKER, `the track ${ref === "" ? "All tracks" : ref} cannot be picked`, async () => {
    await chooseOption(page.locator(PICKER), ref, { timeout: STEP_MS });
    // Its options show only with a track picked, and Add a track only with none.
    await page.getByRole("button", { name: ref === "" ? "Add a track" : "Remove track", exact: true }).waitFor({ timeout: STEP_MS });
  });

/** Opens the menu of the button `name`, and gives that button. */
async function openMenu({ page }: Run, name: string, check: Check): Promise<Locator> {
  const button = page.getByRole("button", { name, exact: true });
  await step("[role=menu]", `the menu "${name}" does not open`, async () => {
    await button.tap({ timeout: STEP_MS });
    await page.getByRole("menu").waitFor({ timeout: STEP_MS });
  });
  await check(`with the menu "${name}" open`, measureAsIs);
  return button;
}

/** Goes the way to an action's dialog and opens it. `undo` gets what takes the place back, last first. Gives what must have the focus once the dialog closes. */
async function openDialog(run: Run, place: PhonePlace, action: NamedAction, check: Check, undo: Array<() => Promise<void>>): Promise<Locator> {
  const { page } = run;
  let opener: Locator | undefined;
  let menu: Locator | undefined;
  for (const way of action.steps) {
    if ("item" in way) {
      await openItem(run, way.item);
      undo.unshift(() => closeItem(page, way.item));
    } else if ("track" in way) {
      await pickTrack(page, way.track);
      undo.unshift(() => pickTrack(page, ""));
    } else if ("tab" in way) {
      const tab = place.tabs?.find((t) => t.name === way.tab);
      if (tab === undefined) throw new Stuck("[role=tab]", `${place.path} has no tab ${way.tab}`);
      await openTab(run, place, tab);
    } else if ("menu" in way) {
      menu = await openMenu(run, way.menu, check);
    } else {
      const target = page.getByRole(menu === undefined ? "button" : "menuitem", { name: way.tap, exact: true });
      run.allowed = action.sends;
      await step(way.tap, `"${way.tap}" cannot be tapped`, () => target.tap({ timeout: STEP_MS }));
      opener = menu ?? target;
      menu = undefined;
    }
  }
  if (opener === undefined) throw new Stuck("dialog", `the way to ${action.name} ends with no tap`);
  return opener;
}

/** What `measure` finds with an item open, and whether the text of its hidden field is too small. */
async function measureItem(run: Run, { hiddenField }: PhoneItem): Promise<PhoneProblem[]> {
  const found = await measure(run);
  if (hiddenField === undefined) return found;
  return [...found, ...named([["field-text", await run.page.evaluate(hiddenFieldText, { selector: hiddenField, least: FIELD_TEXT })]])];
}

/** Opens the dialog of one action, measures it, cancels it and takes the place back to where it was. */
async function visitAction(run: Run, place: PhonePlace, action: NamedAction, check: Check): Promise<void> {
  const { page, tools } = run;
  const undo: Array<() => Promise<void>> = [];
  run.action = action.name;
  const opener = await openDialog(run, place, action, check, undo);
  const dialog = page.getByRole("dialog", { name: action.title });
  await step("dialog", `the dialog of ${action.name} does not open`, () => dialog.waitFor({ timeout: STEP_MS }));
  const { shows, closes = "Cancel" } = action;
  if (shows !== undefined) await step(shows, `the dialog of ${action.name} does not show what it reads first`, () => dialog.locator(shows).waitFor({ timeout: STEP_MS }));
  await check(`with the dialog of ${action.name} open`, measureDialog);
  // From here on nothing may be sent, the preview neither.
  run.allowed = undefined;
  await step("dialog", `the dialog of ${action.name} does not close with ${closes}`, async () => {
    await dialog.getByRole("button", { name: closes, exact: true }).tap({ timeout: STEP_MS });
    await page.locator("dialog[open]").waitFor({ state: "detached", timeout: STEP_MS });
  });
  await hasFocus(page, opener, "dialog", `the dialog of ${action.name} leaves no focus on what opened it`);
  await tools.settle(page);
  for (const back of undo) await back();
  run.action = undefined;
}

/** Goes to one place, opens what the table says and measures each state. A step that cannot be done ends the place. */
async function visit(run: Run, place: PhonePlace, actions: readonly NamedAction[]): Promise<PlaceReport> {
  const { page } = run;
  run.at = place.path;
  const opened: string[] = [];
  const problems: PhoneProblem[] = [];
  const seen = new Set<string>();
  let measured = 0;
  // What shows in more than one state is one problem, named with the first.
  const check: Check = async (when, by = measure) => {
    for (const p of await by(run)) {
      const key = `${p.check} ${p.selector} ${p.detail}`;
      if (!seen.has(key)) problems.push(when === undefined ? p : { ...p, detail: `${p.detail} (${when})` });
      seen.add(key);
    }
    measured++;
  };
  try {
    await goTo(run, place);
    if (place.tabs === undefined) await check();
    const { form, details } = place;
    if (form !== undefined) {
      await step(form.shows, `the form of "${form.button}" does not open`, async () => {
        await page.getByRole("button", { name: form.button, exact: true }).tap({ timeout: STEP_MS });
        await page.locator(form.shows).waitFor({ timeout: STEP_MS });
      });
    }
    if (details !== undefined) await openDetails(page, details, place.path);
    if (form !== undefined || details !== undefined) await check("with everything open");
    for (const tab of place.tabs ?? []) {
      await openTab(run, place, tab);
      await check(`on ${tab.name}`);
      if (tab.details === undefined) continue;
      await openDetails(page, tab.details, `the tab ${tab.name}`);
      await check(`on ${tab.name}, with everything open`);
    }
    if (place.search !== undefined) {
      const { field, word, shows } = place.search;
      await step(shows, `the search for "${word}" on ${place.path} finds nothing`, async () => {
        await page.locator(field).tap({ timeout: STEP_MS });
        await page.locator(field).fill(word, { timeout: STEP_MS });
        await page.locator(shows).first().waitFor({ timeout: STEP_MS });
      });
      await check(`with the search for "${word}"`);
      await step(field, `the search on ${place.path} cannot be emptied`, async () => {
        await page.locator(field).fill("", { timeout: STEP_MS });
        await page.locator(shows).first().waitFor({ state: "detached", timeout: STEP_MS });
      });
    }
    for (const item of place.items ?? []) {
      await openItem(run, item);
      await check(`with ${item.name} open`, (r) => measureItem(r, item));
      if (item.details !== undefined) {
        await openDetails(page, item.details, item.name);
        await check(`with ${item.name} and everything in it open`);
      }
      if (item.changes !== undefined) {
        await item.changes.make(page);
        await check(`with ${item.name} and unsaved changes`);
        await item.changes.undo(page);
      }
      if (item.back === undefined) {
        await closeItem(page, item);
        continue;
      }
      await leaveItem(run, item, item.back, "Back");
      await openItem(run, item);
      await leaveItem(run, item, item.back, "the browser's Back");
    }
    for (const action of actions.filter((a) => a.place === place.path)) {
      await visitAction(run, place, action, check);
      opened.push(action.name);
    }
  } catch (error) {
    if (!(error instanceof Stuck)) throw error;
    problems.push({ check: "step", selector: error.selector, detail: error.message });
    // A dialog left open would keep the next place out of reach.
    if (run.action !== undefined) await page.reload({ waitUntil: "commit" });
    run.action = undefined;
    run.allowed = undefined;
  }
  problems.push(...run.taken());
  return { path: place.path, measured, opened, problems };
}

/** The whole run in one theme: a report per place of the table, in its order, each with the `actions` that are there. */
export async function phoneRun(tools: PhoneTools, theme: Theme, places: readonly PhonePlace[], actions: readonly NamedAction[]): Promise<PlaceReport[]> {
  const run = await start(tools, theme);
  try {
    const reports: PlaceReport[] = [];
    for (const place of places) reports.push(await visit(run, place, actions));
    return reports;
  } finally {
    await run.close();
  }
}

/** For the self-test: what the run says when its page is sent to `url`, off its origin. */
export async function strayProblems(tools: PhoneTools, url: string): Promise<PhoneProblem[]> {
  const run = await start(tools, "light");
  try {
    // The aborted request fails the load, which is what the problem is about.
    await run.page.goto(url, { timeout: STEP_MS }).catch(() => undefined);
    return run.taken();
  } finally {
    await run.close();
  }
}

/** A table that is wrong on purpose, for the self-test: a place with no link, an item that does not open, one that does not close, one whose row is not what takes the focus back, and a place that is right. */
export const BROKEN_PLACES: readonly PhonePlace[] = [
  { from: "load", path: "/inbox", content: [".inbox .k-row"], items: [{ name: "a heading", row: ".inbox h1", shows: [".inbox-decision"] }] },
  { from: "bar", path: "/nowhere", content: ["main"] },
  { from: "bar", path: "/board", content: [".now-phone .now-ticket"], items: [{ name: "an item with no Back", row: ".now h1", shows: [".now-phone"] }] },
  {
    from: "more",
    path: "/settings",
    content: [LAST_SECTION],
    items: [{ name: "a label inside its row", row: `${LAST_SECTION} > .k-link-row-label`, shows: ['main h1:text-is("History")', SECTION_BACK], back: SECTION_BACK }],
  },
  { from: "bar", path: "/more", content: [".more-places"] },
];

/** What `BROKEN_PLACES` must give: the one step each place stops at, or none. */
export const BROKEN_STEPS: ReadonlyArray<string | undefined> = ["a heading does not open", "/nowhere is not reached: its link cannot be tapped", "an item with no Back does not close", "a label inside its row leaves no focus on its row after Back", undefined];

/** An action that is wrong on purpose, for the self-test, and the problem the run must have of it. */
export interface BrokenAction {
  readonly place: PhonePlace;
  readonly action: NamedAction;
  /** A style the self-test adds to the page. */
  readonly style?: string;
  readonly check: PhoneProblem["check"];
  /** What the problem's detail starts with. */
  readonly detail: string;
}

/** An action of the table as it is, to be broken. */
function rightAction(name: string): PhoneAction {
  const found = OPENED_ACTIONS.find((a) => a.name === name);
  if (found === undefined) throw new Error(`PHONE_ACTIONS opens no ${name}`);
  return found;
}
const { sends: _allowed, ...PEEK_WITH_NOTHING_ALLOWED } = rightAction("session-peek");
/** The places without what else is opened there, so that only the action can go wrong. */
const BARE_MORE: PhonePlace = { from: "load", path: "/more", content: [".more-places", ".more .away-line .k-button"] };
const BARE_SESSIONS: PhonePlace = { from: "load", path: "/sessions", content: [".sessions-workspace .k-row"] };
const BARE_BOARD: PhonePlace = { from: "load", path: "/board", content: [".now-phone .now-ticket"] };

/** A table of actions that is wrong on purpose, beside BROKEN_PLACES: a button that is not there, a dialog wider than the window, a session's last lines with nothing allowed for it, and the runner's dialog with only the real run allowed. */
export const BROKEN_ACTIONS: readonly BrokenAction[] = [
  { place: BARE_MORE, action: { name: "a missing button", place: "/more", steps: [{ tap: "Turn it all off" }], title: "Turn" }, check: "step", detail: '"Turn it all off" cannot be tapped' },
  { place: BARE_MORE, action: { ...rightAction("away"), name: "a wide dialog" }, style: "dialog[open] { width: 500px !important; max-width: none !important; }", check: "dialog", detail: "from " },
  { place: BARE_SESSIONS, action: { ...PEEK_WITH_NOTHING_ALLOWED, name: "a peek" }, check: "sent", detail: `sent POST /api/sessions/peek {"session":"${OPEN_SESSION}","lines":40} (for a peek)` },
  {
    place: BARE_BOARD,
    action: { ...rightAction("runner"), name: "a real run", sends: { path: "/api/jobs/runner", body: { peek: false } } },
    check: "sent",
    detail: 'sent POST /api/jobs/runner {"peek":true} (for a real run)',
  },
];
