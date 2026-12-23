import { REMOTE_OWNER_KEYS_NAME } from "../paths.js";
import type { Clock } from "../clock.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { KlyroConfig } from "../config.js";
import type { RemoteKey, RemoteKeyStore } from "../decisions/remote-keys.js";
import { type IdentityStore, IdentityStoreError } from "../identity/store.js";
import { LockTimeoutError } from "../lock.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { backendUrl, checkServe, isKlyroRoute, planRemoval, planServe, PREFERRED_HTTPS_PORT, type ServeRecordStore, serveOrigin } from "./serve.js";
import { type Tailscale, TailscaleError } from "./tailscale.js";

/**
 * Turning remote access on and off (SPEC "Remote access"), for `klyro remote`
 * and the Settings page alike. Setup reads the node's serve config before it
 * changes anything, and `off` removes only the route setup recorded. Each
 * returns the lines it reports; a refusal throws with what to do.
 */
export interface RemoteAdminDeps {
  readonly tailscale: Pick<Tailscale, "self" | "serveStatus" | "serveAdd" | "serveRemove">;
  readonly records: ServeRecordStore;
  readonly settings: Pick<SettingsService, "setConfig">;
  readonly config: () => Promise<KlyroConfig>;
  readonly clock: Clock;
}

export async function remoteSetup(deps: RemoteAdminDeps, options: { httpsPort?: number }, by: ChangeSource): Promise<string[]> {
  const lines: string[] = [];
  const ts = deps.tailscale;
  const self = await ts.self();
  if (self.login === "") throw new TailscaleError("Tailscale did not say which login this machine uses; run `tailscale status` and sign in");
  if (self.dnsName === "") throw new TailscaleError("this machine has no MagicDNS name; turn on MagicDNS and HTTPS certificates for your tailnet, then set it up again");
  const config = await deps.config();
  let ports: number[];
  if (options.httpsPort !== undefined) {
    if (!Number.isInteger(options.httpsPort) || options.httpsPort < 1 || options.httpsPort > 65535) throw new InvalidRequest("--https-port must be a port number");
    ports = [options.httpsPort];
  } else {
    ports = [...new Set([PREFERRED_HTTPS_PORT, config.remote.httpsPort])];
  }
  const backend = backendUrl(config.remote.port);
  const before = await ts.serveStatus();
  const record = await deps.records.read();
  const plan = planServe(before, { host: self.dnsName, backend, ports, ...(record !== undefined ? { record } : {}) });
  if (plan.action === "refuse") throw new Refusal(plan.reason);
  const addedAt = new Date(deps.clock.now()).toISOString();
  if (plan.action === "add") {
    await ts.serveAdd(plan.port, backend);
    // Recorded before the check, so `klyro remote off` can still take the route away if the check fails.
    await deps.records.save({ host: self.dnsName, port: plan.port, backend, adopted: false, addedAt });
    const after = await ts.serveStatus();
    if (!isKlyroRoute(after, plan.port, self.dnsName, backend)) {
      throw new TailscaleError(`tailscale serve did not show Klyro's route on port ${plan.port} as expected; check \`tailscale serve status\`. Nothing else was changed.`);
    }
  }
  // Moving to another port: the old route goes only when it is still exactly Klyro's own.
  if (record !== undefined && (record.port !== plan.port || record.host !== self.dnsName || record.backend !== backend)) {
    const old = planRemoval(await ts.serveStatus(), record);
    // The new route is recorded already when it was added; the old one is checked against the record it had.
    if (old.action === "remove") await ts.serveRemove(old.port);
    else if (old.action === "leave") lines.push(`The old route: ${old.reason}.`);
  }
  await deps.records.save({ host: self.dnsName, port: plan.port, backend, adopted: plan.action === "keep" ? plan.adopted : false, addedAt });
  await deps.settings.setConfig("remote.login", self.login, by);
  await deps.settings.setConfig("remote.enabled", "true", by);
  const origin = serveOrigin(self.dnsName, plan.port);
  lines.push(
    plan.action === "add"
      ? `Added one route to tailscale serve: ${origin} → ${backend}. Nothing else in your serve config changed; funnel stays off.`
      : `Klyro's route is already in tailscale serve: ${origin} → ${backend}.`,
  );
  lines.push(`Remote access is on for ${self.login}. Within 30 seconds the running inbox serves it; open ${origin}/inbox on a device signed in to Tailscale as ${self.login}.`);
  lines.push("To sign answers, settings and updates from that device, generate an enrollment code on Klyro's local Settings page (or run `klyro remote enroll` here) and register a passkey on its page.");
  return lines;
}

export async function remoteOff(deps: RemoteAdminDeps, by: ChangeSource): Promise<string[]> {
  const lines: string[] = [];
  await deps.settings.setConfig("remote.enabled", "false", by);
  lines.push("Remote access is off; the running inbox stops serving it within 30 seconds.");
  const record = await deps.records.read();
  if (record === undefined) return lines;
  let status;
  try {
    status = await deps.tailscale.serveStatus();
  } catch (error) {
    lines.push(`Could not read tailscale serve (${(error as Error).message}); Klyro's route on port ${record.port} was left. Turn remote access off again once Tailscale runs.`);
    return lines;
  }
  const plan = planRemoval(status, record);
  if (plan.action === "remove") {
    await deps.tailscale.serveRemove(plan.port);
    lines.push(`Removed Klyro's route ${serveOrigin(record.host, record.port)} from tailscale serve; the rest of your serve config is unchanged.`);
  } else {
    lines.push(`${plan.reason[0]?.toUpperCase() ?? ""}${plan.reason.slice(1)}.`);
  }
  await deps.records.remove();
  return lines;
}

export interface RemoteState {
  readonly enabled: boolean;
  readonly login: string | null;
  readonly httpsPort: number;
  /** Whether `remote.full` is on: every owner action and the web terminal are served over Tailscale. */
  readonly full: boolean;
  /** The Tailscale page's origin, once a route is recorded. */
  readonly origin?: string;
  readonly backend?: string;
  /** Whether Klyro's route is in place now; absent while remote access is off or has no route. */
  readonly route?: { readonly ok: boolean; readonly detail: string };
}

/** What `klyro remote status` reports, read from the config, the record and tailscale serve. */
export async function remoteState(deps: Pick<RemoteAdminDeps, "tailscale" | "records" | "config">): Promise<RemoteState> {
  const { remote: r } = await deps.config();
  const record = await deps.records.read();
  const base = { enabled: r.enabled && r.login !== null, login: r.login, httpsPort: r.httpsPort, full: r.full };
  if (!base.enabled || record === undefined) return base;
  const at = { ...base, origin: serveOrigin(record.host, record.port), backend: record.backend };
  try {
    const health = checkServe(await deps.tailscale.serveStatus(), record, record.host, backendUrl(r.port));
    return { ...at, route: { ok: health.ok, detail: health.ok ? "The route is in place." : `Problem: ${health.detail}` } };
  } catch (error) {
    return { ...at, route: { ok: false, detail: `Could not read tailscale serve: ${(error as Error).message}` } };
  }
}

/** The lines `klyro remote status` prints. */
export function remoteStatusLines(state: RemoteState, keys: readonly RemoteKey[]): string[] {
  if (!state.enabled) return ["Remote access is off. `klyro remote setup` turns it on."];
  const full = state.full
    ? "Full portal: on. Every owner action and the web terminal are served over Tailscale; `klyro config set remote.full false` turns it off."
    : "Full portal: off. `klyro config set remote.full true` opens every owner action and the web terminal over Tailscale.";
  if (state.origin === undefined) return [`Remote access is on for ${state.login ?? ""}, but has no HTTPS route yet; run \`klyro remote setup\`.`, full];
  return [
    `Remote access is on for ${state.login ?? ""} at ${state.origin}, served from ${state.backend ?? ""}.`,
    ...(state.route !== undefined ? [state.route.detail] : []),
    keys.length === 0 ? "No remote passkey yet: `klyro remote enroll` lets a device register one." : `${keys.length} remote passkey${keys.length === 1 ? "" : "s"}; \`klyro remote keys\` lists them.`,
    full,
  ];
}

/**
 * Removes a remote passkey, then the devices it signed in and their sessions,
 * for the page and `klyro remote keys remove`. The key goes first and stays
 * removed when a later step fails: its public copy that may still hold it, or
 * its sign-in. `complete` is false then, and the lines say why; neither
 * failure stops the other step. No line holds a path or an error's message:
 * the page sends them to a phone as they are. Undefined when no key matches.
 */
export async function removeRemotePasskey(
  deps: { readonly remoteKeys: Pick<RemoteKeyStore, "remove">; readonly identity: Pick<IdentityStore, "removeForCredential"> },
  id: string,
): Promise<{ readonly lines: string[]; readonly complete: boolean } | undefined> {
  const removed = await deps.remoteKeys.remove(id);
  if (removed === undefined) return undefined;
  const lines = [`Removed ${removed.label} (${removed.id.slice(0, 12)}).`];
  let complete = true;
  if (removed.trouble?.copy === "deleted") {
    lines.push(
      `The public copy of the devices' keys could not be rewritten (${causeWithoutPath(removed.trouble.error)}), so it was deleted: sessions may not count the other devices' rulings until \`klyro inbox serve\` starts again or a ruling is signed.`,
    );
  } else if (removed.trouble !== undefined) {
    complete = false;
    lines.push(
      `The passkey is removed, but its public copy could be neither rewritten nor deleted (${causeWithoutPath(removed.trouble.error)}), so sessions may still count that device's rulings. Delete ${REMOTE_OWNER_KEYS_NAME} from Klyro's state folder on Klyro's machine to end that.`,
    );
  }
  try {
    // By the key's full id: `id` may be only its start.
    await deps.identity.removeForCredential(removed.id);
    return { lines, complete };
  } catch (error) {
    lines.push(`The passkey is removed, but forgetting its device failed (${causeWithoutPath(error)}), so that device's sign-in may remain. Run \`klyro identity reset\` in a terminal to end it.`);
    return { lines, complete: false };
  }
}

/** Why a change to the store failed, never in the error's own words: they can hold a path, and the page may be read on another device. */
function causeWithoutPath(error: unknown): string {
  if (error instanceof IdentityStoreError) return "a sign-in file does not parse";
  if (error instanceof LockTimeoutError) return "another process holds the sign-in files";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unexpected error";
}
