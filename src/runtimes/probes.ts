import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { KlyroConfig } from "../config.js";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import type { Env, KlyroPaths } from "../paths.js";
import { type KnownRuntime, resolveRuntime, type RuntimeDeps, type RuntimeProbe } from "./index.js";

/** What a probe needs of its caller: `klyro doctor` and the status in src/runtimes/status.ts share one cache. */
export interface ProbeDeps {
  readonly paths: Pick<KlyroPaths, "cacheDir" | "stateDir">;
  readonly run: Runner;
  /** Where a runtime's program is looked for; this process's when left out. */
  readonly env?: Env;
  /** The account's home folder; the system's answer when left out. */
  readonly home?: string;
  /** The owner's secrets, of which a probe lists only the names. Without it, a runtime that needs a key says that nobody looked for it. */
  readonly secrets?: NonNullable<RuntimeDeps["secrets"]>;
  /** What a test replaces of the `opencode` runtime. */
  readonly openCode?: NonNullable<RuntimeDeps["openCode"]>;
  /** Now, in epoch ms; defaults to the system's clock. */
  readonly now?: number;
  /** Lets tests reach a fake local model server. */
  readonly localFetch?: typeof fetch;
}

/** What a runtime that is probed or checked gets of its caller. */
export const probedRuntimeDeps = ({ paths, env, home, localFetch, secrets, openCode }: Omit<ProbeDeps, "run" | "now">): RuntimeDeps => ({
  stateDir: paths.stateDir,
  request: localFetch,
  ...(env === undefined ? {} : { env }),
  home,
  secrets,
  openCode,
});

/** An `ok` runtime probe is kept this long, so doctor and the Health page do not run the CLI on every refresh. */
export const RUNTIME_PROBE_CACHE_MS = 10 * 60_000;

/** One kept probe: only `RuntimeProbe`'s fields, with when and for which command it ran. */
const KeptProbe = z.object({
  at: z.number(),
  command: z.string(),
  probe: z.object({
    installed: z.boolean(),
    version: z.string().nullable(),
    requirement: z.string().nullable(),
    versionOk: z.boolean().nullable(),
    signedIn: z.boolean().nullable(),
  }),
});

/** True for a probe with no problem: only such a probe is kept, so a fix shows on the next run. A runtime with no sign-in is never kept: its local server may stop at any time. */
const probeOk = (p: RuntimeProbe) => p.installed && p.signedIn === true && p.versionOk === true;

/**
 * Each runtime's probe, from `runtime-probe.json` when an `ok` one for its id
 * and command is under 10 minutes old. The file is read once and written once;
 * a write that fails leaves the results as they are. With `force` no kept
 * probe counts for these ids: an `ok` answer is kept with the new time, and any
 * other takes the entry away.
 */
export async function probeRuntimes(deps: ProbeDeps, config: KlyroConfig, ids: readonly string[], { force = false }: { readonly force?: boolean } = {}): Promise<Map<string, PromiseSettledResult<RuntimeProbe>>> {
  const file = join(deps.paths.cacheDir, "runtime-probe.json");
  const now = deps.now ?? Date.now();
  // A file that does not parse, or an entry of the wrong shape, counts as no entry; its text is never shown.
  const kept: Record<string, unknown> = await readFile(file, "utf8")
    .then((text) => {
      const value: unknown = JSON.parse(text);
      return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    })
    .catch(() => ({}));
  /** The kept entry for `id` when it is an `ok` probe of `command` under 10 minutes old. */
  const freshEntry = (id: string, { command, signInArgs }: Pick<KnownRuntime, "command" | "signInArgs">): z.infer<typeof KeptProbe> | undefined => {
    // `probeOk` keeps no probe of a runtime without a sign-in, so an entry here is from before the config changed what this id is.
    if (force || signInArgs === null) return undefined;
    const entry = KeptProbe.safeParse(Object.hasOwn(kept, id) ? kept[id] : undefined);
    return entry.success && entry.data.command === command && now - entry.data.at <= RUNTIME_PROBE_CACHE_MS && probeOk(entry.data.probe) ? entry.data : undefined;
  };
  const settled = await Promise.allSettled(
    ids.map(async (id): Promise<RuntimeProbe> => {
      const runtime = resolveRuntime(config, id, probedRuntimeDeps(deps));
      const entry = freshEntry(id, runtime);
      if (entry !== undefined) return entry.probe;
      const { installed, version, requirement, versionOk, signedIn, problem, note } = await runtime.probe(deps.run);
      return { installed, version, requirement, versionOk, signedIn, ...(problem !== undefined ? { problem } : {}), ...(note !== undefined ? { note } : {}) };
    }),
  );
  const results = new Map(ids.map((id, i) => [id, settled[i] as PromiseSettledResult<RuntimeProbe>]));
  // Entries of runtimes not probed this run stay until they expire, so a runtime no longer in use drops out; each probed one is kept only while it is ok.
  const unexpired = (value: unknown): boolean => {
    const entry = KeptProbe.safeParse(value);
    return entry.success && now - entry.data.at <= RUNTIME_PROBE_CACHE_MS;
  };
  const next: Record<string, unknown> = Object.fromEntries(Object.entries(kept).filter(([id, value]) => !results.has(id) && unexpired(value)));
  for (const [id, result] of results) {
    if (result.status !== "fulfilled" || !probeOk(result.value)) continue;
    const runtime = resolveRuntime(config, id);
    // A probe served from the cache keeps its first time, so it still expires 10 minutes after it ran.
    next[id] = freshEntry(id, runtime) ?? { at: now, command: runtime.command, probe: result.value };
  }
  try {
    await ensurePrivateDir(deps.paths.cacheDir);
    await writeFileAtomic(file, JSON.stringify(next));
  } catch {
    // The cache only saves a probe; a folder it cannot write never changes a check's result.
  }
  return results;
}
