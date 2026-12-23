import type { Command } from "commander";
import type { ChangeCheck } from "../codehost/codehost.js";
import { codeHostFor } from "../codehost/registry.js";
import { type ContextDeps, signInCodeHosts } from "../context.js";
import { changeUrl, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, type TicketRef } from "../refs.js";
import { commentOwnChange, editOwnChange, openOwnChange, readyOwnChange, rerunOwnChange } from "../sessions/own-change.js";
import { safeText } from "../text.js";
import type { CommandIo } from "./tracks.js";

interface JsonOption {
  readonly json?: boolean;
}

/**
 * `klyro change …`: reads of a change through its code host, and `open`,
 * `edit`, `ready`, `rerun` and `comment`, which open a worker's own draft
 * change, edit it, mark it ready, re-run its failed CI and comment on it. They
 * run outside a worker's sandbox with the owner's token, so each read takes
 * one ref and `--json`, and a ref is parsed before anything signs in; the five
 * writes take no ref, repo or branch, and their rules are in
 * src/sessions/own-change.ts. Text from the host goes through `safeText`, in
 * `--json` too.
 */
export function registerChangeCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${safeText(text)}\n`);
  const printJson = (value: unknown) =>
    io.out(`${JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? safeText(item) : item), 2)}\n`);

  const own = {
    env: deps.env,
    stateDir: deps.paths.stateDir,
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    host: async (ticket: TicketRef) => codeHostFor(await signInCodeHosts(deps), ticket),
  };

  const change = program.command("change").description("Read changes (pull requests), and open, edit, mark ready, re-run the failed CI of and comment on a worker's own, through the code host with the owner's sign-in");

  change
    .command("view <change>")
    .description("Print a change's state, head, base branch, head checks and review decision")
    .option("--json", "print it as JSON")
    .allowExcessArguments(false)
    .action(async (text: string, options: JsonOption) => {
      const ref = parseChangeRef(text);
      const host = codeHostFor(await signInCodeHosts(deps), ref);
      const [read, review] = await Promise.all([host.readChange(ref), host.readReview(ref)]);
      const moved = read.headSha !== review.headSha;
      const checks = moved ? "pending" : review.checks;
      const url = changeUrl(ref);
      if (options.json === true) {
        return printJson({ ref: formatChangeRef(ref), url, state: read.state, headSha: read.headSha, baseRef: read.baseRef, checks, review: review.decision });
      }
      print(`${formatChangeRef(ref)}  ${read.state}`);
      print(`  ${url}`);
      print(`  head: ${read.headSha}`);
      print(`  base: ${read.baseRef}`);
      print(`  checks: ${checks}${moved ? " (head moved)" : ""}`);
      print(`  review: ${review.decision}`);
    });

  change
    .command("checks <change>")
    .description("Print every check run and commit status on a change's head, failures first")
    .option("--json", "print them as JSON")
    .allowExcessArguments(false)
    .action(async (text: string, options: JsonOption) => {
      const ref = parseChangeRef(text);
      const { headSha, stale, truncated, checks } = await codeHostFor(await signInCodeHosts(deps), ref).changeChecks(ref);
      if (options.json === true) {
        return printJson({ ref: formatChangeRef(ref), headSha, stale, truncated, checks: checks.map(({ name, state, url }) => ({ name, state, url })) });
      }
      const head = `${formatChangeRef(ref)} head ${headSha}`;
      if (stale) return print(`${head}: checks not reported for the head yet`);
      const count = (state: ChangeCheck["state"]) => checks.filter((c) => c.state === state).length;
      print(
        checks.length === 0
          ? `${head}: no checks`
          : `${head}: ${count("failure")} failed, ${count("pending")} pending, ${count("success")} passed, ${count("skipped")} skipped`,
      );
      for (const check of checks) print(`  ${check.state}  ${check.name}${check.url === "" ? "" : `  ${check.url}`}`);
      if (truncated) print("  more checks than shown");
    });

  change
    .command("list <ticket>")
    .description("Print the changes that close a ticket, open ones first")
    .option("--json", "print them as JSON")
    .allowExcessArguments(false)
    .action(async (text: string, options: JsonOption) => {
      const ticket = parseTicketRef(text);
      const [listed] = await codeHostFor(await signInCodeHosts(deps), ticket).changesClosingEach([ticket]);
      // The read never rejects as a whole: a ticket it could not read must not look like one no change closes.
      if (listed === undefined) throw new Error(`${formatTicketRef(ticket)} was not read`);
      if (listed.status === "rejected") throw listed.reason;
      if (options.json === true) {
        return printJson(listed.value.map((p) => ({ ref: formatChangeRef(p.ref), url: changeUrl(p.ref), state: p.state, draft: p.draft, author: p.author })));
      }
      if (listed.value.length === 0) return print(`no change closes ${formatTicketRef(ticket)}`);
      for (const p of listed.value) print(`${formatChangeRef(p.ref)}  ${p.state}${p.draft ? " draft" : ""}  ${p.author}  ${changeUrl(p.ref)}`);
    });

  change
    .command("open")
    .description("Open this worker's draft PR from its branch, for its own ticket (worker sessions only)")
    .requiredOption("--title <text>", "the PR's title, one line")
    .requiredOption("--body-file <file>", "the file in the worktree's top folder that holds the PR's body")
    .allowExcessArguments(false)
    .action(async (options: { title: string; bodyFile: string }) => {
      print(await openOwnChange(own, options));
    });

  change
    .command("edit")
    .description("Change the title, body or both of this worker's own open PR, keeping its quality section (worker sessions only)")
    .option("--title <text>", "the PR's new title, one line")
    .option("--body-file <file>", "the file in the worktree's top folder that holds the PR's new body")
    .allowExcessArguments(false)
    .action(async (options: { title?: string; bodyFile?: string }) => {
      print(await editOwnChange(own, options));
    });

  change
    .command("ready")
    .description("Mark this worker's own draft PR ready for review (worker sessions only)")
    .allowExcessArguments(false)
    .action(async () => {
      print(await readyOwnChange(own));
    });

  change
    .command("rerun")
    .description("Re-run the failed CI runs on the head of this worker's own open PR, each a limited number of times (worker sessions only)")
    .allowExcessArguments(false)
    .action(async () => {
      const { lines, failure } = await rerunOwnChange(own);
      // One by one: safeText over the joined list would escape the line breaks between its entries too.
      for (const line of lines) print(line);
      if (failure !== undefined) throw new Error(failure);
    });

  change
    .command("comment")
    .description("Comment on this worker's own open PR (worker sessions only)")
    .requiredOption("--body-file <file>", "the file in the worktree's top folder that holds the comment")
    .allowExcessArguments(false)
    .action(async (options: { bodyFile: string }) => {
      print(await commentOwnChange(own, options));
    });
}
