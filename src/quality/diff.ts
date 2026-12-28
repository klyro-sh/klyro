import { tooMuchOutput } from "../exec.js";
import { SUBMODULE_COMMITS } from "../sessions/safe-git.js";

/** What the scan's own code and its check for stored secrets share: how a diff is asked for and read. */

export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanError";
  }
}

export const DIFF_MAX_MB = 128;
/** A diff holds both versions of every image. Counted after decoding as UTF-8, where image data counts almost double: about 70 MB of images. */
export const DIFF_MAX_BYTES = DIFF_MAX_MB * 1024 * 1024;

/** Whether git stopped at DIFF_MAX_BYTES, so that its output is only a part. */
export function overDiffLimit(result: { readonly code: number; readonly stderr: string }): boolean {
  return result.code === 1 && result.stderr === tooMuchOutput("git", DIFF_MAX_BYTES);
}

/** A diff that user config, attributes and external tools cannot reshape. */
export const PLAIN_DIFF = [SUBMODULE_COMMITS, "--submodule=short", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--src-prefix=a/", "--dst-prefix=b/"];

/** The first line of a scanner's or git's text, cut to a length that fits a record. */
export function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 300);
}

/**
 * The path in a `+++ b/<path>` line: git ends a path holding a space with a
 * tab, and C-quotes one with a quote, backslash or control character (UTF-8
 * as octal escapes when core.quotePath is on).
 */
export function diffPath(text: string): string | undefined {
  const raw = text.replace(/\t$/, "");
  if (raw === "/dev/null") return undefined;
  const path = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? unquoteC(raw.slice(1, -1)) : raw;
  return path.startsWith("b/") ? path.slice(2) : path;
}

function unquoteC(text: string): string {
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\\": 92, '"': 34 };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const next = text[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(text.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}
