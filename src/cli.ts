import { writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import { getConfigValue, loadConfig, parseConfig, readUpdateChannel, saveConfig, setConfigValue } from "./config.js";
import { formatReport, runDoctor } from "./doctor.js";
import { registerBriefCommands } from "./commands/briefs.js";
import { registerChangeCommands } from "./commands/changes.js";
import { registerCheckCommands } from "./commands/checks.js";
import { registerDecisionCommands } from "./commands/decisions.js";
import { registerRepoTrustCommands } from "./commands/repo-trust.js";
import { registerPipelineCommands } from "./commands/pipeline.js";
import { CHECKED_COMMANDS, checkSessionText, typedTexts } from "./commands/session-texts.js";
import { registerSessionCommands, registerWorkerCommands } from "./commands/sessions.js";
import { registerTrackCommands } from "./commands/tracks.js";
import type { Interactive } from "./commands/io.js";
import { type ContextDeps, settingsService } from "./context.js";
import { registerExtraCommands } from "./commands/extras.js";
import { registerFindingCommands } from "./commands/findings.js";
import { registerMemoryCommands } from "./commands/memory.js";
import { registerNowCommand } from "./commands/now.js";
import { registerOverlapCommands } from "./commands/overlaps.js";
import { registerJanitorCommands } from "./commands/janitor.js";
import { registerRoleCommands } from "./commands/roles.js";
import { registerRuntimeCommands } from "./commands/runtimes.js";
import { helperCommandDeps, registerHelperCommand } from "./commands/helper.js";
import { outsideCommandDeps, registerOutsideCommands } from "./commands/outside-commands.js";
import { egressCommandDeps, registerEgressCommands } from "./commands/egress.js";
import { registerLinearCommands } from "./commands/linear.js";
import { registerLocalAskCommand } from "./commands/local-ask.js";
import { registerPushCommands } from "./commands/push.js";
import { registerRemoteCommands } from "./commands/remote.js";
import { registerVerifyCommands } from "./commands/verify.js";
import { registerIdentityCommands } from "./commands/identity.js";
import { registerDraftCommands } from "./commands/drafts.js";
import { registerEnvCommands } from "./commands/env.js";
import { registerSecretCommands, type SecretMachine } from "./commands/secret.js";
import { type McpStdio, registerMcpCommands } from "./commands/mcp.js";
import { openApiText } from "./web/api.js";
import { runProcess } from "./exec.js";
import { JobRun } from "./job-failures.js";
import { type Env, resolvePaths } from "./paths.js";
import { Refusal } from "./refusal.js";
import { AUTHOR_COMMAND_REASON, AUTHOR_COMMANDS } from "./sessions/author-commands.js";
import { detectPlatform } from "./platform/index.js";
import { type InstallDeps, JOBS } from "./install.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { type Clock, systemClock } from "./clock.js";
import { recordFetch } from "./update-survey.js";
import { KeysNotTrusted, runUpdate, short, updatedLine, UpdateError, type UpdateResult } from "./update.js";
import { DeferredRecorder, QUIET_GIT_ENV, updateDir } from "./updates.js";
import { autoUpdateTick, recordRun, type RunRecord, runRecordFor } from "./autoupdate.js";
import { CLONE_ROOT } from "./root.js";
import { setBudgetCommand } from "./github/budget.js";
import { explainSetting } from "./settings-explain.js";
import { GATE_OWNER_ONLY, MERGE_RULE_OWNER_ONLY, ownerTypes, PREVIEW_RUNTIME_KEYS, PREVIEW_RUNTIME_OWNER_ONLY, refuseInSession, setsMergeRule } from "./owner-only.js";
import type { TerminalInput } from "./no-echo.js";
import { confirm } from "./confirm.js";
import { readUpTo } from "./stdin.js";
import { atTerminal, TerminalActivity } from "./terminal-activity.js";
import { KLYRO_VERSION } from "./version.js";

const SIGN_IN_OWNER_ONLY = "Only the owner changes sign-in to Klyro's web app, in a terminal or on the Settings page; a Klyro session never does.";
const OPEN_STREAMS_END = "Streams and terminals already open without a sign-in end within seconds.";

export interface ProgramDeps extends ContextDeps {
  readonly out: (text: string) => void;
  /** Writes to standard error; defaults to the process's. */
  readonly err?: (text: string) => void;
  /** Marks the run as failed (exit code 1) without stopping it. */
  readonly fail: () => void;
  readonly interactive: Interactive;
  /** What `klyro install` schedules with; tests pass a fake scheduler. */
  readonly install?: InstallDeps;
  /** Reads standard input, to its end or at most `maxBytes` of it; tests pass the text. */
  readonly stdin?: (maxBytes?: number) => Promise<string>;
  /** Standard input while it is a terminal, to ask the owner on; tests pass a fake one. Defaults to the process's. */
  readonly terminalInput?: () => TerminalInput | undefined;
  /** Where `klyro mcp` serves and how it exits; tests pass streams and a fake exit. Defaults to the process's. */
  readonly mcpStdio?: McpStdio;
  /** The terminal, platform and home folder of `klyro secret` and `klyro env`; tests pass their own. Defaults to the process's. */
  readonly secretMachine?: SecretMachine;
  /** Whether standard error is a terminal, for the count of `klyro secret search`. Absent, it is none. */
  readonly errIsTerminal?: () => boolean;
  /** Keeps `klyro inbox serve` running; tests resolve it at once. */
  readonly untilStopped?: () => Promise<void>;
  /** Whether the command runs at a terminal, so that the owner's changes leave a line in the activity log. Absent, none does. */
  readonly atTerminal?: () => boolean;
}

export function defaultDeps(): ProgramDeps {
  return {
    env: process.env,
    paths: resolvePaths(),
    run: runProcess,
    out: (text) => process.stdout.write(text),
    fail: () => {
      process.exitCode = 1;
    },
    interactive: ([program = "", ...args], extra = {}) =>
      new Promise((resolve) => {
        // Without TMUX, attaching from inside the owner's own tmux is not refused as nesting.
        const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
        delete env.TMUX;
        const child = spawn(program, args, { stdio: "inherit", env });
        child.on("error", () => resolve(127));
        child.on("exit", (code) => resolve(code ?? 1));
      }),
    atTerminal: () => atTerminal(process.stdin, process.stdout),
    errIsTerminal: () => process.stderr.isTTY === true,
  };
}


/** A command's names from the top, joined by spaces, such as `worker wait-review`. */
function commandPath(command: Command): string {
  const names: string[] = [];
  for (let c: Command | null = command; c !== null && c.parent !== null; c = c.parent) names.unshift(c.name());
  return names.join(" ");
}

/**
 * Refuses a `track-author` session every command but those in AUTHOR_COMMANDS.
 * `klyro hook` passes: the runtime runs Klyro's hooks with the session's variables.
 */
function refuseAuthor(env: Env, command: Command): void {
  if (env.KLYRO_ROLE !== "track-author") return;
  const [name = ""] = commandPath(command).split(" ");
  if (name !== "hook" && !AUTHOR_COMMANDS.includes(name)) throw new Refusal(AUTHOR_COMMAND_REASON);
}

export function buildProgram(given: ProgramDeps = defaultDeps()): Command {
  const { paths } = given;
  const terminalInput = given.terminalInput ?? (() => (process.stdin.isTTY ? process.stdin : undefined));
  const err = given.err ?? ((text: string) => process.stderr.write(text));
  const activity = new TerminalActivity({ ...given, err });
  const deps: ProgramDeps = {
    ...given,
    fail: () => {
      activity.noteFailure();
      given.fail();
    },
  };
  const root = deps.root ?? CLONE_ROOT;
  const program = new Command()
    .name("klyro")
    .description("The autonomous engineering orchestration layer. Klyro coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change.")
    .version(KLYRO_VERSION)
    // --version counts only before the command: a passkey id after it may start with -V.
    .enablePositionalOptions()
    // The GitHub budget record names the command that spent each call (src/github/budget.ts).
    .hook("preAction", async (_program, action) => {
      refuseAuthor(deps.env, action);
      const path = commandPath(action);
      setBudgetCommand(path);
      activity.note(path, action);
      if (CHECKED_COMMANDS.includes(path)) await checkSessionText(deps, err, typedTexts(action));
    });
  // Not a postAction hook: commander runs none after an action that threw.
  const parse = program.parseAsync.bind(program);
  program.parseAsync = (argv, options) => activity.run(() => parse(argv, options));
  // It would neither wait for a command nor write its line.
  program.parse = () => {
    throw new Error("run Klyro's program with parseAsync, not parse");
  };

  program
    .command("doctor")
    .description("Check that Klyro's tools, config, state and GitHub access are in place")
    .option("--json", "print the results as JSON")
    .action(async (options: { json?: boolean }) => {
      const results = await runDoctor({
        env: deps.env,
        paths,
        run: deps.run,
        platform: process.platform,
        nodeVersion: process.version,
        root,
        ...(deps.secretStore !== undefined ? { secretStore: deps.secretStore } : {}),
        ...(deps.localFetch !== undefined ? { localFetch: deps.localFetch } : {}),
        ...(deps.linearFetch !== undefined ? { linearFetch: deps.linearFetch } : {}),
      });
      deps.out(`${options.json ? JSON.stringify(results, null, 2) : formatReport(results)}\n`);
      if (results.some((r) => r.status === "fail")) deps.fail();
    });

  registerNowCommand(program, deps, { out: deps.out, fail: deps.fail });

  const config = program.command("config").description("Read and change Klyro's settings");

  config
    .command("path")
    .description("Print where the config file and state live")
    .action(() => {
      deps.out(`config  ${paths.configFile}\nstate   ${paths.stateDir}\n`);
    });

  config
    .command("show")
    .description("Print the settings in use, defaults included")
    .action(async () => {
      const { config: current } = await loadConfig(paths.configFile);
      deps.out(`${JSON.stringify(current, null, 2)}\n`);
    });

  config
    .command("get <key>")
    .description("Print one setting, such as maxWorkingSessions or github.searchSpacingMs")
    .action(async (key: string) => {
      const { config: current } = await loadConfig(paths.configFile);
      deps.out(`${JSON.stringify(getConfigValue(current, key))}\n`);
    });

  config
    .command("explain <key>")
    .description("Explain one setting or track switch (track.<name>): what it does, its default, range, risk and when it takes effect")
    .action((key: string) => {
      const { found, text } = explainSetting(key);
      deps.out(text);
      if (!found) deps.fail();
    });

  config
    .command("set <key> <value>")
    .description("Change one setting; the value is read as JSON when it parses, else as text")
    .action(async (key: string, value: string) => {
      if (key === "gates" || key.startsWith("gates.")) refuseInSession(deps.env, GATE_OWNER_ONLY);
      if (setsMergeRule(key)) refuseInSession(deps.env, MERGE_RULE_OWNER_ONLY);
      if (key === "identity" || key.startsWith("identity.")) refuseInSession(deps.env, SIGN_IN_OWNER_ONLY);
      if (PREVIEW_RUNTIME_KEYS.includes(key)) refuseInSession(deps.env, PREVIEW_RUNTIME_OWNER_ONLY);
      const result = await settingsService(deps).setConfig(key, value, "cli");
      deps.out(result.removed ? `${key} is removed\n` : `${key} = ${JSON.stringify(result.value)}\n`);
      if (key !== "identity.signIn") return;
      deps.out("Takes effect within 5 seconds.\n");
      if (result.value !== true) return;
      deps.out("Sign-in is now turned on. Check that the registered passkey is yours: klyro passkey status says since when one is registered.\n");
      deps.out("If none is registered, register the first one on the page with a code from klyro identity code.\n");
      deps.out("Only if the registered one is not yours, turn sign-in off again: klyro config set identity.signIn false. Then remove that passkey: klyro passkey remove.\n");
      deps.out(`${OPEN_STREAMS_END}\n`);
    });

  registerTrackCommands(program, deps, { out: deps.out, err, fail: deps.fail });
  registerSessionCommands(program, deps, { out: deps.out, err, fail: deps.fail, interactive: deps.interactive });
  registerWorkerCommands(program, deps, {
    out: deps.out,
    err,
    fail: deps.fail,
    exit: (code) => {
      process.exitCode = code;
    },
    endSoon: () => void setTimeout(() => process.exit(), 2_000).unref(),
  });
  registerChangeCommands(program, deps, { out: deps.out, fail: deps.fail });
  const install: InstallDeps = deps.install ?? {
    scheduler: () => detectPlatform({ platform: process.platform, run: deps.run, paths, env: deps.env }).scheduler,
    env: deps.env,
    paths,
    node: process.execPath,
    bin: fileURLToPath(new URL("./bin.js", import.meta.url)),
  };
  registerPipelineCommands(program, deps, { out: deps.out, err, fail: deps.fail, install });
  registerJanitorCommands(program, deps, { out: deps.out, fail: deps.fail });

  program
    .command("update")
    .description("Pull what updates.channel follows (the tracked branch, or the newest signed release), build it, swap it in and re-install the jobs")
    .option("--force", "rebuild even when the clone and its build are current")
    .addOption(new Option("--from-page", "started by the web page's Update button").hideHelp())
    .addOption(new Option("--scheduled", "the auto update job's tick: check for an update when due").hideHelp())
    .addOption(new Option("--auto <sha>", "started by auto update, to update to this commit").hideHelp())
    .action(async (options: { force?: boolean; fromPage?: boolean; scheduled?: boolean; auto?: string }) => {
      const clock = deps.clock ?? systemClock;
      const scheduled = options.scheduled === true;
      const autoSha = options.auto;
      const auto = autoSha !== undefined;
      const others = [options.force === true, options.fromPage === true, scheduled, auto].filter(Boolean).length;
      if ((scheduled || auto) && others > 1) {
        deps.out("klyro update: pick one of --scheduled, --auto, --from-page, and use --force without --scheduled or --auto\n");
        return deps.fail();
      }
      // A full commit id: SHA-1 (40) or SHA-256 (64) hex, as `git rev-parse` prints it.
      if (auto && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.auto ?? "")) {
        deps.out("klyro update: --auto needs a commit sha\n");
        return deps.fail();
      }
      if (scheduled) {
        await runScheduledTick(deps, root, clock, install.node);
        return;
      }
      const by = auto ? "auto" : options.fromPage === true ? "page" : "cli";
      // What this run leaves in auto.json; a state file that cannot be written never changes the run's own result.
      const recordAuto = async (record: RunRecord) => {
        try {
          await recordRun(paths.stateDir, clock, record);
        } catch {
          deps.out("warning: could not record auto update state\n");
        }
      };
      const klyro = (args: readonly string[]) => deps.run(install.node, [join(root, "dist", "bin.js"), ...args], { timeoutMs: 120_000 });
      let held = false;
      try {
        const result = await withLock(join(paths.stateDir, "update.lock"), { clock: systemClock, waitMs: 0 }, async () => {
          held = true;
          // Recorded only once the lock is held, so a refused second run never overwrites the running one's status.
          // At a terminal it waits until the commit is settled: a first trust the owner refuses leaves the last run's record.
          const mayAsk = by === "cli" && ownerTypes(deps);
          const record = new DeferredRecorder(paths.stateDir, by, clock);
          if (!mayAsk) await record.start();
          const out = (line: string) => {
            deps.out(`${line}\n`);
            record.line(line);
          };
          const { channel, problem } = await readUpdateChannel(paths.configFile);
          if (problem !== undefined) out(`the config cannot be read, so this update follows signed releases (updates.channel release); repair ${paths.configFile}: ${problem}`);
          const updated = await runUpdate({
            root,
            run: deps.run,
            stateDir: paths.stateDir,
            channel,
            // Only the owner at a terminal can compare the fingerprints it prints.
            ...(mayAsk
              ? {
                  askTrust: async (question: string) => {
                    const terminal = terminalInput();
                    return terminal !== undefined && (await confirm(terminal, deps.out, question)) === true;
                  },
                }
              : {}),
            settled: () => record.start(),
            noteFetch: (result) => recordFetch({ root, run: deps.run, stateDir: paths.stateDir, env: QUIET_GIT_ENV, timeoutMs: 30_000 }, updateDir(paths.stateDir), result),
            out,
            build: (dir) => deps.run(join(dir, "zuke"), ["smoke"], { cwd: dir, timeoutMs: 30 * 60_000 }),
            klyro,
            // The runner and clerk skip a run while these are held, and an update waits for a run in progress.
            quiet: (fn) =>
              withLock(join(paths.stateDir, "runner.lock"), { clock: systemClock }, () =>
                withLock(join(paths.stateDir, "clerk.lock"), { clock: systemClock }, fn),
              ),
            jobsInstalled: async () => {
              const scheduler = install.scheduler();
              const statuses = await Promise.all(JOBS.map((job) => scheduler.status(job.name)));
              return statuses.some((status) => status.installed);
            },
            ...(options.force === true ? { force: true } : {}),
            // Unattended: never wait on a password, passphrase or host-key prompt.
            ...(autoSha !== undefined ? { env: QUIET_GIT_ENV, expect: autoSha } : {}),
          }).catch(async (error: unknown) => {
            // Recorded while the lock is held, so a run that starts next never has its status overwritten.
            if (!(error instanceof KeysNotTrusted)) await record.finish("failed", { message: (error as Error).message });
            throw error;
          });
          await record.finish("succeeded", { ...pick(updated), message: describeUpdate(updated) });
          return updated;
        });
        await recordAuto({ kind: "succeeded" });
        if (result.doctorFailed) deps.fail();
      } catch (error) {
        if (autoSha !== undefined) await recordAuto(runRecordFor(error, autoSha, held));
        if (!(error instanceof UpdateError) && !(error instanceof LockTimeoutError)) throw error;
        deps.out(`klyro update: ${error.message}\n`);
        deps.fail();
      }
    });
  registerBriefCommands(program, deps, { out: deps.out, fail: deps.fail, stdin: deps.stdin ?? readStdin });
  registerExtraCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerFindingCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerMemoryCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerOverlapCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerRemoteCommands(program, deps, { out: deps.out, err, fail: deps.fail });
  registerIdentityCommands(program, deps, { out: deps.out, err, fail: deps.fail });
  registerMcpCommands(program, deps, { out: deps.out, fail: deps.fail, ...(deps.mcpStdio !== undefined ? { stdio: deps.mcpStdio } : {}) });
  program
    .command("api")
    .description("Klyro's HTTP API")
    .command("openapi")
    .description("Print the API's OpenAPI 3.1 document (also served at /api/v1/openapi.json), or write it to a file")
    .option("--out <file>", "write it here instead")
    .action(async (options: { out?: string }) => {
      if (options.out === undefined) return deps.out(openApiText());
      await writeFile(options.out, openApiText());
    });
  registerCheckCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerRoleCommands(program, deps, { out: deps.out, fail: deps.fail });
  registerRuntimeCommands(program, deps, { out: deps.out, fail: deps.fail, interactive: deps.interactive });
  registerHelperCommand(program, helperCommandDeps(deps, install));
  registerOutsideCommands(program, outsideCommandDeps(deps, install));
  registerEgressCommands(program, egressCommandDeps(deps));
  registerLocalAskCommand(program, deps, { out: deps.out, stdin: deps.stdin ?? readStdin });
  registerLinearCommands(program, deps, {
    out: deps.out,
    err,
    fail: deps.fail,
    stdin: deps.stdin ?? readStdin,
    terminal: terminalInput,
  });
  registerPushCommands(program, deps, { out: deps.out, err, fail: deps.fail });
  registerDecisionCommands(program, deps, {
    out: deps.out,
    err,
    fail: deps.fail,
    stdin: deps.stdin ?? readStdin,
    ...(deps.untilStopped !== undefined ? { untilStopped: deps.untilStopped } : {}),
  });
  registerRepoTrustCommands(program, deps, { out: deps.out });
  registerSecretCommands(program, deps, { out: deps.out, err, fail: deps.fail, errIsTerminal: deps.errIsTerminal ?? (() => false), ...(deps.secretMachine !== undefined ? { machine: deps.secretMachine } : {}) });
  registerDraftCommands(program, deps, { out: deps.out, err, fail: deps.fail, terminal: terminalInput, nothingDone: () => activity.noteNothingDone() });
  registerEnvCommands(program, deps, { out: deps.out, ...(deps.secretMachine !== undefined ? { machine: deps.secretMachine } : {}) });
  registerVerifyCommands(program, deps, { out: deps.out, fail: deps.fail });

  return program;
}

/** `klyro update --scheduled`: one auto update tick, printed as one line. */
async function runScheduledTick(deps: ProgramDeps, root: string, clock: Clock, node: string): Promise<void> {
  const { paths } = deps;
  const counted = new JobRun({ stateDir: paths.stateDir, clock });
  try {
    const { config: current } = await loadConfig(paths.configFile);
    const tick = await autoUpdateTick({
      config: current,
      stateDir: paths.stateDir,
      root,
      run: deps.run,
      clock,
      node,
      launch: (argv, launchOptions) =>
        (deps.detach ?? detectPlatform({ platform: process.platform, run: deps.run, paths, env: deps.env }).detach)(argv, launchOptions),
    });
    deps.out(`${tick.line}\n`);
    // Without an outcome auto update is off or the check was not due.
    if (tick.outcome !== undefined) await counted.succeeded("autoupdate/tick");
  } catch (error) {
    deps.out(`klyro update: ${(error as Error).message}\n`);
    deps.fail();
    await counted.failed("autoupdate/tick", error);
  }
  if (counted.problem !== undefined) deps.out(`${counted.problem}\n`);
}

function pick(result: UpdateResult): { from?: string; to?: string; tag?: string } {
  return { ...(result.from !== undefined ? { from: result.from } : {}), ...(result.to !== undefined ? { to: result.to } : {}), ...(result.tag !== undefined ? { tag: result.tag } : {}) };
}

function describeUpdate(result: UpdateResult): string {
  if (result.doctorFailed) return "done, but `klyro doctor` found a failure afterwards; see the output";
  if (!result.updated) return "already up to date";
  return result.from !== result.to ? updatedLine(result.from ?? "", result.to ?? "", result.tag) : `rebuilt ${short(result.to ?? "")}`;
}

async function readStdin(maxBytes = Infinity): Promise<string> {
  if (process.stdin.isTTY) return "";
  return (await readUpTo(process.stdin, maxBytes)).toString("utf8");
}
