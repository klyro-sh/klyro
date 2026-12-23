import { realpath as nodeRealpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HookEvent } from "../runtimes/types.js";
import { expandHome, type GuardContext, guardFile } from "./hooks.js";

/** Resolves a path's symlinks, rejecting with a file-system error `code`; `node:fs/promises` by default. */
export type Realpath = (path: string) => Promise<string>;

/**
 * Why a read of a helper that runs as its own process (src/helper.ts) is
 * refused, or undefined when it may run. The helper reads only inside
 * `context.root`, its session's folder, and never a credential path there. A
 * search may name no path: it then runs in that folder. A rejected promise
 * means the check failed; the caller refuses the read.
 */
export async function helperReadReason(event: HookEvent | undefined, context: GuardContext, realpath: Realpath = nodeRealpath): Promise<string | undefined> {
  const { root } = context;
  if (root === undefined || !isAbsolute(root)) return "KLYRO_ROOT does not name the session's folder, so no read can be checked.";
  if (event?.kind !== "tool-call" || event.tool !== "read") return "a helper only reads files.";
  if (event.unreadable !== undefined) return `this call cannot be checked: ${event.unreadable}.`;
  const at: Folder = { root, realRoot: await realpath(root), context: { ...context, cwd: root }, realpath };

  let base = root;
  if (event.path !== undefined) {
    const path = await checkPath(event.path, root, at);
    if ("reason" in path) return path.reason;
    base = path.full;
  }
  if (event.pattern === undefined) return undefined;
  const folder = patternFolder(event.pattern);
  if (typeof folder !== "string") return folder.reason;
  const checked = await checkPath(folder, base, at);
  return "reason" in checked ? checked.reason : undefined;
}

interface Folder {
  readonly root: string;
  readonly realRoot: string;
  readonly context: GuardContext;
  readonly realpath: Realpath;
}

/** Checks one path, resolved against `base`: its full path when it may be read, else why not. */
async function checkPath(given: string, base: string, at: Folder): Promise<{ readonly full: string } | { readonly reason: string }> {
  // A tool may trim the path it gets, and so read another file than the one checked here.
  if (given !== given.trim()) return { reason: "a path may not start or end with a space." };
  const path = expandHome(given, at.context.home);
  if (path.startsWith("~")) return { reason: `${given} names a home folder; name files inside the session's folder.` };
  const full = resolve(base, path);
  const early = guardFile(given, at.context) ?? guardFile(full, at.context);
  if (early !== undefined) return { reason: early };
  // The path as written too: the system resolves `link/..` through the link, `resolve` does not.
  for (const candidate of new Set([full, isAbsolute(path) ? path : `${base}${sep}${path}`])) {
    const real = await realOf(candidate, at.realpath);
    const reason = guardFile(real, { ...at.context, root: at.realRoot, cwd: at.realRoot });
    if (reason !== undefined) return { reason };
    if (!isInside(at.realRoot, real)) return { reason: `${given === "" ? full : given} is outside the session's folder ${at.root}; a helper reads only inside it.` };
  }
  return { full };
}

/** The path's real path; for one that does not exist, its longest existing parent's with the rest appended. */
async function realOf(path: string, realpath: Realpath): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT" || parent === path) throw error;
    return join(await realOf(parent, realpath), basename(path));
  }
}

/** Whether a real path is the real folder `root` or inside it. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** `isInside` with both paths' links resolved first; false when either does not exist. */
export async function isReallyInside(root: string, path: string): Promise<boolean> {
  const [realRoot, real] = await Promise.all([root, path].map((p) => nodeRealpath(p).catch(() => undefined)));
  return realRoot !== undefined && real !== undefined && isInside(realRoot, real);
}

/**
 * The part of a Glob pattern that names one place: the folder before its
 * first wildcard, or all of a pattern without one. Stricter than Glob needs:
 * a pattern that could name a place in another way is refused, since a
 * helper can list the same files with a plainer one.
 */
function patternFolder(pattern: string): string | { readonly reason: string } {
  if (/\.\.|[~$\\]/.test(pattern)) return { reason: `the pattern ${pattern} holds "..", "~", "$" or a backslash; use a plain one inside the session's folder.` };
  let depth = 0;
  for (const char of pattern) {
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (char === "/" && depth > 0) return { reason: `the pattern ${pattern} holds a "/" inside braces; use one pattern per folder.` };
  }
  const wildcard = pattern.search(/[*?[{]/);
  if (wildcard === -1) return pattern;
  // Up to and with the last "/", so `<root>*/**` is checked as the root's parent.
  return pattern.slice(0, pattern.lastIndexOf("/", wildcard) + 1);
}
