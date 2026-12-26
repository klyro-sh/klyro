import { REMOTE_OWNER_KEYS_NAME } from "../paths.js";
import type { Clock } from "../clock.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { KlyroConfig } from "../config.js";
import type { RemoteKey, RemoteKeyStore } from "../decisions/remote-keys.js";
import { causeWithoutPath, IdentityRemovalError, remainsOfPasskey, removedLines } from "../identity/removal.js";
import type { IdentityStore } from "../identity/store.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { backendUrl, checkServe, isKlyroRoute, isOwnRoute, planRemoval, planServe, PREFERRED_HTTPS_PORT, type ServeRecordStore, serveOrigin } from "./serve.js";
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

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function remoteSetup(deps: RemoteAdminDeps, options: { httpsPort?: number }, by: ChangeSource): Promise<string[]> {
  const lines: string[] = [];
  const ts = deps.tailscale;
  const self = await ts.self();
  if (self.login === "") throw new TailscaleError("Tailscale did not say which login this machine uses; run `tailscale status` and sign in");
  if (self.dnsName === "") throw new TailscaleError("this machine has no MagicDNS name; turn on MagicDNS and HTTPS certificates for your tailnet, then set it up again");
  const config = await deps.config();
  const named = options.httpsPort;
  if (named !== undefined && (!Number.isInteger(named) || named < 1 || named > 65535)) throw new InvalidRequest("--https-port must be a port number");
  const ports = [...new Set([PREFERRED_HTTPS_PORT, config.remote.httpsPort])];
  const backend = backendUrl(config.remote.port);
  const before = await ts.serveStatus();
  const record = await deps.records.read();
  const plan = planServe(before, { host: self.dnsName, backend, ports, ...(named !== undefined ? { named } : {}), ...(record !== undefined ? { record } : {}) });
  if (plan.action === "refuse") throw new Refusal(plan.reason);
  const addedAt = new Date(deps.clock.now()).toISOString();
  // Klyro's own route at another address: it goes once the new one is there.
  const old = record !== undefined && (record.port !== plan.port || record.host !== self.dnsName) ? record : undefined;
  const oldStays = old !== undefined && isOwnRoute(before, old) ? ` Klyro's earlier route on port ${old.port} is still there; \`tailscale serve --https=${old.port} off\` removes it.` : "";
  if (plan.action !== "keep") {
    // To repoint, tailscale serve sets the new backend on the `/` route that is there: there is no moment without a route, and a failure leaves the old one, as recorded.
    await ts.serveAdd(plan.port, backend);
    // Recorded before the check, so `klyro remote off` can still take the route away if the check fails.
    await deps.records.save({ host: self.dnsName, port: plan.port, backend, adopted: false, addedAt });
    let after;
    try {
      after = await ts.serveStatus();
    } catch (error) {
      // The record names the new route only, so this is the last time Klyro can name the old one.
      if (oldStays === "") throw error;
      throw new TailscaleError(`${messageOf(error)}.${oldStays}`, { cause: error });
    }
    if (!isKlyroRoute(after, plan.port, self.dnsName, backend)) {
      throw new TailscaleError(`tailscale serve did not show Klyro's route on port ${plan.port} as expected; check \`tailscale serve status\`. Nothing else was changed.${oldStays}`);
    }
  }
  // Moving to another port: the old route goes only when it is still exactly Klyro's own.
  if (old !== undefined) {
    try {
      const removal = planRemoval(await ts.serveStatus(), old);
      if (removal.action === "remove") await ts.serveRemove(removal.port);
      else lines.push(`The old route: ${removal.reason}.`);
    } catch (error) {
      // The new route works, so set up goes on.
      lines.push(`The old route on port ${old.port} could not be removed (${messageOf(error)}).${oldStays}`);
    }
  }
  await deps.records.save({ host: self.dnsName, port: plan.port, backend, adopted: plan.action === "keep" ? plan.adopted : false, addedAt });
  await deps.settings.setConfig("remote.login", self.login, by);
  await deps.settings.setConfig("remote.enabled", "true", by);
  const origin = serveOrigin(self.dnsName, plan.port);
  lines.push(
    plan.action === "add"
      ? `Added one route to tailscale serve: ${origin} → ${backend}. Nothing else in your serve config changed; funnel stays off.`
      : plan.action === "repoint"
        ? `Klyro's route in tailscale serve now points at ${backend}, at the same address: ${origin}. Nothing else in your serve config changed; funnel stays off.`
        : `Klyro's route is already in tailscale serve: ${origin} → ${backend}.`,
  );
  if (old !== undefined) lines.push(`The address was ${serveOrigin(old.host, old.port)} before: each device opens the new one and registers its passkey again.`);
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
 * Removes a remote passkey, then the devices it signed in with their sessions
 * and the OAuth clients it approved with their signing keys, for the page and
 * `klyro remote keys remove`. The key goes first and stays
 * removed when a later step fails: its public copy that may still hold it, or
 * its sign-in. `complete` is false then, and the lines say why; no
 * failure stops the other steps. No line holds a path or an error's message:
 * the page sends them to a phone as they are. Undefined when no key matches.
 */
export async function removeRemotePasskey(
  deps: { readonly remoteKeys: Pick<RemoteKeyStore, "remove">; readonly identity: Pick<IdentityStore, "removeForCredential" | "clients" | "appKeys"> },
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
    lines.push(...removedLines(await deps.identity.removeForCredential(removed.id)));
    return { lines, complete };
  } catch (error) {
    if (error instanceof IdentityRemovalError) lines.push(...removedLines(error.removed));
    lines.push(...(await remainsOfPasskey(error, deps.identity, removed.id)));
    return { lines, complete: false };
  }
}
