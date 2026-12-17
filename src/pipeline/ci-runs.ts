import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../fsutil.js";
import { changeRepoKey, formatTicketRef, parseChangeRef, parseTicketRef } from "../refs.js";
import { type ClerkState, type ClerkStateStore, SENT_RETENTION_MS } from "./state.js";

// ci-runs.json: per ticket, the GitHub Actions run of the newest ci-failed the
// clerk sent with a run URL, keyed by the lowercased ticket ref. Only the clerk
// writes it, under clerk.lock; the Now page reads it and shows a run only while
// clerk.json records that PR at that head.

const NAME = "[A-Za-z0-9_.][A-Za-z0-9_.-]*";
const RUN_URL = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/actions/runs/[1-9]\\d{0,15}$`);

/** The most records ci-runs.json keeps, the newest first. */
export const CI_RUNS_KEPT = 200;

const runSchema = z.strictObject({ pr: z.string(), head: z.string(), url: z.string(), at: z.number() });
/** The file as a whole; each record is checked on its own, so one bad record drops only itself. */
const fileSchema = z.strictObject({ version: z.literal(1), runs: z.record(z.string(), z.unknown()) });

export type CiRunRecord = z.infer<typeof runSchema>;

export interface CiRunFound {
  readonly ticket: string;
  readonly run: CiRunRecord;
}

export function ciRunsFile(stateDir: string): string {
  return join(stateDir, "ci-runs.json");
}

/**
 * The URL as given when it is a GitHub Actions run page of the PR's own repo
 * (names ignore case); undefined otherwise, or when the PR ref does not parse.
 */
export function ciRunHref(url: string, pr: string): string | undefined {
  const match = RUN_URL.exec(url);
  if (match === null) return undefined;
  let repo: string;
  try {
    repo = changeRepoKey(parseChangeRef(pr));
  } catch {
    return undefined;
  }
  return `${match[1]}/${match[2]}`.toLowerCase() === repo ? url : undefined;
}

function ticketKey(text: string): string | undefined {
  try {
    return formatTicketRef(parseTicketRef(text)).toLowerCase();
  } catch {
    return undefined;
  }
}

/** The clerk's CI runs file. A missing, unparsable or invalid file reads as no runs. */
export class CiRunStore {
  constructor(private readonly deps: { readonly stateDir: string }) {}

  async read(): Promise<Map<string, CiRunRecord>> {
    // A Map, never a plain object, so a key such as __proto__ cannot reach a prototype.
    const runs = new Map<string, CiRunRecord>();
    let text: string;
    try {
      text = await readFile(ciRunsFile(this.deps.stateDir), "utf8");
    } catch {
      return runs;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return runs;
    }
    const file = fileSchema.safeParse(raw);
    if (!file.success) return runs;
    for (const [key, value] of Object.entries(file.data.runs)) {
      const run = runSchema.safeParse(value);
      const ticket = ticketKey(key);
      if (run.success && ticket !== undefined) runs.set(ticket, run.data);
    }
    return runs;
  }

  async record(found: readonly CiRunFound[], now: number): Promise<void> {
    const runs = await this.read();
    for (const f of found) runs.set(f.ticket.toLowerCase(), f.run);
    const kept = [...runs]
      .filter(([, run]) => now - run.at <= SENT_RETENTION_MS)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, CI_RUNS_KEPT);
    await writeFileAtomic(ciRunsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, runs: Object.fromEntries(kept) }, null, 2)}\n`);
  }
}

/** Each ticket's run URL while clerk.json records the same PR (any case) at the same head, checked again with ciRunHref. */
export function currentCiRuns(runs: ReadonlyMap<string, CiRunRecord>, tickets: ClerkState["tickets"]): Map<string, string> {
  const links = new Map<string, string>();
  for (const [key, run] of runs) {
    const pull = Object.hasOwn(tickets, key) ? tickets[key]?.pull : undefined;
    if (pull === undefined || pull.pr.toLowerCase() !== run.pr.toLowerCase() || pull.head !== run.head) continue;
    const href = ciRunHref(run.url, run.pr);
    if (href !== undefined) links.set(key, href);
  }
  return links;
}

/** What the Now page links as each ticket's CI run. */
export async function ciRunLinks(stateDir: string, clerk: Pick<ClerkStateStore, "read">): Promise<Map<string, string>> {
  return currentCiRuns(await new CiRunStore({ stateDir }).read(), (await clerk.read()).tickets);
}
