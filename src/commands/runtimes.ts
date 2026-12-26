import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import type { ContextDeps } from "../context.js";
import { ensurePrivateDir } from "../fsutil.js";
import { refuseUnlessOwnerTypes, RUNTIME_SIGN_IN_OWNER_ONLY } from "../owner-only.js";
import { signInPlan } from "../runtimes/sign-in.js";
import { runtimeStatuses, type StatusDeps, statusLine } from "../runtimes/status.js";
import { safeText, shellQuote } from "../text.js";
import type { CommandIo } from "./tracks.js";

export interface RuntimeIo extends CommandIo {
  /** Runs a program attached to this terminal, without a shell, with `env` added, and resolves with its exit code. */
  readonly interactive: (argv: readonly string[], env?: Readonly<Record<string, string>>) => Promise<number>;
}

/** `klyro runtime …`: every configured AI runtime's status, and the owner's way to sign one in (SPEC "AI runtime", Probe). */
export function registerRuntimeCommands(program: Command, deps: ContextDeps, io: RuntimeIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  /** Read when the check starts, so what a sign-in changed is kept with the time after it. */
  const statusDeps = (): StatusDeps => ({
    paths: deps.paths,
    run: deps.run,
    now: (deps.clock ?? systemClock).now(),
    ...(deps.localFetch !== undefined ? { localFetch: deps.localFetch } : {}),
  });

  const group = program.command("runtime").description("The configured AI runtimes: their status and their sign-ins");

  group
    .command("list")
    .description("Print each configured AI runtime: whether its program is found, its version, its sign-in and whether Klyro can use it")
    .option("--check", "ask every program again, not an answer kept for up to 10 minutes")
    .action(async (options: { check?: boolean }) => {
      const { config } = await loadConfig(deps.paths.configFile);
      for (const row of await runtimeStatuses(statusDeps(), config, { force: options.check === true })) print(statusLine(row));
    });

  group
    .command("sign-in <id>")
    .description("Sign in to one AI runtime on this terminal, with the runtime's own sign-in; only you can")
    .option("--sessions", "sign in Klyro's own sessions on it, where they have a sign-in of their own")
    .action(async (id: string, options: { sessions?: boolean }) => {
      refuseUnlessOwnerTypes(deps, RUNTIME_SIGN_IN_OWNER_ONLY);
      const { config } = await loadConfig(deps.paths.configFile);
      const which = options.sessions === true ? "sessions" : "own";
      const plan = await signInPlan(deps, config, id, which);
      const argv = [plan.program, ...plan.args];
      print(plan.sentence);
      print(`Running: ${safeText([...Object.entries(plan.env).map(([name, value]) => `${name}=${shellQuote(value)}`), ...argv.map(shellQuote)].join(" "))}`);
      if (plan.folder !== null) await ensurePrivateDir(plan.folder);
      const code = await io.interactive(argv, plan.env);
      const [row] = await runtimeStatuses(statusDeps(), config, { force: true, ids: [id] });
      if (row === undefined) throw new Error(`runtime ${id} has no status`);
      const signedIn = (which === "sessions" ? row.sessions?.signIn : row.signIn) === "yes";
      if (code !== 0 || !signedIn) {
        print(`The sign-in program ended with code ${code}${signedIn ? "; a sign-in is there" : ", and Klyro finds no sign-in"}.`);
        io.fail();
      }
      print(statusLine(row));
    });
}
