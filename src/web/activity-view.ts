import { ACTIVITY_CLIENTS, type ActivityEntry, type ActivityLog } from "../activity-log.js";
import type { IdentityStore } from "../identity/store.js";
import { InvalidRequest } from "../refusal.js";
import { safeText } from "../text.js";
import { HttpError } from "./api.js";
import { withoutPaths } from "./paths-text.js";
import { ACTIVITY_SHOWN, type ActivityClient, type ActivityDevice, type ActivityRow, type ActivityView } from "./shared-admin.js";

/** The longest device id a request may name, and so the longest a listed line may hold. */
const MAX_DEVICE = 100;
/** What `device` says for the lines with no device; a line whose device has this id is left out. */
const NO_DEVICE = "none";

/** The lines asked for: those that match every part given. */
export interface ActivityFilter {
  readonly client?: ActivityClient;
  readonly device?: string;
}

/** The filter a request's query names. */
export function activityFilter(query: URLSearchParams): ActivityFilter {
  const [asked, device] = [query.get("client"), query.get("device")];
  const client = ACTIVITY_CLIENTS.find((c) => c === asked);
  if (asked !== null && client === undefined) throw new InvalidRequest(`client must be one of ${ACTIVITY_CLIENTS.join(", ")}`);
  if (device !== null && (device === "" || device.length > MAX_DEVICE)) throw new InvalidRequest(`device must be a device's id of 1 to ${MAX_DEVICE} characters, or ${NO_DEVICE}`);
  return { ...(client !== undefined ? { client } : {}), ...(device !== null ? { device } : {}) };
}

export interface ActivitySources {
  readonly log: Pick<ActivityLog, "read">;
  readonly identity: { readonly devices: IdentityStore["devices"]; readonly appKeys: Pick<IdentityStore["appKeys"], "list"> };
  /** Klyro's own log, for why a file could not be read. */
  readonly report: (line: string) => void;
}

/**
 * The Activity tab's lines: the newest that match `filter`, and what the log
 * holds to filter by. The owner's OS user can write a line by hand, so all
 * text is escaped; `remote`, no local path leaves the machine either.
 */
export async function activityView({ log, identity, report }: ActivitySources, filter: ActivityFilter, remote: boolean): Promise<ActivityView> {
  const shown = (text: string): string => (remote ? withoutPaths(safeText(text)) : safeText(text));
  const rows = (await readable(log, report)).map((entry) => rowOf(entry, shown)).filter((row) => row !== undefined);
  const matching = rows.filter((row) => (filter.client === undefined || row.client === filter.client) && (filter.device === undefined || (row.device ?? NO_DEVICE) === filter.device));
  const labels = await labelsOf(async () => (await identity.devices()).map(({ id, label }) => [id, label]), "device names", report);
  // A line of the mobile app has its client's id, which the owner named with the client's key.
  const appLabels = await labelsOf(async () => (await identity.appKeys.list()).map(({ client, label }) => [client, label]), "names of the app's phones", report);
  const ids = new Set(rows.flatMap((row) => (row.device !== undefined ? [row.device] : [])));
  return {
    entries: matching.slice(0, ACTIVITY_SHOWN),
    more: matching.length > ACTIVITY_SHOWN,
    clients: ACTIVITY_CLIENTS.filter((client) => rows.some((row) => row.client === client)),
    devices: [...ids].map((id): ActivityDevice => {
      const label = labels?.get(id) ?? appLabels?.get(id);
      return { id, ...(label !== undefined ? { label: shown(label) } : {}) };
    }),
    ...(labels === undefined ? { devicesUnread: true as const } : {}),
  };
}

async function readable(log: ActivitySources["log"], report: ActivitySources["report"]): Promise<ActivityEntry[]> {
  try {
    return await log.read(Number.POSITIVE_INFINITY);
  } catch (error) {
    report(`The activity log could not be read: ${(error as Error).message}`);
    throw new HttpError(500, "the activity log could not be read; Klyro's log has the reason");
  }
}

/** Undefined for a line no request could ask for by its device. */
function rowOf({ at, actor, signed, action, subject, ok }: ActivityEntry, shown: (text: string) => string): ActivityRow | undefined {
  const device = actor.device === null ? undefined : safeText(actor.device);
  if (device !== undefined && (device === NO_DEVICE || device.length > MAX_DEVICE)) return undefined;
  return { at, client: actor.client, ...(device !== undefined ? { device } : {}), signed, action: shown(action), ...(subject !== undefined ? { subject: shown(subject) } : {}), ok };
}

/** The labels one store gives, by id as the answer shows it; undefined when the store cannot be read. */
async function labelsOf(read: () => Promise<ReadonlyArray<readonly [id: string, label: string]>>, what: string, report: ActivitySources["report"]): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    return new Map((await read()).map(([id, label]) => [safeText(id), label]));
  } catch (error) {
    report(`The activity page shows no ${what}: ${(error as Error).message}`);
    return undefined;
  }
}
