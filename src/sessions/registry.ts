import { readFile } from "node:fs/promises";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { STARTED_ROLES, type StartedRole } from "../runtimes/choices.js";

/**
 * The roles a session can have: the ones Klyro can start, not every one the owner can tune (`SESSION_ROLES`).
 * @deprecated The older name of `STARTED_ROLES` in src/runtimes/choices.ts, kept for the code that already uses it.
 */
export const ROLES = STARTED_ROLES;

/** @deprecated The older name of `StartedRole` in src/runtimes/choices.ts, kept for the code that already uses it. */
export type Role = StartedRole;

const recordSchema = z.strictObject({
  /** The tmux session name. */
  name: z.string().min(1),
  role: z.enum(STARTED_ROLES),
  /** The track (manager) or ticket (worker), as `owner/repo#n`; "friction" for the triage session. */
  ref: z.string().min(1),
  cwd: z.string().min(1),
  worktree: z.strictObject({ repoDir: z.string(), path: z.string(), branch: z.string() }).optional(),
  /** A worker's track, as `owner/repo#n`, when the runner started it. */
  track: z.string().optional(),
  /** The generated plugin folder it loaded (src/roles.ts), kept while it runs. */
  plugin: z.string().optional(),
  startedAt: z.iso.datetime(),
  /**
   * When Klyro first saw this session past Claude Code's folder-trust prompt
   * (running, another menu, or exited). Never cleared for this record; a new
   * start writes a new record without it.
   */
  leftTrustAt: z.iso.datetime().optional(),
});

export type SessionRecord = z.infer<typeof recordSchema>;

const fileSchema = z.strictObject({ version: z.literal(1), sessions: z.array(recordSchema) });

export class SessionRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionRegistryError";
  }
}

export interface RegistryOptions {
  readonly clock?: Clock;
}

/**
 * The sessions Klyro started, kept in `<state>/sessions.json`. Every change
 * reads, changes and writes the file under its own lock
 * (`sessions.json.lock`), apart from the sessions lock, so no write loses another.
 */
export class SessionRegistry {
  private readonly clock: Clock;

  constructor(
    private readonly file: string,
    options: RegistryOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
  }

  async list(): Promise<SessionRecord[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new SessionRegistryError(`${this.file}: not valid JSON (${(error as Error).message})`);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw new SessionRegistryError(`${this.file}:\n${z.prettifyError(parsed.error)}`);
    return parsed.data.sessions;
  }

  async get(name: string): Promise<SessionRecord | undefined> {
    return (await this.list()).find((record) => record.name === name);
  }

  /** Adds a record, or replaces the one with the same name. */
  async put(record: SessionRecord): Promise<void> {
    await this.locked(async () => {
      const others = (await this.list()).filter((r) => r.name !== record.name);
      await this.save([...others, recordSchema.parse(record)]);
    });
  }

  async remove(name: string): Promise<boolean> {
    return this.locked(async () => {
      const all = await this.list();
      const kept = all.filter((r) => r.name !== name);
      if (kept.length === all.length) return false;
      await this.save(kept);
      return true;
    });
  }

  /**
   * Records that the session `name` started at `startedAt` got past the
   * folder-trust prompt. Only that exact record changes, and only once: a
   * restarted session (another `startedAt`) or a record that has it already
   * is left alone. Returns whether it was set. `waitMs` bounds the wait for the lock.
   */
  async markLeftTrust(name: string, startedAt: string, at: string, options: { waitMs?: number } = {}): Promise<boolean> {
    return this.locked(async () => {
      const all = await this.list();
      const index = all.findIndex((r) => r.name === name && r.startedAt === startedAt && r.leftTrustAt === undefined);
      const found = all[index];
      if (found === undefined) return false;
      const next = [...all];
      next[index] = recordSchema.parse({ ...found, leftTrustAt: at });
      await this.save(next);
      return true;
    }, options.waitMs);
  }

  private locked<T>(fn: () => Promise<T>, waitMs?: number): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, ...(waitMs !== undefined ? { waitMs } : {}) }, fn);
  }

  private async save(sessions: SessionRecord[]): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`);
  }
}
