import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { movedPage } from "../src/web/pages.js";

describe("movedPage", () => {
  it("leads each old address to its new one, with its query", () => {
    const cases: ReadonlyArray<readonly [path: string, search: string, to: string]> = [
      ["/", "", "/inbox"],
      ["/decisions", "", "/inbox"],
      ["/decisions", "?id=a%26b", "/inbox?id=a%26b"],
      ["/now", "", "/board"],
      ["/now", "?x=1&x=2", "/board?x=1&x=2"],
      ["/health", "", "/system?tab=health"],
      ["/updates", "", "/system?tab=updates"],
      ["/improve", "", "/system?tab=improve"],
      ["/improve", "?finding=N-1&tab=x", "/system?tab=improve&finding=N-1"],
      ["/improve", "?tab=x&b=2&a=1&tab=y&b=3", "/system?tab=improve&b=2&a=1&b=3"],
    ];
    for (const [path, search, to] of cases) expect(movedPage(path, search), path + search).toBe(to);
  });

  it("keeps the values of a query it encodes anew", () => {
    const values = ["a&b", "a b", "//evil.example", "\r\nX: y", "é", "100%"];
    for (const value of values) {
      const to = movedPage("/improve", `?finding=${encodeURIComponent(value)}`) ?? "";
      expect(new URLSearchParams(to.slice(to.indexOf("?"))).get("finding")).toBe(value);
      expect(to).not.toMatch(/[\r\n]/);
    }
  });

  it("matches only the exact old addresses", () => {
    for (const path of ["//evil.example/decisions", "/decisions/", "/Decisions", "decisions", "", "/inbox", "/board", "/system", "/sessions", "/shipped", "/memory", "/settings", "/design", "/api/now", "/constructor", "/__proto__"]) {
      expect(movedPage(path, "?id=1"), path).toBeUndefined();
    }
  });

  it("imports nothing, so the web app and both servers can use it", async () => {
    expect(await readFile(new URL("../src/web/pages.ts", import.meta.url), "utf8")).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(/m);
  });
});
