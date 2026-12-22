/**
 * Every request the web app makes goes through a path that sends the sign-in
 * token (klyro-sh/klyro#211): `api()`, the event stream and the terminal's
 * socket. This test reads the sources of web/src, without tests and `test-*`
 * helpers and with comments blanked out, and finds other ways out by pattern.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./strip-comments.js";

const ROOT = join(import.meta.dirname, "..");
const TERMINAL = "web/src/views/terminal/LiveTerminal.tsx";

interface Rule {
  readonly what: string;
  readonly pattern: RegExp;
  /** The files the pattern may match in; none when left out. */
  readonly allowed?: readonly string[];
  /** The only files the rule looks at; every file when left out. */
  readonly only?: readonly string[];
  /** Inputs the pattern must catch. */
  readonly bad: readonly string[];
}

const RULES: readonly Rule[] = [
  { what: "fetch", pattern: /\bfetch\b/, allowed: ["web/src/api.ts", "web/src/live.ts"], bad: ['await fetch("/api/now")', 'window.fetch("/x")', "const f = fetch;", 'globalThis["fetch"]("/x")'] },
  { what: "a WebSocket", pattern: /\bnew\s+(?:\w+\s*\.\s*)?WebSocket\b/, allowed: [TERMINAL], bad: ["new WebSocket(url)", "new window.WebSocket(url)", "new\n  WebSocket(url)"] },
  { what: "XMLHttpRequest", pattern: /\bXMLHttpRequest\b/, bad: ["new XMLHttpRequest()"] },
  { what: "EventSource", pattern: /\bEventSource\b/, bad: ['new EventSource("/api/events")'] },
  { what: "sendBeacon", pattern: /\bsendBeacon\b/, bad: ['navigator.sendBeacon("/api/x")'] },
  {
    what: "a link, image or form under /api/",
    pattern: /\b(?:href|src|action)\s*[=:]\s*\{?\s*["'`]\/api\//,
    bad: ['<a href="/api/now">', "<img src={`/api/x/${id}`} />", "<form action='/api/x'>", 'img.src = "/api/x"', '{ href: "/api/x" }'],
  },
  { what: "the console", pattern: /\bconsole\b/, only: ["web/src/session.ts", "web/src/api.ts", "web/src/live.ts", TERMINAL], bad: ["console.log(token)", 'console["error"](e)'] },
  { what: "the token's key", pattern: /klyro\.signin\b/, allowed: ["web/src/session.ts"], bad: ['localStorage.getItem("klyro.signin")'] },
];

/** What the rules find in one file. */
function offences(file: string, source: string): string[] {
  const text = stripComments(source, file);
  return RULES.filter((r) => (r.only === undefined || r.only.includes(file)) && r.allowed?.includes(file) !== true && r.pattern.test(text)).map((r) => `${file}: ${r.what}`);
}

async function sources(): Promise<string[]> {
  const entries = await readdir(join(ROOT, "web/src"), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.startsWith("test-"))
    .map((e) => relative(ROOT, join(e.parentPath, e.name)).split(sep).join("/"));
}

describe("the web app's requests", () => {
  it("leave only through api(), the event stream and the terminal", async () => {
    const files = await sources();
    const found: string[] = [];
    for (const file of files) found.push(...offences(file, await readFile(join(ROOT, file), "utf8")));
    expect(found).toEqual([]);
    // The files the rules name exist and are read.
    for (const file of RULES.flatMap((r) => [...(r.allowed ?? []), ...(r.only ?? [])])) expect(files).toContain(file);
  });

  it.each(RULES.flatMap((r) => r.bad.map((bad) => [r.what, bad, r] as const)))("the pattern for %s catches %s", (_what, bad, rule) => {
    expect(rule.pattern.test(bad)).toBe(true);
  });

  it("skips a comment and catches the code beside it", () => {
    expect(offences("web/src/other.ts", '// fetch("/api/now")\n/* new WebSocket(url) */')).toEqual([]);
    expect(offences("web/src/other.ts", 'const a = 1; // fine\nfetch("/api/now");')).toEqual(["web/src/other.ts: fetch"]);
    expect(offences("web/src/api.ts", 'fetch("/x"); console.log(1);')).toEqual(["web/src/api.ts: the console"]);
  });
});
