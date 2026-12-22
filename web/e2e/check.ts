/**
 * `./zuke webcheck`: opens every view the header links to, and `/design`, of
 * the built web app in the installed Google Chrome, in both themes at 360,
 * 768 and 1280px, and fails on a page that scrolls sideways, an element that
 * escapes the page or is clipped, interactive elements that overlap, an axe
 * WCAG A/AA violation (colour contrast included), or an error the page logs.
 * It also fails when the header of /now takes a second line at 1280px
 * (`header-wrap`).
 *
 * No port is bound: every http://localhost request is answered in-process
 * through `context.route`, with dist/ui's files under the server's own
 * headers and the API from fixtures.ts. Before the views, a self-test page
 * (broken.html) proves that each check fires.
 *
 * On Linux in GitHub Actions it also shoots each view of SHOT_PATHS and
 * compares it with its baseline in web/e2e/screenshots/ (screenshots.ts).
 *
 * Node runs this file with type stripping, so relative imports use `.ts`.
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import axeCore from "axe-core";
import { type Browser, type BrowserContext, chromium, type Page, type Route } from "playwright-core";
import { z } from "zod";
import { CLOCK, FIXTURES } from "./fixtures.ts";
import { axeCheck, clipped, controlHeights, escapes, headerWraps, overlap, pageScroll, type Problem } from "./page-checks.ts";
import {
  appendSummary,
  baselineError,
  comparePng,
  expectedShots,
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
  summaryMarkdown,
  THEMES,
  type Theme,
  VIEWPORT_HEIGHT,
  WIDTHS,
} from "./screenshots.ts";

const ROOT = new URL("../../", import.meta.url);
const UI_DIR = fileURLToPath(new URL("dist/ui/", ROOT));
const E2E_DIR = fileURLToPath(new URL("./", import.meta.url));
const ORIGIN = "http://localhost";

const HEIGHT = VIEWPORT_HEIGHT;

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
  readonly LOCAL_PAGE_CSP: string;
  readonly APP_ROUTES: ReadonlySet<string>;
}

/** The compiled server, loaded as build.ts loads its helpers, for the headers it sends and the routes it serves. */
async function loadServer(): Promise<ServerModule> {
  const mod = (await import("../../dist/web/server" + ".js")) as Partial<ServerModule>;
  if (typeof mod.SECURITY_HEADERS !== "object" || typeof mod.LOCAL_PAGE_CSP !== "string" || !(mod.APP_ROUTES instanceof Set)) {
    throw new Error("webcheck: dist/web/server.js no longer exports SECURITY_HEADERS, LOCAL_PAGE_CSP and APP_ROUTES; update web/e2e/check.ts");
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

/** Answers one request as the local server would, from dist/ui, the self-test files and the fixtures. */
async function answer(route: Route, page: string): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const path = url.pathname;
  const json = (status: number, body: unknown) =>
    route.fulfill({ status, headers: { ...server.SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });

  if (path === "/api/events") return route.fulfill({ status: 204, headers: server.SECURITY_HEADERS });
  if (path.startsWith("/api/")) {
    if (request.method() !== "GET") {
      runErrors.push(`webcheck: unexpected ${request.method()} ${path} (on ${page})`);
      return json(405, { error: "webcheck sends no fixture for this" });
    }
    if (!Object.hasOwn(FIXTURES, path)) {
      runErrors.push(`webcheck: no fixture for GET ${path} (on ${page}); add one to web/e2e/fixtures.ts`);
      return json(404, { error: "no fixture" });
    }
    return json(200, FIXTURES[path]);
  }
  const selfTest = SELF_TEST[path];
  if (selfTest !== undefined) {
    return fulfilFile(route, `${E2E_DIR}${selfTest}`, TYPES[extname(selfTest) || ".html"] ?? "text/html; charset=utf-8", server.SECURITY_HEADERS);
  }
  if (request.method() === "GET" && server.APP_ROUTES.has(path)) {
    // Only the Sessions page runs the terminal, so only it gets the looser style policy (server.ts).
    const headers = path === "/sessions" ? { ...server.SECURITY_HEADERS, "Content-Security-Policy": server.LOCAL_PAGE_CSP } : server.SECURITY_HEADERS;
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

async function open(browser: Browser, theme: Theme, width: number): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  // A fixed locale and time zone, so dates the views format, and selectors that quote them, match on any machine.
  const context = await browser.newContext({ colorScheme: theme, reducedMotion: "reduce", viewport: { width, height: HEIGHT }, locale: "en-US", timezoneId: "UTC" });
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

/** Loads `path`, waits for it to settle, runs `afterSettle` (the screenshot) before anything reads the page, and runs every check. */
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
    await context.route(`${ORIGIN}/**`, (route) => answer(route, label));
    await page.goto(`${ORIGIN}${path}`, { waitUntil: "networkidle" });
    await settle(page);
    if (afterSettle !== undefined) await afterSettle(page);
    const found: Array<[CheckName, Problem[]]> = [
      ["page-scroll", await page.evaluate(pageScroll)],
      ["escapes", await page.evaluate(escapes)],
      ["clipped", await page.evaluate(clipped)],
      ["overlap", await page.evaluate(overlap)],
    ];
    await page.evaluate(axeCore.source);
    found.push(["axe", await page.evaluate(axeCheck)]);
    found.push(["console", errors.map((detail) => ({ selector: "page", detail }))]);
    return found.flatMap(([check, problems]) => problems.map((p) => ({ path, theme, width, check, selector: p.selector, detail: p.detail })));
  } finally {
    await context.close();
  }
}

/** Loads `path` at `width`, waits for it to settle, and runs `headerWraps`. */
async function headerProblems(browser: Browser, path: string, theme: Theme, width: number): Promise<Problem[]> {
  const { context, page } = await open(browser, theme, width);
  try {
    await context.route(`${ORIGIN}/**`, (route) => answer(route, `${path} ${theme} ${width} (header)`));
    await page.goto(`${ORIGIN}${path}`, { waitUntil: "networkidle" });
    await settle(page);
    return await page.evaluate(headerWraps);
  } finally {
    await context.close();
  }
}

/**
 * `header-wrap`: the app's header must fit on one line at 1280px in each theme.
 * It is not in CHECKS, so known-issues.json cannot allowlist it.
 */
async function headerFits(browser: Browser): Promise<Array<{ theme: Theme; lines: string[] }>> {
  const out: Array<{ theme: Theme; lines: string[] }> = [];
  for (const theme of THEMES) {
    const problems = await headerProblems(browser, "/now", theme, 1280);
    out.push({ theme, lines: problems.map((p) => `/now ${theme} 1280 header-wrap ${p.selector} ${p.detail}`) });
  }
  return out;
}

/** Prints each kind of control's distinct heights on `/design` and `/settings`, at 360 and 1280px. */
async function printControlHeights(browser: Browser): Promise<void> {
  for (const path of ["/design", "/settings"]) {
    for (const width of [360, 1280]) {
      const { context, page } = await open(browser, "light", width);
      try {
        await context.route(`${ORIGIN}/**`, (route) => answer(route, `${path} light ${width} (control heights)`));
        await page.goto(`${ORIGIN}${path}`, { waitUntil: "networkidle" });
        await settle(page);
        const byKind = new Map<string, Set<number>>();
        for (const c of await page.evaluate(controlHeights)) byKind.set(c.kind, (byKind.get(c.kind) ?? new Set()).add(c.height));
        for (const [kind, heights] of byKind) console.log(`control-size ${path} ${width} ${kind}: ${[...heights].join(", ")}`);
      } finally {
        await context.close();
      }
    }
  }
}

function line(f: Failure): string {
  return `${f.path} ${f.theme} ${f.width} ${f.check} ${f.selector} ${f.detail}`;
}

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
  const header = await headerProblems(browser, "/__webcheck/broken", "light", 360);
  const fired =
    header.some((p) => p.selector === "#header-wrap-nav" && p.detail.startsWith("links on")) &&
    header.some((p) => (p.selector === "#header-wrap-nav" || p.selector.startsWith('a "')) && p.detail.startsWith("text wraps")) &&
    header.some((p) => p.selector === "#header-row-b" && p.detail.startsWith("on a second row"));
  if (!fired) missed.push("webcheck self-test: header-wrap did not fire");
  return missed;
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

/** Views the address reaches that the header does not link to. */
export const UNLISTED_VIEWS = ["/design"] as const;

/** The paths to check: `nav` in order, then each of UNLISTED_VIEWS that `nav` does not already hold. */
export function checkedPaths(nav: readonly string[]): string[] {
  return [...nav, ...UNLISTED_VIEWS.filter((v) => !nav.includes(v))];
}

/** The views, as the app's own navigation lists them. */
async function views(browser: Browser): Promise<string[]> {
  const { context, page } = await open(browser, "light", 1280);
  try {
    await context.route(`${ORIGIN}/**`, (route) => answer(route, "/now (reading the views)"));
    await page.goto(`${ORIGIN}/now`, { waitUntil: "networkidle" });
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
                  taken.value = await stableShot(() =>
                    page.screenshot({ fullPage: fullPageShot(path), animations: "disabled", caret: "hide", scale: "css", mask: SHOT_MASK.map((s) => page.locator(s)) }),
                  );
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

    for (const { theme, lines } of await headerFits(browser)) {
      for (const l of lines) {
        problems.push(l);
        console.error(l);
      }
      console.log(`header /now ${theme} 1280: ${lines.length === 0 ? "ok" : `${lines.length} failed`}`);
    }

    await printControlHeights(browser);

    if (compared) {
      for (const file of staleShots(await baselineEntries(), expectedShots(SHOT_PATHS))) {
        shots.push({ name: file, outcome: "stale", detail: "stale baseline: no view makes it" });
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
