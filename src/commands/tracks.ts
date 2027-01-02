import { readFile, realpath } from "node:fs/promises";
import { sep } from "node:path";
import type { Command } from "commander";
import { addedTicketSources, closeFixedDeps, createTrackService, settingsService, signInCodeHosts, trackRegistry, type ContextDeps } from "../context.js";
import { safePrinter } from "./comment-lines.js";
import { issueJson, issueLines } from "./issue-text.js";
import type { BranchProtection } from "../codehost/codehost.js";
import { codeHostFor } from "../codehost/registry.js";
import { whyNotStartable } from "../tickets/model.js";
import { formatTicketRef, parseTicketRef, sameTicket, ticketRepo } from "../refs.js";
import { refsAsJson } from "../github/ref-json.js";
import { parseRepo } from "../github/refs.js";
import { systemClock } from "../clock.js";
import { createReadCache } from "../tracker/registry.js";
import { STATUSES } from "../tickets/status.js";
import { isUrgent, marksFor } from "../tracker/marks.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { loadConfig } from "../config.js";
import { safeText } from "../text.js";
import { setTicketStatus } from "../pipeline/actions.js";
import { holdNoteLines } from "../pipeline/holds.js";
import { openTriageIssue } from "../sessions/triage-issue.js";
import { closeFixed } from "../tracks/close-fixed.js";
import { waitingCounts } from "../tracks/claim-order.js";
import { formatSwitches, formatTrack } from "../tracks/format.js";
import { namedTracks } from "../tracks/names.js";
import { priorityText } from "../tickets/priority-text.js";
import { PRIORITY_OWNER_ONLY, refuseInSession, TICKET_BLOCK_MANAGER_ONLY, TICKET_CLOSE_MANAGER_ONLY, TICKET_ISSUE_TRIAGE_ONLY, TICKET_TEXT_MANAGER_ONLY, TRACK_REMOVE_OWNER_ONLY, TRACK_SET_OWNER_ONLY } from "../owner-only.js";
import { addedTicket } from "../drafts/added-ticket.js";
import type { ErrIo } from "./io.js";
import { checkSessionText } from "./session-texts.js";

/**
 * The body file's real path, when it lies in the folder the command runs in,
 * where its writer put it. This keeps a mistyped path from posting some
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

/** Said when there is no reason from the host: its answer left it out, or the branch has more rules than one read gives. */
const SIGNATURES_UNSAID = "the host did not say whether signed commits are required, or the branch has more rules than Klyro reads";

/** Whether `branch` of `repo` takes only signed commits, on one line. */
function signaturesLine(repo: string, branch: string, signatures: BranchProtection["signatures"], reason: string | null): string {
  const answers = {
    required: "signed commits are required",
    "not-required": "signed commits are not required",
    "not-known": `not known whether signed commits are required, which is not a no: ${reason}`,
  };
  return `${repo} ${branch}: ${answers[signatures]}`;
}

/** What a command says when no track is registered. */
export const NO_TRACKS = "No tracks yet. `klyro track add owner/repo#123` adds one.";

/** `klyro track …` and `klyro ticket …`. */
export function registerTrackCommands(program: Command, deps: ContextDeps, io: ErrIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const service = () => createTrackService(deps);

  /** Every track here with the name it shows, without calling GitHub. */
  const named = () => namedTracks(trackRegistry(deps.paths), createReadCache(deps.paths.cacheDir, deps.clock ?? systemClock));

  const track = program.command("track").description("Run parent issues as tracks; their sub-issues are the tickets");

  track
    .command("add <issue>")
    .description(`Run a parent issue as a track here: labels it ${marksFor("github").track} and registers it`)
    .action(async (issue: string) => {
      const ref = parseTicketRef(issue);
      const { view, added } = await (await service()).add(ref);
      print(added ? `Added ${formatTicketRef(ref)} as a track.` : `${formatTicketRef(ref)} was already a track.`);
      print(formatTrack(view, waitingCounts([view])));
    });

  track
    .command("remove <issue>")
    .description(`Stop running a track here and remove its ${marksFor("github").track} label; tickets keep their labels`)
    .action(async (issue: string) => {
      refuseInSession(deps.env, TRACK_REMOVE_OWNER_ONLY);
      const ref = parseTicketRef(issue);
      const removed = await (await service()).remove(ref);
      print(removed ? `Removed ${formatTicketRef(ref)}.` : `${formatTicketRef(ref)} is not a track here.`);
    });

  track
    .command("list")
    .description("List the tracks on this machine, their names and their switches, without calling GitHub")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const tracks = await named();
      if (options.json) return print(JSON.stringify(tracks.map(({ entry, name, set }) => ({ ...entry, ref: formatTicketRef(entry.ref), name, nameSet: set })), null, 2));
      if (tracks.length === 0) return print(NO_TRACKS);
      // As a JSON string, so a title such as `autoMerge=true` cannot pose as a switch.
      for (const { entry, name } of tracks) print(`${formatTicketRef(entry.ref)}  ${JSON.stringify(name)}  ${formatSwitches(entry.switches)}`);
    });

  track
    .command("show [issue]")
    .description("Read tracks from GitHub and show each ticket's status; every track here when no issue is named")
    .option("--json", "print as JSON")
    .action(async (issue: string | undefined, options: { json?: boolean }) => {
      const svc = await service();
      if (issue !== undefined) {
        const view = await svc.read(parseTicketRef(issue));
        return print(options.json ? JSON.stringify(view, refsAsJson, 2) : formatTrack(view, waitingCounts([view])));
      }
      const all = await svc.readAll();
      if (options.json) {
        return print(JSON.stringify(all.map((r) => ({ ...r, error: r.error?.message })), refsAsJson, 2));
      }
      if (all.length === 0) return print(NO_TRACKS);
      const counts = waitingCounts(all.flatMap((r) => (r.view ? [r.view] : [])));
      const blocks = all.map((r) =>
        r.view ? formatTrack(r.view, counts) : `${formatTicketRef(r.entry.ref)}  could not be read: ${safeText(r.error?.message ?? "")}`,
      );
      print(blocks.join("\n\n"));
      if (all.some((r) => r.error)) io.fail();
    });

  track
    .command("set <issue> <switch> <value>")
    .description("Set a track switch: autoMerge, requireSignature, scenarioBeforeMerge, requireBriefReview, paused, readyFloor, qualityGate, holdNewDependencies")
    .action(async (issue: string, name: string, value: string) => {
      refuseInSession(deps.env, TRACK_SET_OWNER_ONLY);
      const ref = parseTicketRef(issue);
      const { switches } = await settingsService(deps).setSwitch(formatTicketRef(ref), name, value, "cli");
      print(`${formatTicketRef(ref)}  ${formatSwitches(switches)}`);
    });

  track
    .command("name <issue> <name>")
    .description('Set a track\'s short name, at most 40 characters; "" goes back to the one from its issue title')
    .action(async (issue: string, name: string) => {
      const ref = parseTicketRef(issue);
      const stored = (await settingsService(deps).setTrackName(formatTicketRef(ref), name, "cli")).name;
      const shown = stored ?? (await named()).find(({ entry }) => sameTicket(entry.ref, ref))?.name ?? formatTicketRef(ref);
      print(`${formatTicketRef(ref)}  ${JSON.stringify(shown)}`);
    });

  const ticket = program.command("ticket").description("Read and move tickets");

  ticket
    .command("show <issue>")
    .description("Show one ticket: status, blockers and its track")
    .option("--json", "print as JSON")
    .action(async (issue: string, options: { json?: boolean }) => {
      const result = await (await service()).readTicket(parseTicketRef(issue));
      if (options.json) return print(JSON.stringify(result, refsAsJson, 2));
      const t = result.ticket;
      print(`${formatTicketRef(t.ref)}  ${safeText(t.title)}`);
      print(`  ${safeText(t.url)}`);
      print(`  status: ${t.status}${t.statusProblem ? ` (! ${safeText(t.statusProblem)})` : ""}`);
      if (!t.closed && isUrgent(t)) print("  priority: on");
      print(`  track: ${result.parent ? formatTicketRef(result.parent) : "none (not a sub-issue)"}`);
      if (t.blockedBy.length > 0) {
        print(`  blocked by: ${t.blockedBy.map((b) => `${formatTicketRef(b.ref)}${b.closed ? " (closed)" : ""}`).join(", ")}`);
      }
      print(`  startable: ${whyNotStartable(t) ?? "yes"}`);
    });

  ticket
    .command("text <issue>")
    .description("Print an issue's title, body without its brief, and all its comments, for a manager, the triage and the owner")
    .option("--trusted", "of the comments, print only the failure reports of CI and those of the owner, and the number of the others; the title and the body are printed whoever wrote them (GitHub issues only)")
    .option("--json", "print them as JSON")
    .allowExcessArguments(false)
    .action(async (text: string, options: { json?: boolean; trusted?: boolean }) => {
      refuseInSession(deps.env, TICKET_TEXT_MANAGER_ONLY, "manager", "triage");
      const ref = parseTicketRef(text);
      const tracks = await service();
      const { conversation, leftOut } = options.trusted === true ? await tracks.readTrustedConversation(ref) : { conversation: await tracks.readConversation(ref), leftOut: undefined };
      const safe = safePrinter(io);
      if (options.json === true) return safe.printJson(issueJson(ref, conversation, leftOut));
      for (const line of issueLines(ref, conversation, leftOut)) safe.print(line);
    });

  ticket
    .command("signatures <ticket>")
    .description("Say whether the branch a ticket's PRs go to requires signed commits, or that this is not known")
    .option("--json", "print it as JSON")
    .allowExcessArguments(false)
    .action(async (text: string, options: { json?: boolean }) => {
      const ref = parseTicketRef(text);
      const { owner, repo: name } = parseRepo(ticketRepo(ref));
      const { repo, branch, signatures, classicUnreadable } = await codeHostFor(await signInCodeHosts(deps), ref).branchProtection(owner, name);
      const reason = signatures === "not-known" ? classicUnreadable || SIGNATURES_UNSAID : null;
      // The host's text is escaped, in the JSON too.
      if (options.json) return print(JSON.stringify({ repo, branch, signatures, reason }, (_key, item: unknown) => (typeof item === "string" ? safeText(item) : item), 2));
      print(safeText(signaturesLine(repo, branch, signatures, reason)));
    });

  ticket
    .command("add <track>")
    .description("Open a new ticket on a track, as a sub-issue labelled new; its manager briefs it")
    .requiredOption("--title <title>", "the issue title")
    .requiredOption("--body-file <file>", "a file with the issue body: what is wrong, the evidence, and the fix")
    .option("--repo <owner/repo>", "the repo to open it in: only the track's own, which is also the default")
    .action(async (track: string, options: { title: string; bodyFile: string; repo?: string }) => {
      const parent = parseTicketRef(track);
      const home = parseRepo(ticketRepo(parent));
      const repo = options.repo === undefined ? home : parseRepo(options.repo);
      // Only the track's own repo, checked before GitHub is called.
      if (`${repo.owner}/${repo.repo}`.toLowerCase() !== `${home.owner}/${home.repo}`.toLowerCase()) {
        throw new Refusal(`a ticket on ${formatTicketRef(parent)} goes in ${home.owner}/${home.repo}, not ${repo.owner}/${repo.repo}`);
      }
      const body = await readFile(await bodyFileHere(options.bodyFile, deps.cwd ?? process.cwd()), "utf8");
      const tracks = await service();
      const added = await addedTicket(parent, body, deps.env, addedTicketSources(deps));
      const ref = await tracks.addTicket(parent, options.title, added.body, repo);
      print(`${formatTicketRef(ref)} is a new ticket on ${formatTicketRef(parent)}.`);
      if (added.note !== undefined) print(added.note);
    });

  ticket
    .command("issue")
    .description("Open an issue on no track in the repo Klyro's fixes go to (selfImprovement.repo), for the triage session and the owner; the same command run again opens no second one")
    .requiredOption("--title <title>", "the issue's title, one plain line")
    .requiredOption("--body-file <file>", "a file with the issue's text, in the folder this runs in")
    .allowExcessArguments(false)
    .action(async (options: { title: string; bodyFile: string }) => {
      refuseInSession(deps.env, TICKET_ISSUE_TRIAGE_ONLY, "triage");
      const { stateDir, configDir, configFile } = deps.paths;
      const { repo } = (await loadConfig(configFile)).config.selfImprovement;
      const clock = deps.clock ?? systemClock;
      const home = deps.home !== undefined ? { home: deps.home } : {};
      print(await openTriageIssue({ env: deps.env, stateDir, configDir, ...home, cwd: () => deps.cwd ?? process.cwd(), repo, clock, tracks: service }, options));
    });

  ticket
    .command("close <issue>")
    .description("Close a ticket whose problem is already gone: one the owner opened, new or ready, with no worker, open PR or open decision")
    .requiredOption("--body-file <file>", "a file with the closing comment: what fixed it and how you checked")
    .action(async (issue: string, options: { bodyFile: string }) => {
      refuseInSession(deps.env, TICKET_CLOSE_MANAGER_ONLY, "manager");
      const ref = parseTicketRef(issue);
      const note = await readFile(await bodyFileHere(options.bodyFile, deps.cwd ?? process.cwd()), "utf8");
      // The tracker's comment is checked on its way out, but the note also goes into an event.
      await checkSessionText(deps, io.err, note);
      await closeFixed(ref, note, await closeFixedDeps(deps, ref));
      print(`${formatTicketRef(ref)} is closed as already fixed.`);
    });

  ticket
    .command("block <ticket>")
    .description('Add a "blocked by" link: the runner starts the ticket only once the other one is closed')
    .requiredOption("--by <ticket>", "the ticket that must close first; it may be in another repo and on no track")
    .allowExcessArguments(false)
    .action(async (text: string, options: { by: string }) => {
      refuseInSession(deps.env, TICKET_BLOCK_MANAGER_ONLY, "manager");
      const [ref, by] = [parseTicketRef(text), parseTicketRef(options.by)];
      const { added, blockerClosed } = await (await service()).addBlocker(ref, by);
      const blocker = formatTicketRef(by);
      print(`${formatTicketRef(ref)} ${added ? "is now" : "was already"} blocked by ${blocker}.${blockerClosed ? ` ${blocker} is closed, so it holds nothing.` : ""}`);
    });

  ticket
    .command("priority <issue> <on|off>")
    .description("Put a ticket ahead of the others: the runner claims it first, and its manager briefs it first; off takes that back")
    .action(async (issue: string, value: string) => {
      refuseInSession(deps.env, PRIORITY_OWNER_ONLY);
      const ref = parseTicketRef(issue);
      if (value !== "on" && value !== "off") throw new InvalidRequest(`"${value}" is not a priority; use on or off`);
      const result = await (await service()).setPriority(ref, value === "on");
      print(priorityText(ref, value === "on", result));
    });

  ticket
    .command("status <issue> <status>")
    .description(`Set a ticket's status label: ${STATUSES.join(", ")}`)
    .option("--reason <text>", "with held: what the hold waits for, one line of at most 200 characters, shown on the Board")
    .option("--until <time>", "with held: when it should be over, such as 2026-12-29T13:24Z, at most 30 days ahead; it only informs and ends nothing")
    .action(async (issue: string, status: string, options: { reason?: string; until?: string }) => {
      const ref = parseTicketRef(issue);
      const note = await setTicketStatus(deps, ref, status, options);
      print(`${formatTicketRef(ref)} is now ${status}.`);
      for (const line of holdNoteLines(note ?? {})) print(line);
    });
}
