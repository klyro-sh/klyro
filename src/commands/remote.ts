import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, enrollmentStore, identityStore, remoteKeyStore, serveRecordStore, settingsService } from "../context.js";
import { refuseUnlessOwnerTypes } from "../owner-only.js";
import { type RemoteAdminDeps, remoteOff, remoteSetup, remoteState, remoteStatusLines } from "../remote/admin.js";
import { type KeysAnswer, listKeys, removeKey } from "../remote/keys.js";
import { serveOrigin } from "../remote/serve.js";
import { Tailscale } from "../remote/tailscale.js";
import type { ErrIo } from "./io.js";

const ENROLL_OWNER_ONLY = "run `klyro remote enroll` yourself, in a terminal on Klyro's machine; a Klyro session or a script never does";
const APP_KEY_OWNER_ONLY = "remove an app signing key yourself, in a terminal on Klyro's machine; a Klyro session or a script never does";

/**
 * `klyro remote …`: Klyro over Tailscale, through `tailscale serve` (SPEC
 * "Remote access"). Setup reads the node's serve config before it changes
 * anything, and `off` removes only the route setup recorded.
 */
export function registerRemoteCommands(program: Command, deps: ContextDeps, io: ErrIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const tailscale = () => new Tailscale(deps.run);
  const records = serveRecordStore(deps);

  const remote = program.command("remote").description("Reach Klyro from your other devices over Tailscale, on HTTPS through tailscale serve");

  const admin = (): RemoteAdminDeps => ({
    tailscale: tailscale(),
    records,
    settings: settingsService(deps),
    config: async () => (await loadConfig(deps.paths.configFile)).config,
    clock: deps.clock ?? systemClock,
  });

  remote
    .command("setup")
    .description("Add Klyro's HTTPS route to tailscale serve (without touching yours), record your Tailscale login, and turn remote access on")
    .option("--https-port <port>", "use this HTTPS port, also when Klyro has a route on another one; by default the port of Klyro's route, else 443, or remote.httpsPort (8443) when 443 is taken")
    .action(async (options: { httpsPort?: string }) => {
      const lines = await remoteSetup(admin(), options.httpsPort !== undefined ? { httpsPort: Number(options.httpsPort) } : {}, "cli");
      for (const line of lines) print(line);
    });

  remote
    .command("off")
    .description("Turn remote access off and remove the route Klyro added to tailscale serve (and nothing else)")
    .action(async () => {
      for (const line of await remoteOff(admin(), "cli")) print(line);
    });

  remote
    .command("status")
    .description("Say whether remote access is on, for whom, where, and whether Klyro's route is in place")
    .action(async () => {
      const state = await remoteState(admin());
      for (const line of remoteStatusLines(state, state.origin !== undefined ? await remoteKeyStore(deps).list() : [])) print(line);
    });

  remote
    .command("enroll")
    .description("Print a one-time code (10 minutes) that lets one of your devices register a passkey on the Tailscale page")
    .action(async () => {
      // Only the owner, typing in a terminal: never a Klyro session, never a script.
      refuseUnlessOwnerTypes(deps, ENROLL_OWNER_ONLY);
      const record = await records.read();
      const { remote: r } = (await loadConfig(deps.paths.configFile)).config;
      if (!r.enabled || record === undefined) throw new Error("remote access is off; run `klyro remote setup` first");
      const { code } = await enrollmentStore(deps).issue();
      print(`Code: ${code}`);
      print(`Open ${serveOrigin(record.host, record.port)}/inbox on your device within 10 minutes and register a passkey with this code. It works once; a new code replaces it.`);
    });

  const stores = () => ({ remoteKeys: remoteKeyStore(deps), identity: identityStore(deps, (line) => io.err(`${line}\n`)) });
  const answer = ({ lines, complete }: KeysAnswer): void => {
    for (const line of lines) print(line);
    if (!complete) io.fail();
  };
  const keys = remote.command("keys").description("Passkeys registered from your devices over Tailscale, and the mobile app's signing keys");
  keys
    .command("list", { isDefault: true })
    .description("List them; an app signing key with its fingerprint, and whether its client is still approved")
    .action(async () => answer(await listKeys(stores())));
  keys
    .command("remove <id>")
    // An id is random base64url and may start with a dash: it is still the id, not an option.
    .allowUnknownOption()
    .allowExcessArguments(false)
    .description(
      "Remove one (by id, or its first 6 or more characters). A passkey: answers it signed stop counting as signed, owner rulings it signed become ordinary facts, and the OAuth clients it approved go with their app signing keys. An app signing key goes with its client, only for you in a terminal",
    )
    .action(async (id: string) => answer(await removeKey(stores(), id, () => refuseUnlessOwnerTypes(deps, APP_KEY_OWNER_ONLY))));
}
