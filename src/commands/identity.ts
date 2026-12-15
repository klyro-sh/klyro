import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, identityCodes, identityStore } from "../context.js";
import { Refusal } from "../refusal.js";
import type { CommandIo } from "./tracks.js";

const OWNER_ONLY = "run `klyro identity` yourself, in a terminal on Klyro's machine; a Klyro session or a script never does";

/**
 * `klyro identity …`: the owner's way into passkey sign-in (SPEC "Identity").
 * Only the owner, typing in a terminal outside every Klyro session, makes a
 * code or resets sign-in. Nothing accepts a code until sign-in lands (#209).
 */
export function registerIdentityCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const ownerOnly = () => {
    // An empty value counts as set: a session never unsets its way past this.
    if (deps.env.KLYRO_ROLE !== undefined || deps.env.KLYRO_SESSION !== undefined) throw new Refusal(OWNER_ONLY);
    if (!(deps.isTerminal ?? (() => process.stdin.isTTY === true && process.stdout.isTTY === true))()) throw new Refusal(OWNER_ONLY);
  };
  const printCode = async () => {
    const { code } = await identityCodes(deps).issue();
    const { port } = (await loadConfig(deps.paths.configFile)).config.inbox;
    print(`Code: ${code}`);
    print(`It works once, within 10 minutes, at http://localhost:${port}/now; a new code replaces it.`);
    print("Nothing accepts it yet: passkey sign-in arrives with klyro-sh/klyro#209.");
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
    .description("Forget every sign-in device and session, then print a new code; passkeys stay as they are")
    .action(async () => {
      ownerOnly();
      await identityStore(deps).reset();
      print("Forgot every sign-in device and session.");
      await printCode();
    });
}
