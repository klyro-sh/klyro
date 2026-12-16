import { registerLinear } from "./linear.js";
import { linearTracker } from "../tracker/registry.js";
import { isLinear, linearRef } from "../linear/refs.js";
import { readFile, realpath } from "node:fs/promises";
import { sep } from "node:path";
import type { Command } from "commander";
import { createTrackService, settingsService, trackRegistry, type ContextDeps } from "../context.js";
import { whyNotStartable } from "../tickets/model.js";
import { formatTicketRef, parseTicketRef, sameTicket } from "../refs.js";
import { refsAsJson } from "../github/ref-json.js";
import { fromTicketRef, parseRepo } from "../tickets/ref.js";
import { STATUSES } from "../tickets/status.js";
import { marksFor } from "../tracker/marks.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { loadConfig } from "../config.js";
import { safeText } from "../text.js";
import { formatSwitches, formatTrack } from "../tracks/format.js";

export interface CommandIo {
  readonly out: (text: string) => void;
  /** Marks the run as failed without stopping it. */
  readonly fail: () => void;
}

/**
 * The body file's real path, when it lies in the folder the command runs in,
 * where the triage writes it. This keeps a mistyped path from posting some
 * other file; it is no boundary, since the caller picks the folder and a
 * session could post the same file with `gh issue create`.
 */
async function bodyFileHere(file: string, cwd: string): Promise<string> {
  const path = await realpath(file).catch(() => {
    throw new InvalidRequest(`--body-file ${file} does not exist`);
  });
  const root = await realpath(cwd).catch(() => cwd);
  if (!path.startsWith(`${root}${sep}`)) throw new InvalidRequest(`--body-file must be in this folder, not ${file}`);
  return path;
}

/** `klyro track …` and `klyro ticket …`. */
export function registerTrackCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  registerLinear(program, deps, print);
  const service = () => createTrackService(deps);

  const track = program.command("track").description("Run parent issues as tracks; their sub-issues are the tickets");

  track
    .command("add <issue>")
    .description(`Run a parent issue as a track here: labels it ${marksFor("github").track} and registers it`)
    .action(async (issue: string) => {
      const ref = parseTicketRef(issue);
      const { view, added } = await (await service()).add(ref);
      print(added ? `Added ${formatTicketRef(ref)} as a track.` : `${formatTicketRef(ref)} was already a track.`);
      print(formatTrack(view));
    });

  track
    .command("remove <issue>")
    .description(`Stop running a track here and remove its ${marksFor("github").track} label; tickets keep their labels`)
    .action(async (issue: string) => {
      const ref = parseTicketRef(issue);
      const removed = await (await service()).remove(ref);
      print(removed ? `Removed ${formatTicketRef(ref)}.` : `${formatTicketRef(ref)} is not a track here.`);
    });

  track
    .command("list")
    .description("List the tracks on this machine and their switches, without calling GitHub")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const entries = await trackRegistry(deps.paths).list();
      if (options.json) return print(JSON.stringify(entries.map((e) => ({ ...e, ref: formatTicketRef(e.ref) })), null, 2));
      if (entries.length === 0) return print("No tracks yet. `klyro track add owner/repo#123` adds one.");
      for (const entry of entries) print(`${formatTicketRef(entry.ref)}  ${formatSwitches(entry.switches)}`);
    });

  track
    .command("show [issue]")
    .description("Show a GitHub or Linear parent. Without an issue, list local tracks")
    .option("--json", "print as JSON")
    .action(async (issue: string | undefined, options: { json?: boolean }) => {
      if (issue && isLinear(issue) && !linearTracker(deps).live) {
        const tracker = linearTracker(deps);
        const track = await tracker.readTrack(linearRef(issue), Date.now);
        if (options.json) return print(JSON.stringify({ fresh: tracker.live, track }, null, 2));
        print((tracker.live ? "Live " : "Cached ") + track.fetchedAt + " · Linear summaries");
        print(track.ref.key + "  " + safeText(track.title));
        for (const t of track.tickets) print("  " + t.ref.key + "  " + t.status + "  " + safeText(t.title));
        return;
      }
      const svc = await service();
      if (issue !== undefined) {
        const view = await svc.read(parseTicketRef(issue));
        return print(options.json ? JSON.stringify(view, refsAsJson, 2) : formatTrack(view));
      }
      const all = await svc.readAll();
      if (options.json) {
        return print(JSON.stringify(all.map((r) => ({ ...r, error: r.error?.message })), refsAsJson, 2));
      }
      if (all.length === 0) return print("No tracks yet. `klyro track add owner/repo#123` adds one.");
      const blocks = all.map((r) =>
        r.view ? formatTrack(r.view) : `${formatTicketRef(r.entry.ref)}  could not be read: ${safeText(r.error?.message ?? "")}`,
      );
      print(blocks.join("\n\n"));
      if (all.some((r) => r.error)) io.fail();
    });

  track
    .command("set <issue> <switch> <value>")
    .description("Set a track switch: autoMerge, requireSignature, scenarioBeforeMerge, requireBriefReview, paused, readyFloor, qualityGate, holdNewDependencies")
    .action(async (issue: string, name: string, value: string) => {
      const ref = parseTicketRef(issue);
      const { switches } = await settingsService(deps).setSwitch(formatTicketRef(ref), name, value, "cli");
      print(`${formatTicketRef(ref)}  ${formatSwitches(switches)}`);
    });

  const ticket = program.command("ticket").description("Read and move tickets");

  ticket
    .command("show <issue>")
    .description("Show one ticket: status, blockers and its track")
    .option("--json", "print as JSON")
    .action(async (issue: string, options: { json?: boolean }) => {
      const tracker = isLinear(issue) ? linearTracker(deps) : undefined;
      const result = tracker
        ? { ...await tracker.readTicket(linearRef(issue)), live: tracker.live }
        : await (await service()).readTicket(parseTicketRef(issue));
      if (options.json) return print(JSON.stringify(result, refsAsJson, 2));
      if ("linearStatus" in result) print((tracker?.live ? "Live" : "Cached summary, blockers unavailable") + " · " + safeText(result.linearStatus) + " · updated " + safeText(result.updatedAt));
      const t = result.ticket;
      print(`${formatTicketRef(t.ref)}  ${safeText(t.title)}`);
      print(`  ${safeText(t.url)}`);
      print(`  status: ${t.status}${t.statusProblem ? ` (! ${safeText(t.statusProblem)})` : ""}`);
      print(`  track: ${result.parent ? formatTicketRef(result.parent) : "none (not a sub-issue)"}`);
      if (t.blockedBy.length > 0) {
        print(`  blocked by: ${t.blockedBy.map((b) => `${formatTicketRef(b.ref)}${b.closed ? " (closed)" : ""}`).join(", ")}`);
      }
      if (tracker && !tracker.live) return print("  offline snapshot");
      print(`  startable: ${whyNotStartable(t) ?? "yes"}`);
    });

  ticket
    .command("add <track>")
    .description("Open a new ticket on a track, as a sub-issue labelled new; its manager briefs it")
    .requiredOption("--title <title>", "the issue title")
    .requiredOption("--body-file <file>", "a file with the issue body: what is wrong, the evidence, and the fix")
    .option("--repo <owner/repo>", "the repo to open it in; the track's own by default")
    .action(async (track: string, options: { title: string; bodyFile: string; repo?: string }) => {
      const parent = parseTicketRef(track);
      const home = fromTicketRef(parent);
      const repo = options.repo === undefined ? home : parseRepo(options.repo);
      // Only where a fix belongs: the track's own repo, and on the triage's track (selfImprovement.track) also the
      // repo Klyro's fixes go to. Checked before GitHub is called.
      const { selfImprovement } = (await loadConfig(deps.paths.configFile)).config;
      const triageTrack = selfImprovement.track !== null && sameTicket(parseTicketRef(selfImprovement.track), parent);
      const allowed = [`${home.owner}/${home.repo}`, ...(triageTrack ? [selfImprovement.repo] : [])];
      if (!allowed.some((r) => r.toLowerCase() === `${repo.owner}/${repo.repo}`.toLowerCase())) {
        const also = triageTrack ? ` or ${selfImprovement.repo} (selfImprovement.repo)` : "";
        throw new Refusal(`a ticket on ${formatTicketRef(parent)} goes in ${home.owner}/${home.repo}${also}, not ${repo.owner}/${repo.repo}`);
      }
      const body = await readFile(await bodyFileHere(options.bodyFile, deps.cwd ?? process.cwd()), "utf8");
      const ref = await (await service()).addTicket(parent, options.title, body, repo);
      print(`${formatTicketRef(ref)} is a new ticket on ${formatTicketRef(parent)}.`);
    });

  ticket
    .command("status <issue> <status>")
    .description(`Set a ticket's status label: ${STATUSES.join(", ")}`)
    .action(async (issue: string, status: string) => {
      const ref = parseTicketRef(issue);
      await (await service()).setStatusChecked(ref, status);
      print(`${formatTicketRef(ref)} is now ${status}.`);
    });
}
