import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { type ContextDeps, eventBus } from "../context.js";
import type { KlyroEvent } from "../events/bus.js";
import { installJobs, uninstallJobs, type InstallDeps } from "../install.js";
import { JobRun } from "../job-failures.js";
import { formatTicketRef, parseTicketRef } from "../refs.js";
import { approveMerge, claimTicket, clerkLines, clerkOnce, runnerOnce } from "../pipeline/actions.js";
import { safeText } from "../text.js";
import { APPROVE_MERGE_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { takeRunnerTick } from "../pipeline/runner-tick.js";
import type { CommandIo } from "./tracks.js";

export interface PipelineIo extends CommandIo {
  readonly install: InstallDeps;
  readonly err: (text: string) => void;
}

/** `klyro runner`, `klyro clerk`, `klyro events …`, `klyro ticket approve-merge`, `klyro install`. */
export function registerPipelineCommands(program: Command, deps: ContextDeps, io: PipelineIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const jobRun = () => new JobRun({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock });
  /** Says that a count could not be written; on stderr with --json, so that stdout stays valid JSON. */
  const printProblem = (run: JobRun, json: boolean | undefined) => {
    if (run.problem !== undefined) (json === true ? io.err : io.out)(`${run.problem}\n`);
  };

  /** The runner job's own run, counted in job-failures.json. Not due, it prints nothing, so the job's log holds only runs. */
  const scheduledRun = async (json: boolean | undefined) => {
    const counted = jobRun();
    try {
      if (!(await takeRunnerTick(deps))) return;
      const outcome = await runAndPrint(json, false);
      if (outcome !== "busy" && outcome !== "budget") await counted.succeeded("runner/run");
    } catch (error) {
      await counted.failed("runner/run", error);
      throw error;
    } finally {
      printProblem(counted, json);
    }
  };

  const runAndPrint = async (json: boolean | undefined, peek: boolean) => {
    const result = await runnerOnce(deps, { peek });
    if (json) print(JSON.stringify(result.json, null, 2));
    else for (const line of result.lines) print(line);
    if (result.failed) io.fail();
    return result.outcome;
  };

  program
    .command("runner")
    .description("Claim the top startable ticket of each active track and start its worker")
    .option("--peek", "only show what would be claimed; change nothing")
    .option("--ticket <issue>", "claim this one ready ticket now and start its worker, with the checks a run makes")
    .option("--scheduled", "run only when runner.intervalMinutes has passed since the last scheduled run; the runner job uses this")
    .option("--json", "print as JSON")
    .action(async (options: { peek?: boolean; json?: boolean; ticket?: string; scheduled?: boolean }) => {
      if (options.scheduled) {
        if (options.peek || options.ticket !== undefined) throw new Error("--scheduled is the runner job's own run; it cannot be combined with --peek or --ticket");
        return scheduledRun(options.json);
      }
      if (options.ticket !== undefined) {
        if (options.peek) throw new Error("--ticket claims a ticket; it cannot be combined with --peek");
        const ref = parseTicketRef(options.ticket);
        const claimed = await claimTicket(deps, ref);
        if (options.json) return print(JSON.stringify({ claimed: formatTicketRef(ref), track: claimed.track, session: claimed.session, notes: claimed.notes }, null, 2));
        print(claimed.text);
        for (const note of claimed.notes) print(`  ${safeText(note)}`);
        return;
      }
      await runAndPrint(options.json, options.peek === true);
    });

  program
    .command("clerk")
    .description("Follow each ticket's PR, merge what is green, approved and settled, and write events")
    .option("--dry-run", "show what it would do; change nothing")
    .option("--json", "print as JSON")
    .action(async (options: { dryRun?: boolean; json?: boolean }) => {
      const dryRun = options.dryRun === true;
      const counted = jobRun();
      try {
        const { report, janitor, sweep } = await clerkOnce(deps, { dryRun });
        if (options.json) print(JSON.stringify(janitor !== undefined ? { ...report, janitor } : report, null, 2));
        else for (const line of clerkLines(report, janitor, dryRun)) print(line);
        if (!dryRun && !report.busy) await counted.succeeded("clerk/run");
        if (sweep !== undefined) await (sweep.ok ? counted.succeeded("clerk/janitor") : counted.failed("clerk/janitor", sweep.error));
      } catch (error) {
        if (!dryRun) await counted.failed("clerk/run", error);
        throw error;
      } finally {
        printProblem(counted, options.json);
      }
    });

  const events = program.command("events").description("Read a track's events; managers wait on them");

  events
    .command("show <track>")
    .description("Print a track's events")
    .option("--after <id>", "only events after this id", "0")
    .option("--json", "print as JSON lines")
    .action(async (track: string, options: { after: string; json?: boolean }) => {
      const list = await eventBus(deps).read(parseTicketRef(track), Number(options.after));
      for (const e of list) print(options.json ? JSON.stringify(e) : formatEvent(e));
    });

  events
    .command("wait <track>")
    .description("Wait for events past the acknowledged cursor and print them; exit 1 on timeout")
    .option("--timeout-minutes <n>", "give up after this many minutes", "720")
    .option("--json", "print as JSON lines")
    .action(async (track: string, options: { timeoutMinutes: string; json?: boolean }) => {
      const ref = parseTicketRef(track);
      const bus = eventBus(deps);
      const minutes = Number(options.timeoutMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--timeout-minutes must be a positive number");
      const after = await bus.cursor(ref);
      const list = await bus.wait(ref, after, minutes * 60_000);
      if (list.length === 0) {
        print("TIMEOUT no new events");
        return io.fail();
      }
      const first = list[0]?.id ?? after + 1;
      if (first > after + 1) print(`TRIMMED ${first - after - 1} older events were dropped from the log before they were read`);
      for (const e of list) print(options.json ? JSON.stringify(e) : formatEvent(e));
      const last = list.at(-1)?.id ?? 0;
      print(`ACK with: klyro events ack ${formatTicketRef(ref)} ${last}`);
    });

  events
    .command("ack <track> <id>")
    .description("Mark events up to this id as handled, so wait does not print them again")
    .action(async (track: string, id: string) => {
      const value = Number(id);
      if (!Number.isInteger(value) || value < 0) throw new Error(`"${id}" is not an event id`);
      const ref = parseTicketRef(track);
      await eventBus(deps).setCursor(ref, value);
      print(`${formatTicketRef(ref)}: handled up to ${value}.`);
    });

  const ticket = program.commands.find((c) => c.name() === "ticket") ?? program.command("ticket");
  ticket
    .command("approve-merge <issue>")
    .description("Let the clerk merge this ticket's open PR at its current head, on a track that does not require signatures")
    .action(async (issue: string) => {
      refuseInSession(deps.env, APPROVE_MERGE_OWNER_ONLY);
      print(await approveMerge(deps, parseTicketRef(issue)));
    });

  program
    .command("install")
    .description("Schedule the runner (every runner.intervalMinutes) and the clerk (every 10 minutes)")
    .action(async () => {
      for (const line of await installJobs(io.install)) print(line);
    });

  program
    .command("uninstall")
    .description("Remove the runner and clerk schedules; state and sessions are kept")
    .action(async () => {
      for (const line of await uninstallJobs(io.install)) print(line);
    });
}

function formatEvent(e: KlyroEvent): string {
  const subject = [e.ticket, e.pr, e.session].filter((x) => x !== undefined).join(" ");
  return `${e.id} ${e.at} ${e.type.toUpperCase()}${subject ? ` ${subject}` : ""} ${safeText(e.detail)}`;
}
