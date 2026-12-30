/**
 * The webcheck screenshots: which views and sizes are shot, where baselines
 * live, how two shots compare, and what a failed run leaves for
 * `./zuke webshots`.
 *
 * Node runs this file with type stripping, so relative imports use `.ts`.
 */

import { constants } from "node:fs";
import { appendFile, lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng, encodePng, type Rgba } from "./png.ts";

export const THEMES = ["light", "dark"] as const;
export const WIDTHS = [360, 768, 1280] as const;
export type Theme = (typeof THEMES)[number];

/**
 * The views shot and compared: every view webcheck checks, the navigation's in its
 * order and then the System page's other tabs, /design, /signin, /signin-tailscale, /authorize, /inbox-empty, /studio-approve, /runtime-sign-in and /code-host-sign-in. check.ts fails a run in which a checked view is not here.
 */
export const SHOT_PATHS = ["/inbox", "/board", "/sessions", "/shipped", "/memory", "/environments", "/system?tab=health", "/settings", "/more", "/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/design", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"] as const;

/**
 * The shots of the open session that `terminal-frame` in check.ts takes, at 1280px only: no view makes them, as
 * `/sessions` shows no open session. A name here is given like a view's, to `shotName`.
 */
export const TERMINAL_SHOTS = ["/terminal-rest", "/terminal-typing"] as const;
export const TERMINAL_SHOT_WIDTH = 1280;

/** The viewport height of every webcheck page, and the height of every shot not in FULL_PAGE_SHOTS. */
export const VIEWPORT_HEIGHT = 900;

/**
 * Views shot full page; every other view in SHOT_PATHS is shot as its first
 * screen, VIEWPORT_HEIGHT tall: the owner's choice to keep baselines small
 * (decision screenshot-baselines-repo-size).
 */
export const FULL_PAGE_SHOTS = ["/board"] as const;

/** Whether the view at `path` is shot full page. */
export function fullPageShot(path: string): boolean {
  return (FULL_PAGE_SHOTS as readonly string[]).includes(path);
}

/** The height a shot named `name` must have: undefined for a full-page view, else VIEWPORT_HEIGHT. */
export function shotHeight(name: string): number | undefined {
  const view = name.replace(/-[a-z]+-\d+$/, "");
  return fullPageShot(`/${view}`) ? undefined : VIEWPORT_HEIGHT;
}

const ROOT = new URL("../../", import.meta.url);
/** The committed baselines. */
export const SHOTS_DIR = fileURLToPath(new URL("web/e2e/screenshots/", ROOT));
/** What a failed run leaves for CI's `webshots` artifact. */
export const OUT_DIR = fileURLToPath(new URL("dist/webshots/", ROOT));

/** A pixel differs when any of R, G, B or A differs by more than this. */
export const CHANNEL_TOLERANCE = 2;
/** A shot matches when no more than this many pixels differ: room for antialiasing noise, less than one changed glyph. */
export const MAX_DIFF_PIXELS = 20;
/** The largest screenshot file `./zuke webshots` takes. */
export const MAX_SHOT_BYTES = 2 * 1024 * 1024;
/** The most all committed baselines may take together: the owner's cap to keep the repo small (decision screenshot-baselines-repo-size). */
export const MAX_BASELINES_BYTES = 20 * 1024 * 1024;

/**
 * Regions whose look depends on timing, painted over in every shot: the
 * connection line (web/src/Navigation.tsx), whose state follows the event stream the run
 * answers with 204.
 */
export const SHOT_MASK = [".live"] as const;

/** `/board`, `dark`, 768 gives `board-dark-768`; `/system?tab=health` gives `system-health-dark-768`. */
export function shotName(path: string, theme: Theme, width: number): string {
  return `${path.replace(/^\//, "").replace("?tab=", "-")}-${theme}-${width}`;
}

/** Every shot name for `paths` in each theme and width, sorted. */
export function expectedShots(paths: readonly string[]): string[] {
  return paths.flatMap((p) => THEMES.flatMap((t) => WIDTHS.map((w) => shotName(p, t, w)))).sort();
}

/** Every shot a run makes, sorted: the views' and TERMINAL_SHOTS. */
export function allShots(): string[] {
  return [...expectedShots(SHOT_PATHS), ...TERMINAL_SHOTS.flatMap((p) => THEMES.map((t) => shotName(p, t, TERMINAL_SHOT_WIDTH)))].sort();
}

/** Screenshots are taken and compared only on Linux in GitHub Actions: fonts render differently elsewhere. */
export function screenshotsCompared(platform: string, env: Record<string, string | undefined>): boolean {
  return platform === "linux" && env.GITHUB_ACTIONS === "true";
}

export type Comparison =
  | { kind: "same" }
  | { kind: "size"; actual: { width: number; height: number }; expected: { width: number; height: number } }
  | { kind: "differs"; pixels: number; maxDelta: number; diff: Buffer };

/**
 * Compares two PNGs pixel by pixel. More than MAX_DIFF_PIXELS pixels off by
 * more than CHANNEL_TOLERANCE in a channel is `differs`, with a diff image:
 * each differing pixel red, every other the expected one faded towards white.
 */
export function comparePng(actual: Uint8Array, expected: Uint8Array): Comparison {
  if (Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength).equals(Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength))) {
    return { kind: "same" };
  }
  const a = decodePng(actual);
  const e = decodePng(expected);
  if (a.width !== e.width || a.height !== e.height) {
    return { kind: "size", actual: { width: a.width, height: a.height }, expected: { width: e.width, height: e.height } };
  }
  let pixels = 0;
  let maxDelta = 0;
  const out = new Uint8Array(e.data.length);
  for (let i = 0; i < e.data.length; i += 4) {
    let delta = 0;
    for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs((a.data[i + c] ?? 0) - (e.data[i + c] ?? 0)));
    maxDelta = Math.max(maxDelta, delta);
    if (delta > CHANNEL_TOLERANCE) {
      pixels++;
      out[i] = 255;
      out[i + 1] = 0;
      out[i + 2] = 0;
    } else {
      for (let c = 0; c < 3; c++) {
        const v = e.data[i + c] ?? 0;
        out[i + c] = v + Math.round((255 - v) * 0.75);
      }
    }
    out[i + 3] = 255;
  }
  if (pixels <= MAX_DIFF_PIXELS) return { kind: "same" };
  return { kind: "differs", pixels, maxDelta, diff: encodePng({ width: e.width, height: e.height, data: out }) };
}

/** A part of a picture in whole pixels: `right` and `bottom` are the first column and row outside it. */
export interface Area {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** How many pixels of `area` are off `colour` by more than CHANNEL_TOLERANCE in R, G or B, and the first of them; undefined when none is. */
export function strayPixels(image: Rgba, area: Area, colour: readonly [number, number, number]): { count: number; first: { x: number; y: number; colour: string } } | undefined {
  let count = 0;
  let first: { x: number; y: number; colour: string } | undefined;
  for (let y = area.top; y < area.bottom; y++) {
    for (let x = area.left; x < area.right; x++) {
      const at = (y * image.width + x) * 4;
      // A pixel outside the picture is NaN, which no comparison calls near: it counts as stray.
      const pixel = [0, 1, 2].map((c) => (x >= 0 && x < image.width ? (image.data[at + c] ?? Number.NaN) : Number.NaN));
      if (pixel.every((v, c) => Math.abs(v - (colour[c] ?? Number.NaN)) <= CHANNEL_TOLERANCE)) continue;
      count++;
      first ??= { x, y, colour: `rgb(${pixel.join(", ")})` };
    }
  }
  return first === undefined ? undefined : { count, first };
}

export type Outcome = "same" | "differs" | "size" | "missing" | "unstable" | "stale";

export interface ShotResult {
  readonly name: string;
  readonly outcome: Outcome;
  readonly detail: string;
}

/** The job summary of a run's screenshots: "" when every one matched. */
export function summaryMarkdown(results: readonly ShotResult[], chrome: string): string {
  const bad = results.filter((r) => r.outcome !== "same");
  if (bad.length === 0) return "";
  return [
    "## Screenshots",
    "",
    `Chrome ${chrome}. ${bad.length} of ${results.length} screenshots do not match web/e2e/screenshots/.`,
    "",
    "| Screenshot | Result |",
    "| --- | --- |",
    ...bad.map((r) => `| ${r.name} | ${r.detail} |`),
    "",
    "The run's `webshots` artifact holds each new image (`<name>.png`), its baseline (`<name>.expected.png`) and the changed pixels in red (`<name>.diff.png`). To accept them, run `./zuke webshots` on the PR branch and commit web/e2e/screenshots/.",
    "",
  ].join("\n");
}

/** The error that names a baseline which does not decode, so the run says which file to fix; undefined when it decodes. */
export function baselineError(rel: string, bytes: Uint8Array): string | undefined {
  try {
    decodePng(bytes);
    return undefined;
  } catch (error) {
    return `webcheck: ${rel} is not a usable PNG (${error instanceof Error ? error.message : String(error)}); delete it or replace it with ./zuke webshots`;
  }
}

/** The width a shot name ends in, such as 768 for `board-dark-768`. */
function nameWidth(name: string): number {
  return Number(/-(\d+)$/.exec(name)?.[1] ?? Number.NaN);
}

/**
 * Why `bytes` is not a usable `entry` (`<name>.png`): not a PNG, or not as wide
 * as its name says and, for a view not in FULL_PAGE_SHOTS, VIEWPORT_HEIGHT
 * tall; undefined when it is usable.
 */
export function shotProblem(entry: string, bytes: Uint8Array): string | undefined {
  try {
    const image = decodePng(bytes);
    const name = entry.slice(0, -".png".length);
    const width = nameWidth(name);
    if (image.width !== width) return `${image.width}px wide, not ${width}px`;
    const height = shotHeight(name);
    return height === undefined || image.height === height ? undefined : `${image.height}px tall, not ${height}px`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Reads one file without following a symlink, refusing anything but a regular
 * file of at most `maxBytes`.
 */
export async function readShotFile(file: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * A file name as it may be printed: plain names as they are, any other quoted
 * with every character outside printable ASCII escaped, so a name cannot carry
 * a line break, a terminal escape or a bidi control.
 */
export function printableName(entry: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(entry)) return entry;
  return JSON.stringify(entry).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Picks the usable screenshots in `dir` (not recursively): `<name>.png` for a
 * name in `names`, a regular file (no symlink, no directory) of at most
 * `maxBytes`, a PNG that decodes, as wide as its name says and, for a view not
 * in FULL_PAGE_SHOTS, VIEWPORT_HEIGHT tall. Every other entry
 * is refused with its reason; `.expected.png` and `.diff.png` files are
 * passed over quietly.
 */
export async function pickShots(dir: string, names: readonly string[], maxBytes = MAX_SHOT_BYTES): Promise<{ picked: string[]; refused: string[] }> {
  const picked: string[] = [];
  const refused: string[] = [];
  const wanted = new Set(names.map((n) => `${n}.png`));
  for (const entry of (await readdir(dir)).sort()) {
    if (entry.endsWith(".expected.png") || entry.endsWith(".diff.png")) continue;
    const shown = printableName(entry);
    if (!wanted.has(entry)) {
      refused.push(`${shown}: not an expected screenshot name`);
      continue;
    }
    const file = join(dir, entry);
    const stat = await lstat(file);
    if (!stat.isFile()) {
      refused.push(`${shown}: not a regular file`);
      continue;
    }
    if (stat.size > maxBytes) {
      refused.push(`${shown}: larger than ${maxBytes} bytes`);
      continue;
    }
    let problem: string | undefined;
    try {
      problem = shotProblem(entry, await readShotFile(file, maxBytes));
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (problem !== undefined) {
      refused.push(`${shown}: ${problem}`);
      continue;
    }
    picked.push(entry);
  }
  return { picked, refused };
}

/**
 * Takes shots until two in a row compare `same`, at most 3: a page still
 * moving gives `stable: false` and the last shot.
 */
export async function stableShot(take: () => Promise<Uint8Array>): Promise<{ shot: Uint8Array; stable: boolean }> {
  let previous = await take();
  for (let i = 1; i < 3; i++) {
    const shot = await take();
    if (comparePng(shot, previous).kind === "same") return { shot, stable: true };
    previous = shot;
  }
  return { shot: previous, stable: false };
}

/** The entries of the baseline folder no shot makes, sorted; no folder gives none. */
export function staleShots(entries: readonly string[] | undefined, names: readonly string[]): string[] {
  if (entries === undefined) return [];
  const wanted = new Set(names.map((n) => `${n}.png`));
  return entries.filter((e) => !wanted.has(e)).sort();
}

/** The files a shot with `outcome` leaves in OUT_DIR. */
export function outFiles(name: string, outcome: Outcome): string[] {
  switch (outcome) {
    case "differs":
      return [`${name}.png`, `${name}.expected.png`, `${name}.diff.png`];
    case "size":
      return [`${name}.png`, `${name}.expected.png`];
    case "missing":
    case "unstable":
      return [`${name}.png`];
    case "same":
    case "stale":
      return [];
  }
}

/** One problem line per shot path the run does not check. */
export function unshotPaths(shotPaths: readonly string[], checked: readonly string[]): string[] {
  return shotPaths.filter((p) => !checked.includes(p)).map((p) => `webcheck screenshots: ${p} is not a checked view`);
}

/** One problem line per checked view that is not shot, in `checked` order. */
export function unshotViews(shotPaths: readonly string[], checked: readonly string[]): string[] {
  return checked.filter((p) => !shotPaths.includes(p)).map((p) => `webcheck screenshots: ${p} is checked but not shot; add it to SHOT_PATHS`);
}

/** Every mismatch between the shot paths and the checked views, both ways; none in a run that does not compare screenshots. */
export function shotListProblems(compared: boolean, shotPaths: readonly string[], checked: readonly string[]): string[] {
  return compared ? [...unshotPaths(shotPaths, checked), ...unshotViews(shotPaths, checked)] : [];
}

/** Appends `markdown` to GitHub's job summary file, when there is one and something to say. */
export async function appendSummary(env: Record<string, string | undefined>, markdown: string): Promise<boolean> {
  const file = env.GITHUB_STEP_SUMMARY;
  if (file === undefined || file === "" || markdown === "") return false;
  await appendFile(file, markdown);
  return true;
}
