/**
 * The webcheck screenshots (web/e2e/png.ts, screenshots.ts, fetch-shots.ts):
 * the PNG codec and its refusals, the pixel comparison, the shot names and
 * where shots run, the job summary, what `./zuke webshots` takes from a
 * downloaded artifact and the checks before it, and the committed baselines.
 * The shots themselves are taken in CI's web job, on Linux only.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}
interface PngModule {
  PngError: new (message: string) => Error;
  MAX_PNG_PIXELS: number;
  decodePng(bytes: Uint8Array): Rgba;
  encodePng(image: Rgba): Buffer;
}
type Outcome = "same" | "differs" | "size" | "missing" | "unstable" | "stale";
type Comparison =
  | { kind: "same" }
  | { kind: "size"; actual: { width: number; height: number }; expected: { width: number; height: number } }
  | { kind: "differs"; pixels: number; maxDelta: number; diff: Buffer };
interface ScreenshotsModule {
  readonly SHOT_PATHS: readonly string[];
  readonly SHOT_MASK: readonly string[];
  readonly FULL_PAGE_SHOTS: readonly string[];
  readonly VIEWPORT_HEIGHT: number;
  fullPageShot(path: string): boolean;
  shotHeight(name: string): number | undefined;
  readonly MAX_SHOT_BYTES: number;
  readonly MAX_BASELINES_BYTES: number;
  readonly SHOTS_DIR: string;
  shotName(path: string, theme: "light" | "dark", width: number): string;
  expectedShots(paths: readonly string[]): string[];
  allShots(): string[];
  strayPixels(
    image: Rgba,
    area: { left: number; top: number; right: number; bottom: number },
    colour: readonly [number, number, number],
  ): { count: number; first: { x: number; y: number; colour: string } } | undefined;
  screenshotsCompared(platform: string, env: Record<string, string | undefined>): boolean;
  comparePng(actual: Uint8Array, expected: Uint8Array): Comparison;
  summaryMarkdown(results: ReadonlyArray<{ name: string; outcome: Outcome; detail: string }>, chrome: string): string;
  pickShots(dir: string, names: readonly string[], maxBytes?: number): Promise<{ picked: string[]; refused: string[] }>;
  stableShot(take: () => Promise<Uint8Array>): Promise<{ shot: Uint8Array; stable: boolean }>;
  shotProblem(entry: string, bytes: Uint8Array): string | undefined;
  baselineError(rel: string, bytes: Uint8Array): string | undefined;
  staleShots(entries: readonly string[] | undefined, names: readonly string[]): string[];
  outFiles(name: string, outcome: Outcome): string[];
  unshotPaths(shotPaths: readonly string[], checked: readonly string[]): string[];
  unshotViews(shotPaths: readonly string[], checked: readonly string[]): string[];
  shotListProblems(compared: boolean, shotPaths: readonly string[], checked: readonly string[]): string[];
  appendSummary(env: Record<string, string | undefined>, markdown: string): Promise<boolean>;
}
interface FetchModule {
  fetchShots(deps: {
    root: string;
    from?: string;
    exec(command: string, args: string[]): Promise<{ code: number; stdout: string }>;
    log(line: string): void;
  }): Promise<void>;
}

// The e2e modules import their siblings with .ts suffixes for Node's type stripping,
// which the root tsconfig does not allow, so they are loaded as test/webcheck.test.ts loads check.ts.
const png = (await import("../web/e2e/png" + ".ts")) as PngModule;
const shots = (await import("../web/e2e/screenshots" + ".ts")) as ScreenshotsModule;
const fetch = (await import("../web/e2e/fetch-shots" + ".ts")) as FetchModule;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function ihdr(width: number, height: number, depth = 8, colour = 6, interlace = 0): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = depth;
  data[9] = colour;
  data[12] = interlace;
  return chunk("IHDR", data);
}

function pngOf(...chunks: Buffer[]): Buffer {
  return Buffer.concat([SIGNATURE, ...chunks]);
}

const IEND = chunk("IEND", Buffer.alloc(0));

function solid(width: number, height: number, rgba: readonly [number, number, number, number]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return data;
}

function image(width: number, height: number, rgba: readonly [number, number, number, number] = [255, 255, 255, 255]): Rgba {
  return { width, height, data: solid(width, height, rgba) };
}

/** `image` with its first `count` pixels (from `from`) set to `rgba`. */
function changed(base: Rgba, count: number, rgba: readonly [number, number, number, number], from = 0): Rgba {
  const data = new Uint8Array(base.data);
  for (let p = from; p < from + count; p++) data.set(rgba, p * 4);
  return { width: base.width, height: base.height, data };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** A reference PNG row filter, for a decoder test that does not trust the decoder. */
function filterRow(type: number, row: Uint8Array, prev: Uint8Array | undefined, bpp: number): Buffer {
  const out = Buffer.alloc(row.length + 1);
  out[0] = type;
  for (let x = 0; x < row.length; x++) {
    const left = x >= bpp ? (row[x - bpp] ?? 0) : 0;
    const up = prev?.[x] ?? 0;
    const upLeft = prev !== undefined && x >= bpp ? (prev[x - bpp] ?? 0) : 0;
    const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][type] ?? 0;
    out[x + 1] = ((row[x] ?? 0) - predicted) & 0xff;
  }
  return out;
}

const temps: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "klyro-webshots-test-"));
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

function decodeError(bytes: Uint8Array): Error {
  try {
    png.decodePng(bytes);
  } catch (error) {
    return error as Error;
  }
  throw new Error("decodePng did not throw");
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

describe("the PNG codec", () => {
  it("round-trips a 3x2 RGBA image", () => {
    const img: Rgba = { width: 3, height: 2, data: Uint8Array.from({ length: 24 }, (_, i) => i) };
    const back = png.decodePng(png.encodePng(img));
    expect(back.width).toBe(3);
    expect(back.height).toBe(2);
    expect([...back.data]).toEqual([...img.data]);
  });

  it("undoes filters 0 to 4 on an RGB image and gives alpha 255", () => {
    const width = 4;
    const height = 5;
    const rgb = Uint8Array.from({ length: width * height * 3 }, (_, i) => (i * 37 + 11) % 256);
    const rows: Buffer[] = [];
    for (let y = 0; y < height; y++) {
      const row = rgb.subarray(y * width * 3, (y + 1) * width * 3);
      const prev = y > 0 ? rgb.subarray((y - 1) * width * 3, y * width * 3) : undefined;
      rows.push(filterRow(y, row, prev, 3));
    }
    const bytes = pngOf(ihdr(width, height, 8, 2), chunk("IDAT", deflateSync(Buffer.concat(rows))), IEND);
    const out = png.decodePng(bytes);
    expect(out.width).toBe(width);
    expect(out.height).toBe(height);
    const expected: number[] = [];
    for (let i = 0; i < rgb.length; i += 3) expected.push(rgb[i] ?? 0, rgb[i + 1] ?? 0, rgb[i + 2] ?? 0, 255);
    expect([...out.data]).toEqual(expected);
  });

  it.each([
    ["a text file", Buffer.from("not a png"), /not a PNG/],
    ["bit depth 16", pngOf(ihdr(2, 2, 16, 6), IEND), /unsupported PNG/],
    ["colour type 3", pngOf(ihdr(2, 2, 8, 3), IEND), /unsupported PNG/],
    ["interlace 1", pngOf(ihdr(2, 2, 8, 6, 1), IEND), /unsupported PNG/],
    ["a 100000 x 100000 header", pngOf(ihdr(100000, 100000)), /PNG too large/],
    ["a 1x1 image inflating to 10 MB", pngOf(ihdr(1, 1), chunk("IDAT", deflateSync(Buffer.alloc(10_000_000))), IEND), /PNG too large/],
    ["a chunk running past the end", Buffer.concat([pngOf(ihdr(1, 1)), Buffer.from([0, 0, 3, 232, 0x49, 0x44, 0x41, 0x54, 1, 2, 3])]), /truncated PNG/],
    ["no IDAT", pngOf(ihdr(1, 1), IEND), /truncated PNG/],
    ["a 4x4 image with 2 rows", pngOf(ihdr(4, 4), chunk("IDAT", deflateSync(Buffer.alloc(2 * (1 + 16)))), IEND), /truncated PNG/],
    ["filter byte 5", pngOf(ihdr(1, 1), chunk("IDAT", deflateSync(Buffer.from([5, 1, 2, 3, 4]))), IEND), /bad PNG filter/],
  ])("refuses %s", (_, bytes, message) => {
    const error = decodeError(bytes);
    expect(error).toBeInstanceOf(png.PngError);
    expect(error.message).toMatch(message);
  });
});

// ---------------------------------------------------------------------------
// Comparison, names, where shots run
// ---------------------------------------------------------------------------

describe("comparing two shots", () => {
  const white = image(10, 10);
  const a = png.encodePng(white);

  it("finds the same image the same", () => {
    expect(shots.comparePng(a, a)).toEqual({ kind: "same" });
  });

  it("lets one pixel off by 2, and 20 pixels off by 3, pass", () => {
    expect(shots.comparePng(png.encodePng(changed(white, 1, [253, 255, 255, 255])), a)).toEqual({ kind: "same" });
    expect(shots.comparePng(png.encodePng(changed(white, 20, [252, 255, 255, 255])), a)).toEqual({ kind: "same" });
  });

  it("fails 21 pixels off by 3", () => {
    const result = shots.comparePng(png.encodePng(changed(white, 21, [252, 255, 255, 255])), a);
    expect(result.kind).toBe("differs");
    expect(result.kind === "differs" ? [result.pixels, result.maxDelta] : []).toEqual([21, 3]);
  });

  it("reports another size", () => {
    expect(shots.comparePng(png.encodePng(image(10, 11)), a)).toEqual({
      kind: "size",
      actual: { width: 10, height: 11 },
      expected: { width: 10, height: 10 },
    });
  });

  it("paints differing pixels red and fades the rest of the baseline towards white", () => {
    const black = image(10, 10, [0, 0, 0, 255]);
    const result = shots.comparePng(png.encodePng(changed(black, 21, [255, 255, 255, 255])), png.encodePng(black));
    if (result.kind !== "differs") throw new Error(`expected differs, got ${result.kind}`);
    const diff = png.decodePng(result.diff);
    expect([diff.width, diff.height]).toEqual([10, 10]);
    for (let p = 0; p < 100; p++) {
      expect([...diff.data.subarray(p * 4, p * 4 + 4)]).toEqual(p < 21 ? [255, 0, 0, 255] : [191, 191, 191, 255]);
    }
  });
});

describe("the pixels of an area that are not one colour", () => {
  /** 4 by 3 pixels of rgb(200, 200, 200), with those of `over`, by "x,y", in another grey. */
  const grey = (over: Record<string, number> = {}): Rgba => {
    const data = new Uint8Array(4 * 3 * 4).fill(200);
    for (const [at, value] of Object.entries(over)) {
      const [x = 0, y = 0] = at.split(",").map(Number);
      data.fill(value, (y * 4 + x) * 4, (y * 4 + x) * 4 + 3);
    }
    return { width: 4, height: 3, data };
  };
  const area = { left: 1, top: 1, right: 3, bottom: 3 };

  it("counts those off by more than 2 and names the first, inside the area only", () => {
    expect(shots.strayPixels(grey(), area, [200, 200, 200])).toBeUndefined();
    expect(shots.strayPixels(grey({ "1,1": 202, "2,2": 198 }), area, [200, 200, 200])).toBeUndefined();
    expect(shots.strayPixels(grey({ "0,1": 0, "3,2": 0, "1,0": 0 }), area, [200, 200, 200])).toBeUndefined();
    expect(shots.strayPixels(grey({ "2,1": 0, "1,2": 203 }), area, [200, 200, 200])).toEqual({ count: 2, first: { x: 2, y: 1, colour: "rgb(0, 0, 0)" } });
  });

  it("counts a pixel outside the picture", () => {
    expect(shots.strayPixels(grey(), { left: 3, top: 2, right: 5, bottom: 4 }, [200, 200, 200])?.count).toBe(3);
  });
});

describe("shot names and where shots run", () => {
  it("names each shot by view, theme and width", () => {
    expect(shots.shotName("/board", "dark", 768)).toBe("board-dark-768");
    expect(shots.shotName("/system?tab=health", "dark", 360)).toBe("system-health-dark-360");
    expect(shots.expectedShots(["/board"])).toEqual(["board-dark-1280", "board-dark-360", "board-dark-768", "board-light-1280", "board-light-360", "board-light-768"]);
    expect(shots.SHOT_PATHS).toEqual(["/inbox", "/board", "/sessions", "/shipped", "/memory", "/environments", "/system?tab=health", "/settings", "/more", "/system?tab=updates", "/system?tab=improve", "/system?tab=activity", "/system?tab=sboms", "/design", "/signin", "/signin-tailscale", "/authorize", "/inbox-empty", "/studio-approve", "/runtime-sign-in", "/code-host-sign-in"]);
    const all = shots.expectedShots(shots.SHOT_PATHS);
    // A name is a file name: a view with a query that shotName does not turn into dashes fails here.
    for (const name of all) expect(name).toMatch(/^[a-z0-9-]+$/);
    expect(all).toHaveLength(126);
    expect(all).toContain("design-dark-1280");
    expect(all).toContain("settings-light-360");
    expect(all).toContain("signin-light-360");
    expect(all).toContain("signin-tailscale-light-360");
    expect(all).toContain("authorize-dark-1280");
    expect(all).toContain("inbox-empty-light-768");
    expect(all).toContain("studio-approve-light-360");
    expect(all).toContain("runtime-sign-in-dark-768");
    expect(all).toContain("code-host-sign-in-light-360");
  });

  it("adds the open session's terminal to the views' shots, in both themes at 1280px", () => {
    const views = shots.expectedShots(shots.SHOT_PATHS);
    const all = shots.allShots();
    expect(all.filter((name) => !views.includes(name))).toEqual(["terminal-rest-dark-1280", "terminal-rest-light-1280", "terminal-typing-dark-1280", "terminal-typing-light-1280"]);
    expect(all).toHaveLength(views.length + 4);
    expect(all).toEqual([...all].sort());
    expect(shots.shotHeight("terminal-rest-dark-1280")).toBe(900);
    expect(shots.staleShots(["terminal-rest-dark-1280.png", "terminal-rest-dark-360.png"], all)).toEqual(["terminal-rest-dark-360.png"]);
  });

  it("shoots /board full page and every other view as its first screen", () => {
    expect(shots.FULL_PAGE_SHOTS).toEqual(["/board"]);
    expect(shots.VIEWPORT_HEIGHT).toBe(900);
    expect(shots.fullPageShot("/board")).toBe(true);
    for (const p of shots.SHOT_PATHS.filter((p) => p !== "/board")) expect(shots.fullPageShot(p), p).toBe(false);
    expect(shots.shotHeight("board-dark-768")).toBeUndefined();
    expect(shots.shotHeight("design-light-360")).toBe(900);
    // 20 MiB: the size gate of the brief for #393 (rule 5), from decision screenshot-baselines-repo-size.
    const twentyMiB = 20 * 1024 * 1024;
    expect(shots.MAX_BASELINES_BYTES).toBe(twentyMiB);
  });

  it("masks only the live indicator and single-class or single-attribute regions", () => {
    expect(shots.SHOT_MASK[0]).toBe(".live");
    const banned = ["main", "body", "html", "header", "nav", "section", "*", ".view"];
    for (const selector of shots.SHOT_MASK.slice(1)) {
      expect(/^\.[a-z][a-z0-9-]*$/.test(selector) || /^\[[a-z-]+="[^"]+"\]$/.test(selector), selector).toBe(true);
      expect(banned, selector).not.toContain(selector);
    }
  });

  it("lists a checked view that is not shot", () => {
    expect(shots.unshotViews(["/board"], ["/board", "/inbox", "/design"])).toEqual([
      "webcheck screenshots: /inbox is checked but not shot; add it to SHOT_PATHS",
      "webcheck screenshots: /design is checked but not shot; add it to SHOT_PATHS",
    ]);
    expect(shots.unshotViews(shots.SHOT_PATHS, shots.SHOT_PATHS)).toEqual([]);
  });

  it("lists both kinds of shot list problem, and none when shots are not compared", () => {
    expect(shots.shotListProblems(true, ["/board", "/gone"], ["/board", "/design"])).toEqual([
      "webcheck screenshots: /gone is not a checked view",
      "webcheck screenshots: /design is checked but not shot; add it to SHOT_PATHS",
    ]);
    expect(shots.shotListProblems(false, ["/board", "/gone"], ["/board", "/design"])).toEqual([]);
    expect(shots.shotListProblems(true, shots.SHOT_PATHS, shots.SHOT_PATHS)).toEqual([]);
  });

  it("compares only on Linux in GitHub Actions", () => {
    expect(shots.screenshotsCompared("linux", { GITHUB_ACTIONS: "true" })).toBe(true);
    expect(shots.screenshotsCompared("darwin", { GITHUB_ACTIONS: "true" })).toBe(false);
    expect(shots.screenshotsCompared("linux", {})).toBe(false);
    expect(shots.screenshotsCompared("linux", { GITHUB_ACTIONS: "false" })).toBe(false);
  });

  it("names a baseline that does not decode", () => {
    const rel = "web/e2e/screenshots/board-dark-768.png";
    expect(shots.baselineError(rel, png.encodePng(image(2, 2)))).toBeUndefined();
    expect(shots.baselineError(rel, Buffer.from("not a png"))).toBe(
      "webcheck: web/e2e/screenshots/board-dark-768.png is not a usable PNG (not a PNG); delete it or replace it with ./zuke webshots",
    );
  });

  it("lists a shot path the run does not check", () => {
    expect(shots.unshotPaths(["/board", "/gone"], ["/board", "/design"])).toEqual(["webcheck screenshots: /gone is not a checked view"]);
  });

  it("lists baseline files no shot makes", () => {
    expect(shots.staleShots(["board-dark-768.png", "old-light-360.png", "notes.txt", "board-dark-768.diff.png"], shots.expectedShots(["/board"]))).toEqual([
      "board-dark-768.diff.png",
      "notes.txt",
      "old-light-360.png",
    ]);
    expect(shots.staleShots(undefined, shots.expectedShots(["/board"]))).toEqual([]);
  });

  it("leaves the files each outcome needs for the artifact", () => {
    expect(shots.outFiles("board-dark-768", "differs")).toEqual(["board-dark-768.png", "board-dark-768.expected.png", "board-dark-768.diff.png"]);
    expect(shots.outFiles("board-dark-768", "size")).toEqual(["board-dark-768.png", "board-dark-768.expected.png"]);
    expect(shots.outFiles("board-dark-768", "missing")).toEqual(["board-dark-768.png"]);
    expect(shots.outFiles("board-dark-768", "unstable")).toEqual(["board-dark-768.png"]);
    expect(shots.outFiles("board-dark-768", "same")).toEqual([]);
    expect(shots.outFiles("board-dark-768", "stale")).toEqual([]);
  });
});

describe("a stable shot", () => {
  const white = image(10, 10);
  const A = png.encodePng(white);
  const B = png.encodePng(changed(white, 21, [0, 0, 0, 255]));
  const C = png.encodePng(changed(changed(white, 21, [0, 0, 0, 255]), 21, [0, 0, 0, 255], 21));

  function taker(answers: Uint8Array[]): { take: () => Promise<Uint8Array>; calls: () => number } {
    let n = 0;
    return {
      take: async () => {
        const shot = answers[n];
        n++;
        if (shot === undefined) throw new Error("take called too often");
        return shot;
      },
      calls: () => n,
    };
  }

  it("holds after two equal shots", async () => {
    const t = taker([A, A]);
    expect(await shots.stableShot(t.take)).toEqual({ shot: A, stable: true });
    expect(t.calls()).toBe(2);
  });

  it("takes a third shot when the first two differ", async () => {
    const t = taker([A, B, B]);
    expect(await shots.stableShot(t.take)).toEqual({ shot: B, stable: true });
    expect(t.calls()).toBe(3);
  });

  it("gives up after three shots that all differ", async () => {
    const t = taker([A, B, C, A]);
    expect(await shots.stableShot(t.take)).toEqual({ shot: C, stable: false });
    expect(t.calls()).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Job summary
// ---------------------------------------------------------------------------

describe("the job summary", () => {
  it("tables the shots that do not match", () => {
    const md = shots.summaryMarkdown(
      [
        { name: "board-dark-768", outcome: "differs", detail: "21 pixels differ (max delta 3)" },
        { name: "board-light-360", outcome: "missing", detail: "no baseline" },
        { name: "board-light-768", outcome: "same", detail: "" },
      ],
      "140.0.1",
    );
    expect(md).toContain("## Screenshots");
    expect(md).toContain("Chrome 140.0.1. 2 of 3 screenshots do not match");
    expect(md).toContain("| board-dark-768 | 21 pixels differ (max delta 3) |");
    expect(md).toContain("| board-light-360 | no baseline |");
    expect(md).toContain("./zuke webshots");
    expect(md).not.toContain("board-light-768");
    expect(shots.summaryMarkdown([{ name: "board-light-768", outcome: "same", detail: "" }], "140.0.1")).toBe("");
  });

  it("appends to GITHUB_STEP_SUMMARY only when it is set and there is something to say", async () => {
    const dir = await tempDir();
    const file = join(dir, "summary.md");
    await writeFile(file, "before\n");
    expect(await shots.appendSummary({ GITHUB_STEP_SUMMARY: file }, "## Screenshots\n")).toBe(true);
    expect(await readFile(file, "utf8")).toBe("before\n## Screenshots\n");
    expect(await shots.appendSummary({ GITHUB_STEP_SUMMARY: file }, "")).toBe(false);
    expect(await readFile(file, "utf8")).toBe("before\n## Screenshots\n");
    expect(await shots.appendSummary({}, "## Screenshots\n")).toBe(false);
    expect(readdirSync(dir)).toEqual(["summary.md"]);
  });
});

// ---------------------------------------------------------------------------
// Picking from a downloaded artifact
// ---------------------------------------------------------------------------

const valid768 = png.encodePng(image(768, 900));

describe("picking screenshots from an artifact", () => {
  it("takes only expected names that are regular, valid PNGs of the right width", async () => {
    const dir = await tempDir();
    const outside = await tempDir();
    await writeFile(join(dir, "board-dark-768.png"), valid768);
    await writeFile(join(dir, "board-dark-768.expected.png"), valid768);
    await writeFile(join(dir, "board-dark-768.diff.png"), valid768);
    await writeFile(join(dir, "evil.png"), valid768);
    await writeFile(join(outside, "target.png"), png.encodePng(image(360, 900)));
    await symlink(join(outside, "target.png"), join(dir, "board-light-360.png"));
    await writeFile(join(dir, "board-light-768.png"), "not a png");
    await writeFile(join(dir, "board-light-1280.png"), png.encodePng(image(1000, 900)));
    await mkdir(join(dir, "board-dark-1280.png"));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "board-dark-360.png"), png.encodePng(image(360, 900)));

    const { picked, refused } = await shots.pickShots(dir, shots.expectedShots(["/board"]));
    expect(picked).toEqual(["board-dark-768.png"]);
    for (const entry of ["evil.png", "board-light-360.png", "board-light-768.png", "board-light-1280.png", "board-dark-1280.png", "sub"]) {
      expect(refused.filter((r) => r.startsWith(`${entry}:`)), entry).toHaveLength(1);
    }
    expect(refused).toHaveLength(6);
    expect(refused.some((r) => r.includes(".expected.png") || r.includes(".diff.png"))).toBe(false);
  });

  it("refuses a shot of a view other than /board that is not 900px tall", async () => {
    expect(shots.shotProblem("inbox-dark-768.png", png.encodePng(image(768, 901)))).toBe("901px tall, not 900px");
    expect(shots.shotProblem("inbox-dark-768.png", png.encodePng(image(768, 900)))).toBeUndefined();
    expect(shots.shotProblem("board-dark-768.png", png.encodePng(image(768, 5000)))).toBeUndefined();
    const dir = await tempDir();
    await writeFile(join(dir, "inbox-dark-768.png"), png.encodePng(image(768, 1200)));
    expect(await shots.pickShots(dir, shots.expectedShots(shots.SHOT_PATHS))).toEqual({
      picked: [],
      refused: ["inbox-dark-768.png: 1200px tall, not 900px"],
    });
  });

  it("checks the bytes it copies as it checks a picked file", () => {
    expect(shots.shotProblem("board-dark-768.png", valid768)).toBeUndefined();
    expect(shots.shotProblem("board-dark-360.png", valid768)).toBe("768px wide, not 360px");
    expect(shots.shotProblem("board-dark-768.png", Buffer.from("not a png"))).toMatch(/not a PNG/);
  });

  it("prints a refused name with a line break or a terminal escape quoted and escaped", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "x\nwebshots: wrote board-dark-768.png"), "x");
    await writeFile(join(dir, "red\u001b[31m\u009b.png"), "x");
    await writeFile(join(dir, "board-dark-768\u202egnp.png"), "x");
    const { refused } = await shots.pickShots(dir, shots.expectedShots(["/board"]));
    expect(refused).toEqual([
      '"board-dark-768\\u202egnp.png": not an expected screenshot name',
      '"red\\u001b[31m\\u009b.png": not an expected screenshot name',
      '"x\\nwebshots: wrote board-dark-768.png": not an expected screenshot name',
    ]);
    for (const r of refused) expect(r).toMatch(/^[\x20-\x7e]+$/);
  });

  it("refuses a file over the size limit", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "board-dark-768.png"), valid768);
    const { picked } = await shots.pickShots(dir, shots.expectedShots(["/board"]), valid768.length - 1);
    expect(picked).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ./zuke webshots
// ---------------------------------------------------------------------------

const SHA = "0123456789abcdef0123456789abcdef01234567";

interface FakeOptions {
  ghVersion?: string;
  ghCode?: number;
  branch?: string;
  runList?: string;
  headRepo?: string;
  downloadCode?: number;
  downloadFiles?: Record<string, Uint8Array>;
}

function fakeExec(options: FakeOptions = {}) {
  const calls: Array<[string, string[]]> = [];
  const runs = options.runList ?? JSON.stringify([{ databaseId: 42, status: "completed", conclusion: "failure", headSha: SHA }]);
  const files = options.downloadFiles ?? { "board-dark-768.png": valid768, "evil.png": valid768 };
  let downloadDir: string | undefined;
  const exec = async (command: string, args: string[]): Promise<{ code: number; stdout: string }> => {
    calls.push([command, args]);
    const key = `${command} ${args.slice(0, 2).join(" ")}`;
    if (key === "git rev-parse HEAD") return { code: 0, stdout: `${SHA}\n` };
    if (key === "git rev-parse --abbrev-ref") return { code: 0, stdout: `${options.branch ?? "klyro/205"}\n` };
    if (key === "gh --version" && options.ghCode !== undefined) return { code: options.ghCode, stdout: "" };
    if (key === "gh --version") return { code: 0, stdout: `${options.ghVersion ?? "gh version 2.63.1 (2024-12-11)"}\nhttps://github.com/cli/cli/releases/tag/v2.63.1\n` };
    if (key === "gh run list") return { code: 0, stdout: runs };
    if (key === "gh repo view") return { code: 0, stdout: "klyro-sh/klyro\n" };
    if (key === "gh api repos/{owner}/{repo}/actions/runs/42") return { code: 0, stdout: `${options.headRepo ?? "klyro-sh/klyro"}\n` };
    if (key === "gh run download") {
      const dir = args[args.indexOf("--dir") + 1] ?? "";
      downloadDir = dir;
      if ((options.downloadCode ?? 0) !== 0) return { code: options.downloadCode ?? 1, stdout: "" };
      for (const [name, bytes] of Object.entries(files)) await writeFile(join(dir, name), bytes);
      return { code: 0, stdout: "" };
    }
    throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
  };
  return { exec, calls, downloadDir: () => downloadDir };
}

describe("./zuke webshots", () => {
  it("copies the valid screenshots of the newest CI run of HEAD, after checking gh, the run and its repo", async () => {
    const root = await tempDir();
    const fake = fakeExec();
    const lines: string[] = [];
    await fetch.fetchShots({ root, exec: fake.exec, log: (l) => lines.push(l) });

    const out = join(root, "web", "e2e", "screenshots");
    expect(readFileSync(join(out, "board-dark-768.png")).equals(valid768)).toBe(true);
    expect(readdirSync(out)).toEqual(["board-dark-768.png"]);
    const tmp = fake.downloadDir() ?? "";
    expect(fake.calls).toEqual([
      ["git", ["rev-parse", "HEAD"]],
      ["gh", ["--version"]],
      ["git", ["rev-parse", "--abbrev-ref", "HEAD"]],
      [
        "gh",
        ["run", "list", "--workflow", "ci.yml", "--event", "pull_request", "--branch", "klyro/205", "--commit", SHA, "--limit", "1", "--json", "databaseId,status,conclusion,headSha"],
      ],
      ["gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]],
      ["gh", ["api", "repos/{owner}/{repo}/actions/runs/42", "--jq", ".head_repository.full_name"]],
      ["gh", ["run", "download", "42", "--name", "webshots", "--dir", tmp]],
    ]);
    expect(relative(tmpdir(), tmp).startsWith("..")).toBe(false);
    expect(relative(root, tmp).startsWith("..")).toBe(true);
    expect(existsSync(tmp)).toBe(false);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(
        /^webshots: refused evil\.png: .+$/.test(l) ||
          l === "webshots: wrote web/e2e/screenshots/board-dark-768.png" ||
          l === "webshots: 1 screenshot(s) from run 42; commit web/e2e/screenshots/",
        l,
      ).toBe(true);
    }
  });

  it("names the worker's route when gh does not start", async () => {
    const root = await tempDir();
    const fake = fakeExec({ ghCode: 127 });
    const error = await fetch.fetchShots({ root, exec: fake.exec, log: () => {} }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    const text = error?.message ?? "";
    expect(text).toContain("gh does not start; install gh 2.63.1 or later");
    const steps = ["klyro worker artifact <run> webshots", "unzip", "./zuke webshots --from <folder>"].map((step) => text.indexOf(step));
    expect(steps.every((at) => at > 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(fake.calls).toEqual([["git", ["rev-parse", "HEAD"]], ["gh", ["--version"]]]);
  });

  it("with --from, picks from the folder and runs no gh command", async () => {
    const root = await tempDir();
    const from = await tempDir();
    await writeFile(join(from, "board-dark-768.png"), valid768);
    await writeFile(join(from, "evil.png"), valid768);
    const fake = fakeExec();
    await fetch.fetchShots({ root, from, exec: fake.exec, log: () => {} });
    expect(readdirSync(join(root, "web", "e2e", "screenshots"))).toEqual(["board-dark-768.png"]);
    expect(fake.calls).toEqual([["git", ["rev-parse", "HEAD"]]]);
    expect(readdirSync(from).sort()).toEqual(["board-dark-768.png", "evil.png"]);
  });

  it.each<[string, FakeOptions, RegExp]>([
    ["gh 2.63.0", { ghVersion: "gh version 2.63.0 (2024-12-05)" }, /gh 2\.63\.0 is too old; update to 2\.63\.1 or later/],
    ["a detached HEAD", { branch: "HEAD" }, /HEAD is detached/],
    ["no run", { runList: "[]" }, /no ci.yml run for/],
    ["a run of another commit", { runList: JSON.stringify([{ databaseId: 42, status: "completed", conclusion: "failure", headSha: "f".repeat(40) }]) }, /is for another commit/],
    ["a run in progress", { runList: JSON.stringify([{ databaseId: 42, status: "in_progress", conclusion: "", headSha: SHA }]) }, /has not finished \(in_progress\)/],
    ["a fork's run", { headRepo: "someone/klyro" }, /run 42 is from a fork/],
    ["no artifact", { downloadCode: 1 }, /has no webshots artifact/],
    ["an artifact of only unusable files", { downloadFiles: { "evil.png": valid768 } }, /left no usable screenshot/],
    ["run list output that is not JSON", { runList: "not json" }, /gh run list gave unexpected output/],
  ])("refuses %s and writes nothing", async (_, options, message) => {
    const root = await tempDir();
    const fake = fakeExec(options);
    await expect(fetch.fetchShots({ root, exec: fake.exec, log: () => {} })).rejects.toThrow(message);
    expect(existsSync(join(root, "web", "e2e", "screenshots"))).toBe(false);
    const tmp = fake.downloadDir();
    if (tmp !== undefined) expect(existsSync(tmp)).toBe(false);
    if (options.ghVersion !== undefined) expect(fake.calls).toEqual([["git", ["rev-parse", "HEAD"]], ["gh", ["--version"]]]);
    if (options.headRepo !== undefined) expect(fake.calls.some(([c, a]) => c === "gh" && a[0] === "run" && a[1] === "download")).toBe(false);
  });

  it("says a failed download may have other causes, and how to see gh's reason, without printing gh's output", async () => {
    const root = await tempDir();
    const fake = fakeExec({ downloadCode: 1 });
    await expect(fetch.fetchShots({ root, exec: fake.exec, log: () => {} })).rejects.toThrow(
      "webshots: run 42 has no webshots artifact: its screenshots matched, or the Web checks job stopped before them. " +
        "If neither is so, the download failed (an artifact past its 7 days, the network or gh's sign-in): run gh run download 42 --name webshots yourself to see gh's reason",
    );
  });
});

// ---------------------------------------------------------------------------
// The committed baselines
// ---------------------------------------------------------------------------

describe("the committed baselines", () => {
  it("holds exactly the shots a run makes, each a valid PNG of its width and height, 20 MiB at most in all", () => {
    const dir = shots.SHOTS_DIR;
    const names = shots.allShots().map((n) => `${n}.png`);
    expect(readdirSync(dir).sort()).toEqual(names);
    let total = 0;
    for (const file of names) {
      const path = join(dir, file);
      const size = statSync(path).size;
      total += size;
      expect(size, file).toBeLessThanOrEqual(shots.MAX_SHOT_BYTES);
      const decoded = png.decodePng(readFileSync(path));
      expect(decoded.width, file).toBe(Number(/-(\d+)\.png$/.exec(file)?.[1]));
      const height = shots.shotHeight(file.slice(0, -".png".length));
      if (height === undefined) expect(decoded.height, file).toBeGreaterThanOrEqual(shots.VIEWPORT_HEIGHT);
      else expect(decoded.height, file).toBe(height);
    }
    expect(total).toBeLessThanOrEqual(shots.MAX_BASELINES_BYTES);
    // Decoding 72 PNGs passes vitest's default 5 s on a busy machine.
  }, 60_000);
});
