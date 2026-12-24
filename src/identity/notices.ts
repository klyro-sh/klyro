import { z } from "zod";
import type { Clock } from "../clock.js";
import { writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { clientKind, type OAuthClientKind } from "../web/shared.js";
import { fileExists, IDENTITY_LOCK, readStore } from "./common.js";
import { clientPage, type OAuthClient } from "./oauth.js";
import type { Device } from "./store.js";

/**
 * Which signed-in devices and approved OAuth clients the owner knows of (SPEC
 * "Identity"), in `<state>/identity/notices.json`. A device, or an approved
 * client, whose text (`device:<id>`, `client:<id>`) is not in the file is a
 * notice: the Inbox shows it until the owner settles or revokes it. A file
 * that is missing or broken settles nothing, so it hides nothing.
 *
 * The file changes under its own lock. The devices and the clients are read
 * while it is held, which takes none of their locks.
 */
const settledText = z.string().regex(/^(?:device|client):./);
const noticesFile = z.strictObject({ version: z.literal(1), settled: z.array(settledText) });

/** A new device or client, with nothing in it that a client or a passkey's owner chose. */
export interface Notice {
  /** `device:<id>` or `client:<id>`, as the file names it. */
  readonly id: string;
  readonly about: "device" | OAuthClientKind;
  /** The page it was added or approved on. */
  readonly page: "localhost" | "tailscale";
  /** When it signed in first, or was approved. */
  readonly since: string;
}

export type Settled =
  /** `changed` is false for a notice settled before: nothing was written. */
  | { readonly state: "settled"; readonly changed: boolean }
  /** No device, or no approved client, has the id. */
  | { readonly state: "gone" }
  /** The caller's device is new itself and may not settle this. */
  | { readonly state: "new-device" }
  /** The caller has no live session of a device that is there. */
  | { readonly state: "no-device" }
  /** A client's notice while the clients cannot be read. The error may name a path. */
  | { readonly state: "clients-unreadable"; readonly error: Error };

/** Where the notices come from: `devices.json` and `oauth.json`. */
export interface NoticeSources {
  readonly devices: () => Promise<readonly Device[]>;
  readonly clients: () => Promise<readonly OAuthClient[]>;
}

type Read<T> = { readonly rows: readonly T[] } | { readonly error: Error };

const deviceText = (device: Pick<Device, "id">): string => `device:${device.id}`;
const clientText = (client: Pick<OAuthClient, "id">): string => `client:${client.id}`;

export class NoticeStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
    private readonly sources: NoticeSources,
  ) {}

  /** Every notice, devices before clients, each oldest first. A list that cannot be read gives none of its kind. */
  async open(): Promise<Notice[]> {
    const settled = await this.settled();
    const devices = await read(async () => (await this.sources.devices()).map(deviceNotice));
    const clients = await read(async () => (await this.sources.clients()).flatMap(clientNotice));
    return [...unsettledOldestFirst(devices, settled), ...unsettledOldestFirst(clients, settled)];
  }

  /**
   * Makes the file when it is missing, with every device and approved client
   * there is now, so that an update tells the owner of none of them. It never
   * changes a file that exists. A list it cannot read is left out, so what is
   * in it shows as new. It never throws; `log` gets one line for a problem.
   */
  async seed(log: (line: string) => void): Promise<void> {
    try {
      if (await fileExists(this.file)) return;
      const unread = await this.locked(async () => {
        if (await fileExists(this.file)) return [];
        const devices = await read(async () => (await this.sources.devices()).map(deviceText));
        const clients = await read(() => this.approved().then((all) => all.map(clientText)));
        await this.write([devices, clients].flatMap((kind) => ("rows" in kind ? kind.rows : [])));
        return [devices, clients].flatMap((kind) => ("error" in kind ? [kind.error.message] : []));
      });
      if (unread.length > 0) log(`Some signed-in devices or approved clients could not be read, so the Inbox shows them as new once they can be: ${unread.join("; ")}`);
    } catch (error) {
      log(`The signed-in devices and approved clients could not be recorded as known, so the Inbox shows them all as new: ${(error as Error).message}`);
    }
  }

  /**
   * Settles the notice `id` for the device `caller` names, if that device may:
   * a browser on Klyro's Mac may settle any, and so may a device that is
   * settled itself. Where there is neither, the device that signed in first
   * may, and is settled with it. Everything is read, decided and written under
   * the lock; `caller` is asked there too, so a session that just ended counts
   * for nothing.
   */
  async settle(id: string, caller: () => Promise<string | undefined>): Promise<Settled> {
    return this.locked(async () => {
      const own = await caller();
      if (own === undefined) return { state: "no-device" };
      const devices = await this.sources.devices();
      const self = devices.find((d) => d.id === own);
      if (self === undefined) return { state: "no-device" };
      const clients = await read(() => this.approved());
      if (id.startsWith("client:") && "error" in clients) return { state: "clients-unreadable", error: clients.error };
      const deviceTexts = new Set(devices.map(deviceText));
      const clientTexts = "rows" in clients ? new Set(clients.rows.map(clientText)) : undefined;
      if (!deviceTexts.has(id) && clientTexts?.has(id) !== true) return { state: "gone" };
      const settled = await this.settled();
      if (settled.has(id)) return { state: "settled", changed: false };

      const confirmed = (d: Device): boolean => settled.has(deviceText(d));
      const adds = [id];
      if (self.kind !== "local-browser" && !confirmed(self)) {
        // Phones only, and none of them confirmed: the first one speaks for the owner.
        const known = devices.some((d) => d.kind === "local-browser" || confirmed(d));
        const first = devices.reduce((a, b) => (Date.parse(b.enrolledAt) < Date.parse(a.enrolledAt) ? b : a));
        if (known || first !== self) return { state: "new-device" };
        adds.push(deviceText(self));
      }
      // With the clients unread nobody can say which of them are gone, so all of theirs stay.
      const kept = [...settled].filter((text) => (text.startsWith("client:") ? clientTexts?.has(text) !== false : deviceTexts.has(text)));
      await this.write([...new Set([...kept, ...adds])]);
      return { state: "settled", changed: true };
    });
  }

  private async approved(): Promise<OAuthClient[]> {
    return (await this.sources.clients()).filter((c) => c.approval !== undefined);
  }

  /** The settled texts; none when the file is missing or cannot be read. */
  private async settled(): Promise<ReadonlySet<string>> {
    const file = await readStore(this.file, noticesFile).catch(() => undefined);
    return new Set(file?.settled);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`${this.file}.lock`, { clock: this.clock, ...IDENTITY_LOCK }, fn);
  }

  private async write(settled: readonly string[]): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ version: 1, settled }, null, 2)}\n`);
  }
}

async function read<T>(rows: () => Promise<readonly T[]>): Promise<Read<T>> {
  try {
    return { rows: await rows() };
  } catch (error) {
    return { error: error as Error };
  }
}

/** The notices of one kind that are not settled; none when its list could not be read. */
function unsettledOldestFirst(kind: Read<Notice>, settled: ReadonlySet<string>): Notice[] {
  if ("error" in kind) return [];
  const open = kind.rows.filter((notice) => !settled.has(notice.id));
  return open.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

function deviceNotice(device: Device): Notice {
  return { id: deviceText(device), about: "device", page: device.kind === "local-browser" ? "localhost" : "tailscale", since: device.enrolledAt };
}

/** None for a client that waits. */
function clientNotice(client: OAuthClient): Notice[] {
  if (client.approval === undefined) return [];
  return [{ id: clientText(client), about: clientKind(client), page: clientPage(client), since: client.approval.at }];
}
