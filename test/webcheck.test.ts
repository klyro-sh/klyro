/**
 * The allowlist rule of `./zuke webcheck` (web/e2e/check.ts): a known issue
 * matches a failure by path, check and exact selector, whatever the theme and
 * width, and an entry that matches nothing in the run is reported as stale.
 * The browser checks themselves are proven by the run's own self-test.
 */
import { describe, expect, it } from "vitest";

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
interface CheckModule {
  matchKnownIssues(failures: readonly Failure[], known: readonly KnownIssue[]): { fresh: Failure[]; allowed: number; matched: Set<KnownIssue> };
  staleKnownIssues(known: readonly KnownIssue[], matched: ReadonlySet<KnownIssue>): string[];
  checkedPaths(nav: readonly string[]): string[];
  readonly UNLISTED_VIEWS: readonly string[];
  sizeProblems(controls: ReadonlyArray<{ kind: string; selector: string; height: number }>, token: string): Array<{ selector: string; detail: string }>;
}

// check.ts imports its siblings with .ts suffixes for Node's type stripping, which
// the root tsconfig does not allow, so it is loaded the way build.ts loads its helpers.
const check = (await import("../web/e2e/check" + ".ts")) as CheckModule;

const failure = (over: Partial<Failure> = {}): Failure => ({
  path: "/now",
  theme: "light",
  width: 360,
  check: "page-scroll",
  selector: 'table.table "Sessions"',
  detail: "scrollWidth 592 > clientWidth 360",
  ...over,
});
const entry = (over: Partial<KnownIssue> = {}): KnownIssue => ({
  path: "/now",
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
    const unused = entry({ path: "/improve", check: "escapes", selector: 'table.table "Findings"' });
    const { matched } = check.matchKnownIssues([failure()], [used, unused]);
    expect(check.staleKnownIssues([used, unused], matched)).toEqual(['stale known issue: /improve escapes table.table "Findings"']);
  });
});

describe("webcheck's paths", () => {
  it("checks /design, which the header does not link to", () => {
    expect(check.UNLISTED_VIEWS).toEqual(["/design"]);
  });

  it("adds each unlisted view after the header's views, once", () => {
    expect(check.checkedPaths(["/now", "/decisions"])).toEqual(["/now", "/decisions", "/design"]);
    expect(check.checkedPaths(["/now", "/design"])).toEqual(["/now", "/design"]);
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
