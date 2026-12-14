import { randomBytes } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "./clock.js";
import { ensurePrivateDir, isNotFound } from "./fsutil.js";

/**
 * friction.log: one line per thing that failed or slowed a session down,
 * appended and never edited. The triage marks an entry handled by appending a
 * line that names it.
 *
 *   F-1a2b3c | 2026-12-10 14:05 | klyro-worker-… | what failed | workaround | cause | open: detail
 *
 * An entry filed with `--by-owner` has an 8th field, `owner`. It is a claim any
 * session can make, so it may only move the next triage start earlier.
 */
export const FRICTION_STATUSES = ["open", "worked-around", "fixed", "expected"] as const;
export type FrictionStatus = (typeof FRICTION_STATUSES)[number];
export const OUTCOMES = ["fixed", "pr", "issue", "duplicate", "declined"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface FrictionEntry {
  readonly id: string;
  readonly at: string;
  readonly session: string;
  readonly what: string;
  readonly workaround: string;
  readonly cause: string;
  readonly status: string;
  readonly detail: string;
  /** Set on a line that marks another entry handled. */
  readonly handles?: string;
  /** The session said the owner reported it; a claim, not proof. */
  readonly byOwner?: true;
}

export interface NewFriction {
  readonly session: string;
  readonly what: string;
  readonly workaround?: string;
  readonly cause?: string;
  readonly status: FrictionStatus;
  readonly detail?: string;
  readonly byOwner?: boolean;
}

/** The 8th field of an owner-reported entry. */
const BY_OWNER = "owner";
export const HANDLES = /^handles (F-[0-9a-f]{6})$/;

export function frictionFile(stateDir: string): string {
  return join(stateDir, "friction.log");
}

/** A field never holds the separator or a line break. */
function field(text: string | undefined): string {
  const flat = (text ?? "").replace(/\s*\n\s*/g, " ").replaceAll(" | ", " ¦ ").replaceAll("|", "¦").trim();
  return flat === "" ? "-" : flat;
}

export class FrictionLog {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  private get file(): string {
    return frictionFile(this.deps.stateDir);
  }

  async add(entry: NewFriction): Promise<string> {
    if (entry.what.trim() === "") throw new Error("say what failed");
    return this.append(entry.session, entry.what, entry.workaround, entry.cause, `${entry.status}: ${field(entry.detail)}${entry.byOwner === true ? ` | ${BY_OWNER}` : ""}`);
  }

  /** Marks an entry handled: fixed here, sent as a PR or an issue, a duplicate, or declined with a reason. */
  async handle(id: string, outcome: Outcome, detail: string, session: string): Promise<string> {
    const all = await this.read();
    if (!all.some((e) => e.id === id && e.handles === undefined)) throw new Error(`${id} is not an entry in the friction log`);
    if (detail.trim() === "") throw new Error("say how it was handled: a PR or issue link, or the reason");
    return this.append(session, `handles ${id}`, undefined, undefined, `${outcome}: ${field(detail)}`);
  }

  async read(): Promise<FrictionEntry[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const entries: FrictionEntry[] = [];
    for (const line of text.split("\n")) {
      const parts = line.split(" | ");
      const byOwner = parts.length === 8 && parts[7] === BY_OWNER;
      if ((parts.length !== 7 && !byOwner) || !/^F-[0-9a-f]{6}$/.test(parts[0] ?? "")) continue;
      const [id, at, session, what, workaround, cause, last] = parts as [string, string, string, string, string, string, string];
      const colon = last.indexOf(": ");
      const status = colon === -1 ? last : last.slice(0, colon);
      const handles = HANDLES.exec(what)?.[1];
      entries.push({ id, at, session, what, workaround, cause, status, detail: colon === -1 ? "" : last.slice(colon + 2), ...(handles !== undefined ? { handles } : {}), ...(byOwner ? { byOwner } : {}) });
    }
    return entries;
  }

  /** Entries the triage has not handled yet; `expected` ones need nothing. */
  async pending(): Promise<FrictionEntry[]> {
    const all = await this.read();
    const handled = new Set(all.flatMap((e) => (e.handles !== undefined ? [e.handles] : [])));
    return all.filter((e) => e.handles === undefined && e.status !== "expected" && !handled.has(e.id));
  }

  private async append(session: string, what: string, workaround: string | undefined, cause: string | undefined, last: string): Promise<string> {
    const id = `F-${randomBytes(3).toString("hex")}`;
    const at = new Date(this.deps.clock.now()).toISOString().slice(0, 19).replace("T", " ");
    await ensurePrivateDir(dirname(this.file));
    await appendFile(this.file, `${[id, at, field(session), field(what), field(workaround), field(cause), last].join(" | ")}\n`, { mode: 0o600 });
    return id;
  }
}
