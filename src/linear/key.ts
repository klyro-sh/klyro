import { createHash } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { rm } from "node:fs/promises";
import { loadConfig } from "../config.js";
import { writeFileAtomic } from "../fsutil.js";
import type { KlyroPaths } from "../paths.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { linearKeyRemovalStops, type LinearKeyStatus, type LinearKeyView, readLinearKey } from "../web/shared-linear-key.js";
import { HOW_TO_SET, linearKey, linearKeyFile } from "./config.js";

export interface LinearKeyDeps {
  readonly paths: Pick<KlyroPaths, "configDir" | "configFile">;
  /** The registered tracks. It must not need the config: a config that cannot be read is one reason to ask. */
  readonly tracks: () => Promise<readonly TicketRef[]>;
  readonly settings: Pick<SettingsService, "record">;
}

/** What a change left to say: the change counts, but its line in settings.log is missing. */
export interface LinearKeyChange {
  readonly warning?: string;
}

/** The SHA-256 of a key in lowercase hex: what the page's passkey signs in the key's place. */
export function linearKeyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Sets, replaces and removes the owner's Linear API key, `linear.key` in the
 * config folder, for the `klyro linear key` command and the row on the Settings
 * page. The value goes to that file and nowhere else.
 */
export class LinearKey {
  private readonly file: string;

  constructor(private readonly deps: LinearKeyDeps) {
    this.file = linearKeyFile(deps.paths.configDir);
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
    const read = readLinearKey(given);
    if ("refusal" in read) throw new InvalidRequest(read.refusal);
    const { key } = read;
    this.refuseFolder();
    await writeFileAtomic(this.file, `${key}\n`);
    const kept = this.holds(key);
    // The file changed either way, so the line is written either way.
    const change = await this.record(by, "klyro linear key set");
    if (!kept) throw new Error(`The key in ${this.file} may not be usable: it did not read back as it was written. Set it again ${HOW_TO_SET}`);
    return change;
  }

  /** Deletes the file, or a symlink and not its target; `removed` is false when there was none. */
  async remove(by: ChangeSource): Promise<LinearKeyChange & { readonly removed: boolean }> {
    if (!this.exists()) return { removed: false };
    await rm(this.file, { force: true });
    return { removed: true, ...(await this.record(by, "klyro linear key remove")) };
  }

  /** The status, the tracker and the registered Linear tracks, with null for what cannot be read. */
  async view(): Promise<LinearKeyView> {
    const tracker = await loadConfig(this.deps.paths.configFile).then(({ config }) => config.providers.tracker, () => null);
    const tracks = await this.deps.tracks().then((refs) => refs.map(formatTicketRef).filter((ref) => ref.startsWith("linear:")), () => null);
    return { status: this.status(), tracker, tracks };
  }

  /** What stops when the key is removed, to ask the owner first; undefined when Linear is not the tracker. */
  async removalStops(): Promise<string | undefined> {
    return linearKeyRemovalStops(await this.view());
  }

  private refuseFolder(): void {
    if (this.stat()?.isDirectory()) throw new Refusal(`${this.file} is a folder, not a key file. Move it away first; nothing was changed`);
  }

  /** What is at the file's place, a symlink itself and not its target; undefined for nothing. */
  private stat(): Stats | undefined {
    return lstatSync(this.file, { throwIfNoEntry: false });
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
