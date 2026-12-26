import { lstatSync, type Stats } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { writeFileAtomic } from "../fsutil.js";
import type { KlyroPaths } from "../paths.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { linearKey } from "./config.js";

export interface LinearKeyDeps {
  readonly paths: Pick<KlyroPaths, "configDir" | "configFile">;
  /** The registered tracks. It must not need the config: a config that cannot be read is one reason to ask. */
  readonly tracks: () => Promise<readonly TicketRef[]>;
  readonly settings: Pick<SettingsService, "record">;
}

/** Whether a usable key is set. It says nothing about the value, not its length nor its end. */
export type LinearKeyStatus = { readonly state: "set" } | { readonly state: "none" } | { readonly state: "problem"; readonly message: string };

/** What a change left to say: the change counts, but its line in settings.log is missing. */
export interface LinearKeyChange {
  readonly warning?: string;
}

/** What a key must be. It names the rule only: no message here holds a value, its length or a part of it. */
export const LINEAR_KEY_RULE = "A Linear API key is 1 to 512 plain characters on one line, with no space inside. Nothing was changed.";
const USABLE = /^[\x21-\x7e]{1,512}$/;

/**
 * Sets, replaces and removes the owner's Linear API key, `linear.key` in the
 * config folder. Only the `klyro linear key` command uses it today; the field
 * on the Settings page is planned in klyro-sh/klyro#874. The value goes to that
 * file and nowhere else.
 */
export class LinearKey {
  private readonly file: string;

  constructor(private readonly deps: LinearKeyDeps) {
    this.file = join(deps.paths.configDir, "linear.key");
  }

  status(): LinearKeyStatus {
    try {
      return { state: linearKey(this.deps.paths.configDir) ? "set" : "none" };
    } catch (error) {
      return { state: "problem", message: (error as Error).message };
    }
  }

  /** Whether there is a file to remove, usable or not. A folder in its place is an error. */
  exists(): boolean {
    this.refuseFolder();
    return this.stat() !== undefined;
  }

  /** Stores the key given, without one line end after it and the spaces and tabs around it. It replaces whatever file or symlink is there. */
  async set(given: string, by: ChangeSource): Promise<LinearKeyChange> {
    const key = given.replace(/\r?\n$/, "").replace(/^[ \t]+|[ \t]+$/g, "");
    if (!USABLE.test(key)) throw new InvalidRequest(LINEAR_KEY_RULE);
    this.refuseFolder();
    await writeFileAtomic(this.file, `${key}\n`);
    const kept = this.holds(key);
    // The file changed either way, so the line is written either way.
    const change = await this.record(by, "klyro linear key set");
    if (!kept) throw new Error(`The key in ${this.file} may not be usable: it did not read back as it was written. Set it again with \`klyro linear key set\``);
    return change;
  }

  /** Deletes the file, or a symlink and not its target; `removed` is false when there was none. */
  async remove(by: ChangeSource): Promise<LinearKeyChange & { readonly removed: boolean }> {
    if (!this.exists()) return { removed: false };
    await rm(this.file, { force: true });
    return { removed: true, ...(await this.record(by, "klyro linear key remove")) };
  }

  /** What stops when the key is removed, to ask the owner first; undefined when Linear is not the tracker. */
  async removalStops(): Promise<string | undefined> {
    const tracker = await loadConfig(this.deps.paths.configFile).then(({ config }) => config.providers.tracker, () => undefined);
    if (tracker !== undefined && tracker !== "linear") return undefined;
    const config = tracker === undefined ? "The settings cannot be read, so Linear may be the tracker. " : "";
    return `${config}Without a key Klyro can read and change no Linear ticket until one is set. ${await this.linearTracks()}`;
  }

  private refuseFolder(): void {
    if (this.stat()?.isDirectory()) throw new Refusal(`${this.file} is a folder, not a key file. Move it away first; nothing was changed`);
  }

  /** What is at the file's place, a symlink itself and not its target; undefined for nothing. */
  private stat(): Stats | undefined {
    return lstatSync(this.file, { throwIfNoEntry: false });
  }

  private async linearTracks(): Promise<string> {
    let refs: readonly TicketRef[];
    try {
      refs = await this.deps.tracks();
    } catch {
      return "The registered tracks cannot be read, so Linear tracks may be among them.";
    }
    const linear = refs.map(formatTicketRef).filter((ref) => ref.startsWith("linear:"));
    return linear.length === 0 ? "No Linear track is registered." : `Registered Linear tracks: ${linear.join(", ")}.`;
  }

  private holds(key: string): boolean {
    try {
      return linearKey(this.deps.paths.configDir) === key;
    } catch {
      return false;
    }
  }

  private async record(by: ChangeSource, command: string): Promise<LinearKeyChange> {
    try {
      await this.deps.settings.record(by, command);
      return {};
    } catch (error) {
      return { warning: `The change is made, but settings.log has no line for it: ${(error as Error).message}` };
    }
  }
}
