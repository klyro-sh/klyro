import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, identityCodes, identityStore, signInConfig } from "../context.js";
import { MIN_ID_PREFIX, type OAuthClient } from "../identity/oauth.js";
import { IdentityRemovalError, keysRemain, type Removed } from "../identity/removal.js";
import { Refusal } from "../refusal.js";
import { refuseUnlessOwnerTypes } from "../owner-only.js";
import { safeText } from "../text.js";
import { clientKind } from "../web/shared.js";
import type { ErrIo } from "./io.js";

const OWNER_ONLY = "run `klyro identity` yourself, in a terminal on Klyro's machine; a Klyro session or a script never does";

const SIGN_IN_OFF = "Sign-in is off, so no client can connect: `klyro config set identity.signIn true` turns it on.";

/** The name a client chose, which nobody checked, or that it chose none. */
const nameOf = (client: OAuthClient): string => (client.name === undefined ? "(no name)" : `"${safeText(client.name)}"`);

/** What the client is by its registered address, which any program can register. */
const kindOf = (client: OAuthClient): string => (clientKind(client) === "app" ? "mobile app" : "MCP client");

/**
 * `klyro identity …`: the owner's way into passkey sign-in (SPEC "Identity").
 * Only the owner, typing in a terminal outside every Klyro session, makes a
 * code, resets sign-in, or lists and revokes OAuth clients.
 */
export function registerIdentityCommands(program: Command, deps: ContextDeps, io: ErrIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const warn = (line: string) => io.err(`${line}\n`);
  const store = () => identityStore(deps, warn);
  const ownerOnly = () => refuseUnlessOwnerTypes(deps, OWNER_ONLY);
  const printCode = async () => {
    const { code } = await identityCodes(deps).issue();
    const { inbox, identity: signIn, remote } = (await loadConfig(deps.paths.configFile)).config;
    print(`Code: ${code}`);
    print(`It works once, within 10 minutes, at http://localhost:${inbox.port}/inbox; a new code replaces it.`);
    print("Enter it on the page's sign-in screen.");
    if (remote.enabled) {
      print("On the Tailscale page it signs in a passkey that has no device record yet.");
      print("A new device registers its passkey there with a code from `klyro remote enroll` instead.");
    }
    if (!signIn.signIn) print("Sign-in is off: the code works only once `klyro config set identity.signIn true` turned it on.");
  };

  const identity = program.command("identity").description("Passkey sign-in to Klyro's web app: codes, OAuth clients and reset (the owner only, in a terminal)");

  identity
    .command("code")
    .description("Print a one-time sign-in code (10 minutes, one use, five tries)")
    .action(async () => {
      ownerOnly();
      await printCode();
    });

  identity
    .command("reset")
    .description("Forget every sign-in device and session and every OAuth client, then print a new code; passkeys and the app's signing keys stay as they are")
    .action(async () => {
      ownerOnly();
      await store().reset();
      print("Forgot every sign-in device and session, and every OAuth client with its tokens.");
      await printCode();
    });

  const clients = identity
    .command("clients")
    .description("List the OAuth clients you approved and the ones that wait")
    .action(async () => {
      ownerOnly();
      const { clients: stored, phones } = store();
      const all = await stored.list();
      const read = await phones.counting(() => signInConfig(deps).signInOn());
      if ("unreadable" in read) warn(`The app's phones for push notifications could not be read, so none is shown: ${(read.unreadable as Error).message}`);
      const pushOf = (id: string): string => {
        const phone = "unreadable" in read ? undefined : read.phones.find((p) => p.client === id);
        return phone === undefined ? "" : `  registered for push notifications: ${phone.platform} since ${phone.registeredAt}`;
      };
      const approved = all.filter((c) => c.approval !== undefined);
      const waiting = all.filter((c) => c.approval === undefined);
      print(approved.length === 0 ? "No approved clients." : "Approved clients:");
      for (const c of approved) print(`  ${c.id}  ${nameOf(c)}  ${kindOf(c)}  ${safeText(c.origin)}  ${c.approval?.scopes.join(" ")}  approved ${c.approval?.at}  ${c.lastSeenAt === undefined ? "never seen" : `last seen ${c.lastSeenAt}`}${pushOf(c.id)}`);
      if (waiting.length > 0) print("Waiting for your approval:");
      for (const c of waiting) print(`  ${c.id}  ${nameOf(c)}  ${kindOf(c)}  ${safeText(c.origin)}  registered ${c.registeredAt}`);
      if (!(await loadConfig(deps.paths.configFile)).config.identity.signIn) print(SIGN_IN_OFF);
    });

  clients
    .command("revoke <id>")
    .description(`Remove a client, its tokens and its app signing key; the first ${MIN_ID_PREFIX} or more characters of its id are enough`)
    .action(async (id: string) => {
      ownerOnly();
      if (id.length < MIN_ID_PREFIX) throw new Refusal(`give the client's id, or at least its first ${MIN_ID_PREFIX} characters; \`klyro identity clients\` lists them`);
      const identities = store();
      const say = ({ clients: gone, keys }: Removed) => {
        for (const c of gone) print(`Removed ${c.approval === undefined ? "the waiting client" : "the client"} ${c.id}  ${nameOf(c)}  ${safeText(c.origin)}, with its tokens${keys.length > 0 ? " and its app signing key" : ""}.`);
      };
      try {
        const removed = await identities.removeClient(id);
        if ("matches" in removed) {
          throw new Refusal(`${removed.matches === 0 ? "no client has" : `${removed.matches} clients have`} an id that starts with ${safeText(id)}, so nothing changed; \`klyro identity clients\` lists them`);
        }
        say(removed);
      } catch (error) {
        // Only the key's step is told of here: the client is gone, so this is no refusal and no plain failure.
        if (!(error instanceof IdentityRemovalError)) throw error;
        say(error.removed);
        print(await keysRemain(error.failed.keys?.error, identities, error.removed.clients.map((c) => c.id)));
        io.fail();
      }
      if (!(await loadConfig(deps.paths.configFile)).config.identity.signIn) print(SIGN_IN_OFF);
    });
}
