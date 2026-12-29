import { realpath } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { isProtectedPath } from "../sessions/protected-paths.js";

/** How Klyro's own three programs, ./sandbox-inner.ts, ./sandbox-check.ts and ./sandbox-server.ts, get into the sandbox of ./process-sandbox.ts. */

export const LINUX_SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];
/** The folder that holds `dist` (or `src`), `node_modules` and `plugin`. */
export const KLYRO_ROOT = join(import.meta.dirname, "..", "..");

/** What one of Klyro's own three programs needs to start, beside the policy. */
export interface OwnProgram {
  readonly node: string;
  readonly file: string;
  /** Each library Node loaded from outside the system folders: the name it was loaded by, and its real path. */
  readonly libraries: readonly Library[];
  /** Klyro's package.json. Newer versions of Node stop when they find one they may not read. */
  readonly manifest: string;
}

interface Library {
  readonly name: string;
  readonly real: string;
}

let loaded: Promise<readonly Library[]> | undefined;

/** Read once, since Node loads its libraries when it starts; a read that failed is tried again. */
export function nodeLibraries(): Promise<readonly Library[]> {
  loaded ??= readLibraries().catch((error: unknown) => {
    loaded = undefined;
    throw error;
  });
  return loaded;
}

async function readLibraries(): Promise<readonly Library[]> {
  const system = process.platform === "darwin" ? ["/System", "/usr/lib", "/Library/Apple"] : LINUX_SYSTEM;
  // The types do not know this setting. Without it the report looks up the name of every open connection.
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const { excludeNetwork } = report;
  let sharedObjects: string[];
  report.excludeNetwork = true;
  try {
    ({ sharedObjects } = report.getReport() as unknown as { sharedObjects: string[] });
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
  const node = await realpath(process.execPath);
  const libraries: Library[] = [];
  for (const name of sharedObjects) {
    // An addon (`.node`) belongs to a package of Klyro's, not to Node.
    if (!isAbsolute(name) || name.endsWith(".node") || isProtectedPath(name, system)) continue;
    const real = await realpath(name).catch(() => undefined);
    if (real !== undefined && real !== node) libraries.push({ name, real });
  }
  return libraries;
}

export async function ownProgram(name: "sandbox-inner" | "sandbox-check" | "sandbox-server"): Promise<OwnProgram> {
  return {
    node: await realpath(process.execPath),
    file: await realpath(join(import.meta.dirname, name + extname(import.meta.filename))),
    libraries: await nodeLibraries(),
    manifest: await realpath(join(KLYRO_ROOT, "package.json")),
  };
}

/** Starts one of Klyro's own programs with Node. An OpenSSL settings file that may not be read would stop Node, so it gets an empty one. */
export const nodeCommand = (own: OwnProgram, args: readonly string[]) => [own.node, "--openssl-config=/dev/null", own.file, ...args];
