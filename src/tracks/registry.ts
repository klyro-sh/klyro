import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { GATE_NAMES, gateLooser, type GateName, gatesReader, type KlyroConfig } from "../config.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import type { KlyroPaths } from "../paths.js";
import { Refusal } from "../refusal.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { checkTrackName, storedTrackName } from "./name.js";

/**
 * The switches as stored: only those the owner set. Kept free of defaults so
 * that reading and saving the file never writes a default into it.
 */
const storedSwitchesSchema = z.strictObject({
  autoMerge: z.boolean().optional(),
  requireSignature: z.boolean().optional(),
  scenarioBeforeMerge: z.boolean().optional(),
  requireBriefReview: z.boolean().optional(),
  paused: z.boolean().optional(),
  readyFloor: z.number().int().min(0).max(50).optional(),
  qualityGate: z.boolean().optional(),
  holdNewDependencies: z.boolean().optional(),
});

/** Per-track switches (SPEC "Per-track switches"), defaults filled in. */
type StoredSwitches = z.infer<typeof storedSwitchesSchema>;
export type TrackSwitches = { [K in keyof StoredSwitches]-?: Exclude<StoredSwitches[K], undefined> };
export type SwitchName = keyof TrackSwitches;

export const DEFAULT_SWITCHES: TrackSwitches = {
  autoMerge: false,
  requireSignature: true,
  scenarioBeforeMerge: false,
  requireBriefReview: true,
  paused: false,
  readyFloor: 2,
  qualityGate: true,
  holdNewDependencies: true,
};

export const SWITCH_NAMES = Object.keys(DEFAULT_SWITCHES) as SwitchName[];

const entrySchema = z.strictObject({
  ref: z.string().refine((text) => {
    try {
      parseTicketRef(text);
      return true;
    } catch {
      return false;
    }
  }, "must be owner/repo#number"),
  addedAt: z.iso.datetime(),
  /** Only the switches the owner set; the rest take their defaults. */
  switches: storedSwitchesSchema.default({}),
  /** The short name the owner set. One that breaks the rule reads as unset, so a hand edit never stops the runner; the next write drops it. */
  name: z.unknown().transform(storedTrackName).optional(),
});

const fileSchema = z.strictObject({
  version: z.literal(1),
  tracks: z.array(entrySchema),
});

type RegistryFile = z.infer<typeof fileSchema>;

/**
 * Where a track's gate gets its value: the track's own switch, the config's
 * `gates` when they loosen it, or the default (also when `gates` spells it out).
 */
export type GateSource = "track" | "gates" | "default";
export type GateSources = Readonly<Record<GateName, GateSource>>;

export const DEFAULT_GATE_SOURCES: GateSources = Object.freeze(Object.fromEntries(GATE_NAMES.map((name) => [name, "default"])) as Record<GateName, GateSource>);

export interface RemoveOptions {
  /** Refuse a track with a gate of its own that is not looser than its default: removing and adding the track again would drop it. */
  readonly keepOwnGates?: boolean;
}

export interface TrackEntry {
  readonly ref: TicketRef;
  readonly addedAt: string;
  readonly switches: TrackSwitches;
  readonly gateSources: GateSources;
  /** The short name the owner set, when there is one. `namedTracks` gives the name to show. */
  readonly name?: string;
}

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

/**
 * The tracks this machine runs, kept in the config directory as tracks.json.
 * GitHub holds the tickets; this file holds only which tracks are active and
 * their switches.
 */
export class TrackRegistry {
  constructor(
    private readonly file: string,
    private readonly clock: Clock = systemClock,
    /** The config's `gates`, for a gate the track does not set; without it, the defaults apply. */
    private readonly gates?: () => Promise<KlyroConfig["gates"]>,
  ) {}

  async list(): Promise<TrackEntry[]> {
    const { tracks } = await this.read();
    const gates = await this.gates?.();
    return tracks.map((entry) => toEntry(entry, gates));
  }

  async get(ref: TicketRef): Promise<TrackEntry | undefined> {
    return (await this.list()).find((entry) => sameTicket(entry.ref, ref));
  }

  /** Adds a track; returns false when it was already there. */
  add(ref: TicketRef, now: Date): Promise<boolean> {
    return this.locked(() => this.addLocked(ref, now));
  }

  private async addLocked(ref: TicketRef, now: Date): Promise<boolean> {
    const data = await this.read();
    if (data.tracks.some((entry) => sameTicket(parseTicketRef(entry.ref), ref))) return false;
    data.tracks.push({ ref: formatTicketRef(ref), addedAt: now.toISOString(), switches: {} });
    await this.write(data);
    return true;
  }

  /** Throws a Refusal when `keepOwnGates` would refuse to remove the track now. */
  async checkOwnGates(ref: TicketRef): Promise<void> {
    refuseOwnGates(await this.read(), ref);
  }

  /** Removes a track; returns false when it was not there. */
  remove(ref: TicketRef, options: RemoveOptions = {}): Promise<boolean> {
    return this.locked(() => this.removeLocked(ref, options));
  }

  private async removeLocked(ref: TicketRef, options: RemoveOptions): Promise<boolean> {
    const data = await this.read();
    if (options.keepOwnGates === true) refuseOwnGates(data, ref);
    const kept = data.tracks.filter((entry) => !sameTicket(parseTicketRef(entry.ref), ref));
    if (kept.length === data.tracks.length) return false;
    await this.write({ ...data, tracks: kept });
    return true;
  }

  /** Sets one switch. `value` is read as JSON (true, false, 3); exactly `default` removes the track's own value. `before` is the switch's value in use until now. */
  setSwitch(ref: TicketRef, name: string, value: string): Promise<{ switches: TrackSwitches; before: boolean | number }> {
    return this.locked(() => this.setSwitchLocked(ref, name, value));
  }

  /**
   * Sets the track's short name and returns it as stored, with the one it had
   * before. An empty name removes it, so the derived one shows; undefined is no
   * name of its own.
   */
  async setName(ref: TicketRef, name: string): Promise<{ name: string | undefined; before: string | undefined }> {
    const checked = checkTrackName(name);
    if (!checked.ok) throw new RegistryError(checked.why);
    return this.locked(async () => {
      const data = await this.read();
      const entry = needTrack(data, ref);
      const before = entry.name;
      if (checked.name === "") delete entry.name;
      else entry.name = checked.name;
      await this.write(data);
      return { name: entry.name, before };
    });
  }

  /** Read-change-write runs under one lock: the CLI and the web page may change tracks at once. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 30_000, retryMs: 50 }, fn);
  }

  private async setSwitchLocked(ref: TicketRef, name: string, value: string): Promise<{ switches: TrackSwitches; before: boolean | number }> {
    if (!(SWITCH_NAMES as string[]).includes(name)) {
      throw new RegistryError(`"${name}" is not a track switch; use one of ${SWITCH_NAMES.join(", ")}`);
    }
    const data = await this.read();
    const entry = needTrack(data, ref);
    const switches: Record<string, unknown> = { ...entry.switches };
    if (value === "default") delete switches[name];
    else switches[name] = parseSwitch(value);
    const checked = storedSwitchesSchema.safeParse(switches);
    if (!checked.success) throw new RegistryError(`${name}: ${z.prettifyError(checked.error)}`);
    // Read once, so both sides of the change are over the same gates.
    const gates = await this.gates?.();
    const before = withDefaults(entry.switches, gates).switches[name as SwitchName];
    entry.switches = checked.data;
    await this.write(data);
    return { switches: withDefaults(checked.data, gates).switches, before };
  }

  private async read(): Promise<RegistryFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return { version: 1, tracks: [] };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new RegistryError(`${this.file}: not valid JSON (${(error as Error).message})`);
    }
    const result = fileSchema.safeParse(raw);
    if (!result.success) throw new RegistryError(`${this.file}:\n${z.prettifyError(result.error)}`);
    return result.data;
  }

  private async write(data: RegistryFile): Promise<void> {
    await ensurePrivateDir(dirname(this.file));
    await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

/** The track list's file in the config folder. */
export function tracksFile(configDir: string): string {
  return join(configDir, "tracks.json");
}

/** This machine's tracks, with the gates of its config. */
export function trackRegistry(paths: Pick<KlyroPaths, "configDir" | "configFile">): TrackRegistry {
  return new TrackRegistry(tracksFile(paths.configDir), systemClock, gatesReader(paths.configFile));
}

/** The track's gates that are looser than their defaults, and what loosens each: the doctor and the Settings page name them. */
export function looserGates(entry: Pick<TrackEntry, "switches" | "gateSources">): Array<{ name: GateName; from: "track" | "gates" }> {
  return GATE_NAMES.flatMap((name) => {
    const from = entry.gateSources[name];
    // A looser value never comes from the default; the check only narrows the type.
    return from !== "default" && gateLooser(name, entry.switches[name]) ? [{ name, from }] : [];
  });
}

function needTrack(data: RegistryFile, ref: TicketRef): RegistryFile["tracks"][number] {
  const entry = data.tracks.find((item) => sameTicket(parseTicketRef(item.ref), ref));
  if (entry === undefined) throw new RegistryError(`${formatTicketRef(ref)} is not a track here; add it first`);
  return entry;
}

function refuseOwnGates(data: RegistryFile, ref: TicketRef): void {
  const stored = data.tracks.find((entry) => sameTicket(parseTicketRef(entry.ref), ref))?.switches;
  const own = GATE_NAMES.find((name) => stored?.[name] !== undefined && !gateLooser(name, stored[name]));
  if (own === undefined) return;
  const track = formatTicketRef(ref);
  throw new Refusal(`${track} has its own ${own} setting, which removing the track would drop; remove it in a terminal with klyro track remove ${track}`);
}

function parseSwitch(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toEntry(entry: RegistryFile["tracks"][number], gates: KlyroConfig["gates"] | undefined): TrackEntry {
  return { ref: parseTicketRef(entry.ref), addedAt: entry.addedAt, ...withDefaults(entry.switches, gates), ...(entry.name !== undefined ? { name: entry.name } : {}) };
}

/**
 * The stored switches over the config's gates over the defaults, and where
 * each gate's value comes from. A switch stored as undefined counts as unset.
 */
function withDefaults(stored: StoredSwitches, gates: KlyroConfig["gates"] | undefined): Pick<TrackEntry, "switches" | "gateSources"> {
  const set = Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined));
  const sourceOf = (name: GateName): GateSource => {
    if (stored[name] !== undefined) return "track";
    return gates !== undefined && gateLooser(name, gates[name]) ? "gates" : "default";
  };
  return {
    // Only the gates that are track switches: gates.acceptResults is not one.
    switches: { ...DEFAULT_SWITCHES, ...(gates !== undefined ? Object.fromEntries(GATE_NAMES.map((name) => [name, gates[name]])) : {}), ...set } as TrackSwitches,
    gateSources: Object.fromEntries(GATE_NAMES.map((name) => [name, sourceOf(name)])) as Record<GateName, GateSource>,
  };
}
