import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { type ContextDeps, createOverlapChecker, overlapStore, trackRegistry } from "../context.js";
import { briefFiles, overlapLines, type OverlapReport } from "../pipeline/overlaps.js";
import { parseBrief } from "../tickets/brief.js";
import { formatIssueRef, parseIssueRef, toTicketRef } from "../tickets/ref.js";
import { parseTicketRef } from "../refs.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

/** `safeText` that keeps the line breaks Klyro or commander wrote. */
function safeLines(text: string): string {
  return text.split("\n").map(safeText).join("\n");
}

const DRAFT_OPTIONS = "--ticket <issue> and --file <brief.md> go together, to check a draft brief, and neither goes with [track]";

/** `klyro overlaps`: tickets of one repo that change the same files. Plain code: no model, GitHub reads only. */
export function registerOverlapCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  const overlaps = program
    .command("overlaps")
    .argument("[track]", "only pairs with a ticket of this track")
    .description("List open tickets of one repo whose briefs or PRs name the same files")
    .option("--ticket <issue>", "only this ticket's pairs, with the files --file names as its files")
    .option("--file <brief.md>", "the draft brief of --ticket")
    .option("--json", "print as JSON, with every file")
    // Commander's own errors repeat the arguments they refuse.
    .configureOutput({ outputError: (text, write) => write(safeLines(text)) })
    .action(async (track: string | undefined, options: { ticket?: string; file?: string; json?: boolean }) => {
      if ((options.ticket === undefined) !== (options.file === undefined) || (options.ticket !== undefined && track !== undefined)) {
        throw new Error(DRAFT_OPTIONS);
      }
      let trackRef;
      if (track !== undefined) {
        trackRef = parseIssueRef(track);
        if ((await trackRegistry(deps.paths).get(toTicketRef(trackRef))) === undefined) {
          throw new Error(`${formatIssueRef(trackRef)} is not a registered track; see \`klyro track list\``);
        }
      }
      if (options.ticket !== undefined && options.file !== undefined) {
        const ref = parseIssueRef(options.ticket);
        const files = briefFiles(parseBrief(await readFile(options.file, "utf8"), "read"));
        const { checker, tracks } = await createOverlapChecker(deps);
        const { ticket } = await tracks.readTicket(toTicketRef(ref));
        if (ticket.closed) throw new Error(`${formatIssueRef(ref)} is closed`);
        return show(await checker.check({ draft: { ticket, files } }), options.json === true);
      }
      const { checker } = await createOverlapChecker(deps);
      return show(await checker.check(trackRef !== undefined ? { track: toTicketRef(trackRef) } : {}), options.json === true);
    });

  const show = (report: OverlapReport, json: boolean) => {
    // Inside a JSON string `safeText`'s \uXXXX is the character's own escape, so the parsed value is unchanged.
    if (json) return print(safeLines(JSON.stringify(report, null, 2)));
    for (const line of overlapLines(report)) print(line);
  };

  overlaps
    .command("accept <ticket> <other>")
    .description("Record that two tickets may run together, whatever files they share")
    .requiredOption("--reason <why>", "why the pair may run together")
    .action(async (ticket: string, other: string, options: { reason: string }) => {
      const a = parseTicketRef(ticket);
      const b = parseTicketRef(other);
      const entry = await overlapStore(deps).accept(a, b, options.reason);
      print(`Accepted: ${entry.pair[0]} and ${entry.pair[1]} may run together.`);
    });
}
