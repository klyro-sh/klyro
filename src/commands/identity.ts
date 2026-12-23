import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, identityCodes, identityStore } from "../context.js";
import { Refusal } from "../refusal.js";
import { refuseInSession } from "../owner-only.js";
import type { CommandIo } from "./tracks.js";

const OWNER_ONLY = "run `klyro identity` yourself, in a terminal on Klyro's machine; a Klyro session or a script never does";

/**
 * `klyro identity …`: the owner's way into passkey sign-in (SPEC "Identity").
 * Only the owner, typing in a terminal outside every Klyro session, makes a
 * code or resets sign-in.
 */
export function registerIdentityCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const ownerOnly = () => {
    refuseInSession(deps.env, OWNER_ONLY);
    if (!(deps.isTerminal ?? (() => process.stdin.isTTY === true && process.stdout.isTTY === true))()) throw new Refusal(OWNER_ONLY);
  };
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

  const identity = program.command("identity").description("Passkey sign-in to Klyro's web app: codes and reset (the owner only, in a terminal)");

  identity
    .command("code")
    .description("Print a one-time sign-in code (10 minutes, one use, five tries)")
    .action(async () => {
      ownerOnly();
      await printCode();
    });

  identity
    .command("reset")
    .description("Forget every sign-in device and session and every OAuth client, then print a new code; passkeys stay as they are")
    .action(async () => {
      ownerOnly();
      await identityStore(deps).reset();
      print("Forgot every sign-in device and session, and every OAuth client with its tokens.");
      await printCode();
    });
}
