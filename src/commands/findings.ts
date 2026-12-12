import type { Command } from "commander";
import { type ContextDeps, findingStore } from "../context.js";
import { type LoggedFinding, parsePriority, parseWhere } from "../findings.js";
import { formatIssueRef, parseIssueRef, parseRepoName } from "../tickets/ref.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

/** `safeText` that keeps the line breaks Klyro or commander wrote. */
function safeLines(text: string): string {
  return text.split("\n").map(safeText).join("\n");
}

function seenTimes(finding: LoggedFinding): string {
  return finding.seen.length === 1 ? "seen once" : `seen ${finding.seen.length} times`;
}

function findingLine(f: LoggedFinding): string {
  const where = f.line === undefined ? f.file : `${f.file}:${f.line}`;
  return `${[f.id, f.priority, f.repo, where, seenTimes(f), f.what].join("  ")}${f.dismissed !== undefined ? `  [dismissed: ${f.dismissed.reason}]` : ""}`;
}

/** The ticket a worker session is on; undefined for any other session, or when KLYRO_REF names no issue. */
function workerTicket(env: ContextDeps["env"]): string | undefined {
  if (env.KLYRO_ROLE !== "worker") return undefined;
  try {
    return formatIssueRef(parseIssueRef(env.KLYRO_REF ?? ""));
  } catch {
    return undefined;
  }
}

/** `klyro finding`: small problems noticed outside a ticket. Plain code: no model and no GitHub call. */
export function registerFindingCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${safeText(text)}\n`);
  const session = deps.env.KLYRO_SESSION || "owner";

  const finding = program
    .command("finding")
    .description("Small problems noticed outside a ticket, too minor for one of their own")
    // Commander's own errors repeat the arguments they refuse.
    .configureOutput({ outputError: (text, write) => write(safeLines(text)) });
  finding
    .command("add <repo> <what>")
    .description("Record a low-priority problem, or count it when it is already recorded")
    .requiredOption("--priority <priority>", "low, lowest or unrated; medium and above belongs in a ticket")
    .requiredOption("--where <file[:line]>", "the file, from the repo's root, with an optional line number")
    .action(async (repo: string, what: string, options: { priority: string; where: string }) => {
      const ticket = workerTicket(deps.env);
      const added = await findingStore(deps).add({
        repo: parseRepoName(repo),
        priority: parsePriority(options.priority),
        ...parseWhere(options.where),
        what,
        session,
        ...(ticket !== undefined ? { ticket } : {}),
      });
      const { id, dismissed } = added.finding;
      if (!added.repeat) return print(`Recorded ${id}.`);
      print(`Already recorded as ${id}, ${seenTimes(added.finding)}${dismissed !== undefined ? ` (dismissed: ${dismissed.reason})` : ""}.`);
    });
  finding
    .command("list [repo]")
    .description("Print open findings, of every repo or the one named")
    .option("--all", "dismissed findings too")
    .option("--json", "print the stored findings as JSON")
    .action(async (repo: string | undefined, options: { all?: boolean; json?: boolean }) => {
      const findings = await findingStore(deps).list({ all: options.all === true, ...(repo !== undefined ? { repo: parseRepoName(repo) } : {}) });
      // Inside a JSON string `safeText`'s \uXXXX is the character's own escape, so the parsed value is unchanged.
      if (options.json === true) return io.out(`${safeLines(JSON.stringify(findings, null, 2))}\n`);
      if (findings.length === 0) return print("No findings.");
      for (const f of findings) print(findingLine(f));
    });
  finding
    .command("dismiss <id>")
    .description("Close a finding that needs no work")
    .requiredOption("--reason <why>", "why it needs no work")
    .action(async (id: string, options: { reason: string }) => {
      const dismissed = await findingStore(deps).dismiss(id, options.reason, session);
      print(`Dismissed ${dismissed.id}.`);
    });
}
