import { readFile } from "node:fs/promises";
import { type Command, Option } from "commander";
import { wasSentByKlyro } from "../away.js";
import { systemClock } from "../clock.js";
import { questionReason } from "../plugin/chat-question.js";
import { runActivityHook } from "../plugin/activity-hook.js";
import { carryOnLauncher, resumeWaitLauncher, runStopFailureHook } from "../plugin/stop-failure-hook.js";
import { compactWaitPending, deleteWait, isCompactPrompt, updateWait, waitLock } from "../sessions/wait.js";
import { countingSecrets } from "../egress/serve-secrets.js";
import { type ActivityEvent, recordActivity } from "../sessions/activity.js";
import { clearFailures } from "../sessions/failures.js";
import { hasBrokerCommand } from "../broker.js";
import { awayMode, brokerLookupDeps, type ContextDeps, createTrackService, environmentStore, planSources, sessionRegistry } from "../context.js";
import { approvedPlan } from "../drafts/plan.js";
import { sessionStartContext } from "../plugin/hooks.js";
import { prepareShell } from "../runtimes/claude-code/shell.js";
import { runStatusLine } from "../runtimes/claude-code/status-line.js";
import { DEFAULT_HOOK_KIND, failsClosed, hookAdapter } from "../runtimes/hook-adapters.js";
import type { HookAdapter, HookEvent } from "../runtimes/types.js";
import { GUARD_HOOKS, NO_HOOK_KIND } from "../plugin/hook-arguments.js";
import { CHECK_FAILED_REASON, runGuardHook } from "../plugin/guard-hook.js";
import { BRIEF_CHECKOUT_MANAGER_ONLY, refuseInSession } from "../owner-only.js";
import { checkoutForBrief } from "../sessions/brief-checkout.js";
import { safeText } from "../text.js";
import { formatTicketRef, parseTicketRef, type TicketRef, ticketPathSegments } from "../refs.js";
import { removeHandoff, SESSION_NAME, writeHandoff } from "../sessions/handoff.js";
import type { SessionRecord } from "../sessions/registry.js";
import { BriefError, briefHash, parseBrief, renderBrief, SECURITY_TEMPLATE } from "../tickets/brief.js";
import { secretProblemsText } from "../tickets/brief-secrets.js";
import type { BriefReview } from "../tracks/service.js";
import { parseReviewRecord } from "../tickets/review.js";
import type { CommandIo } from "./io.js";

export interface BriefIo extends CommandIo {
  /** Reads all of standard input; hooks get their JSON there. */
  readonly stdin: () => Promise<string>;
}

const TEMPLATE = `## Goal

What changes for whom, and why.

## Acceptance

- One concrete, testable check per item.

## Scenario

(Optional; delete this section if there is none. Number the steps a fresh helper runs, as "1. <step>, and what it must see".)

## Security

${SECURITY_TEMPLATE}

(Or, for a change with no security surface: "None: <why>".)

## Out of scope

None.

## Accepted edge cases

None.
`;

/**
 * The session that calls `klyro brief show --save`, as its registry record:
 * the one `KLYRO_SESSION` names, whose ticket or track `KLYRO_REF` must match.
 * Undefined outside a session Klyro has on record.
 */
async function savingSession(deps: ContextDeps): Promise<SessionRecord | undefined> {
  const { KLYRO_SESSION: name, KLYRO_REF: ref } = deps.env;
  if (name === undefined || !SESSION_NAME.test(name)) return undefined;
  const record = await sessionRegistry(deps.paths).get(name);
  return record !== undefined && record.ref === ref ? record : undefined;
}

/** `klyro brief …` and `klyro hook …`. */
export function registerBriefCommands(program: Command, deps: ContextDeps, io: BriefIo): void {
  const print = (text: string) => io.out(`${text}\n`);

  /** `klyro brief show --plan`: the plan on screen, or in the file of `session`. */
  const showPlan = async (ref: TicketRef, session: SessionRecord | undefined) => {
    const file = `plan-${ticketPathSegments(ref).join("-")}.md`;
    // As for a brief: an earlier copy goes before anything can refuse or fail.
    if (session !== undefined) await removeHandoff(deps.paths.stateDir, session.name, file);
    const answer = await approvedPlan(ref, await planSources(deps, ref));
    if (answer.kind === "plan" && session !== undefined) {
      const path = await writeHandoff(deps.paths.stateDir, session.name, file, answer.lines.map((line) => `${line}\n`).join(""));
      print(`Wrote the approved plan of ${formatTicketRef(ref)} to ${path}`);
      return;
    }
    for (const line of answer.lines) print(line);
    if (answer.kind === "refused") io.fail();
  };

  const brief = program.command("brief").description("Read and write the brief in a ticket's issue body");

  brief
    .command("template")
    .description("Print an empty brief to fill in")
    .action(() => io.out(TEMPLATE));

  brief
    .command("show <ticket>")
    .description("Print a ticket's brief")
    .option("--json", "print the parsed brief as JSON")
    .option("--save", "inside a Klyro session: write what it would print to a file of the session's own, for helper agents that have no shell, and print that file's path")
    .option("--acceptance", "print only the acceptance items, one `<n>: <item>` line each, to copy into a result's acceptance list")
    .option("--plan", "print the plan the owner approved for the ticket in place of its brief, when Klyro published the ticket's track from a draft")
    .action(async (ticket: string, options: { json?: boolean; save?: boolean; acceptance?: boolean; plan?: boolean }) => {
      if (options.plan === true && (options.json === true || options.acceptance === true)) {
        print("--plan goes with neither --json nor --acceptance");
        return io.fail();
      }
      if (options.acceptance === true && (options.json === true || options.save === true)) {
        print("--acceptance goes with neither --json nor --save");
        return io.fail();
      }
      const ref = parseTicketRef(ticket);
      // Checked first: nothing is read for a call that cannot save.
      const session = options.save === true ? await savingSession(deps) : undefined;
      if (options.save === true && session === undefined) {
        print("--save works only inside a Klyro session; outside one, redirect the output to a file.");
        return io.fail();
      }
      if (options.plan === true) return showPlan(ref, session);
      const savedAs = (kind: "json" | "md") => `brief-${ticketPathSegments(ref).join("-")}.${kind}`;
      // An earlier copy goes first: when this save is refused or fails, no helper reads an old brief at the path it was given.
      if (session !== undefined) for (const kind of ["json", "md"] as const) await removeHandoff(deps.paths.stateDir, session.name, savedAs(kind));
      const result = await (await createTrackService(deps)).readBrief(ref);
      // A worker builds only the brief its manager reviewed: one changed since, or by someone else, is not handed over.
      if ((deps.env.KLYRO_ROLE === "worker" || session?.role === "worker") && (result.review === "stale" || result.review === "untrusted")) {
        print(`${formatTicketRef(ref)}: brief changed after review; ask your manager with \`klyro worker ask\` before going on.`);
        return io.fail();
      }
      const lines: string[] = [];
      let failed = false;
      if (options.json) lines.push(JSON.stringify(result, null, 2));
      else if (result.text === undefined) {
        print(`${formatTicketRef(ref)} has no brief yet.`);
        return io.fail();
      } else if (options.acceptance) {
        if (result.brief === undefined) {
          print(`${formatTicketRef(ref)}: ${result.problem}`);
          return io.fail();
        }
        lines.push(...result.brief.acceptance.map((item, i) => `${i + 1}: ${item}`));
      } else {
        lines.push(result.brief !== undefined ? renderBrief(result.brief) : result.text);
        if (result.review !== undefined && result.review !== "current") lines.push(`\n! brief not reviewed${REVIEW_DETAIL[result.review]}`);
        if (result.problem !== undefined) {
          lines.push(`\n! ${result.problem}`);
          failed = true;
        }
      }
      if (session === undefined) for (const line of lines) print(line);
      else {
        const file = await writeHandoff(deps.paths.stateDir, session.name, savedAs(options.json ? "json" : "md"), lines.map((line) => `${line}\n`).join(""));
        print(`Wrote the brief of ${formatTicketRef(ref)} to ${file}`);
        // The warnings stay on screen too: the session reads them, not only its helpers.
        for (const line of lines.slice(1)) print(line);
      }
      if (failed) io.fail();
    });

  brief
    .command("checkout <ticket>")
    .description("Make a fresh shallow checkout of the default branch of the ticket's repo in a new folder code-<id>, to check a brief's facts against (the owner or a track's manager)")
    .action(async (ticket: string) => {
      refuseInSession(deps.env, BRIEF_CHECKOUT_MANAGER_ONLY, "manager");
      const made = await checkoutForBrief(deps.run, deps.env, deps.cwd ?? process.cwd(), parseTicketRef(ticket));
      print(safeText(`Checked out ${made.branch} at ${made.commit} in ${made.path}`));
    });

  brief
    .command("check <ticket>")
    .description("Check that a ticket's brief is complete, as `klyro brief write` checks it, and say whether it was reviewed; exits 1 when it is not complete or its worker would not get a secret it names")
    .action(async (ticket: string) => {
      const ref = parseTicketRef(ticket);
      const tracks = await createTrackService(deps);
      const result = await tracks.readBrief(ref);
      if (result.brief === undefined) {
        print(result.text === undefined ? `${formatTicketRef(ref)} has no brief.` : `${formatTicketRef(ref)}: ${result.problem}`);
        return io.fail();
      }
      const review = result.review === "current" ? "reviewed" : `not reviewed${REVIEW_DETAIL[result.review ?? "missing"]}`;
      try {
        parseBrief(result.text ?? "", "write");
      } catch (error) {
        if (!(error instanceof BriefError)) throw error;
        // Still readable, so a worker can deliver it; its next write must fix this.
        print(`${formatTicketRef(ref)}: ${error.message}\n(${review}; a worker can still read it, and the next \`klyro brief write\` must fix it)`);
        return io.fail();
      }
      print(`${formatTicketRef(ref)}: the brief is complete; ${review}.`);
      const missing = await tracks.secretProblems(ref, result.brief);
      if (missing.length === 0) return;
      print(secretProblemsText(missing));
      io.fail();
    });

  brief
    .command("hash <ticket>")
    .description("Print the sha256 of a brief file as Klyro would write it into the ticket; the review record names it")
    .requiredOption("--file <path>", "the brief in markdown; - reads standard input")
    .action(async (ticket: string, options: { file: string }) => {
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      print(briefHash(parseBrief(text, "write"), parseTicketRef(ticket)));
    });

  brief
    .command("write <ticket>")
    .description("Put a brief into the ticket's issue body, replacing the old one; the same text again affirms it after someone else edited the issue")
    .requiredOption("--file <path>", "the brief in markdown; - reads standard input")
    .option("--note <text>", "what changed and why; required when revising a brief")
    .option("--ready", "then move the ticket from new to ready; needs --reviewed")
    .option("--reviewed <path>", "the JSON record of this brief's premise check and review (the klyro:brief skill)")
    .action(async (ticket: string, options: { file: string; note?: string; ready?: boolean; reviewed?: string }) => {
      const ref = parseTicketRef(ticket);
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      const review = options.reviewed !== undefined ? parseReviewRecord(await readFile(options.reviewed, "utf8")) : undefined;
      const result = await (await createTrackService(deps)).writeBrief(ref, text, {
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.ready ? { ready: true } : {}),
        ...(review !== undefined ? { review } : {}),
      });
      print(`${result.affirmed ? "Affirmed, unchanged:" : result.revised ? "Revised" : "Wrote"} the brief of ${formatTicketRef(ref)}${result.readied ? "; it is ready" : ""}.`);
      if (result.secretProblems.length > 0) print(secretProblemsText(result.secretProblems));
    });

  const hook = program.command("hook").description("Hooks for Klyro sessions; the session's runtime runs these");
  const runtimeOption = () => new Option("--runtime <kind>", "the runtime kind that sends the call").default(DEFAULT_HOOK_KIND);

  /** Records what the session did for its activity state. Never fails: a hook must not break the session. */
  const note = async (input: { transcriptPath?: string }, event: ActivityEvent, extra: { message?: string; source?: string } = {}) => {
    const session = deps.env.KLYRO_SESSION;
    if (session === undefined || session === "") return;
    try {
      await recordActivity(
        deps.paths.stateDir,
        session,
        { event, ...(input.transcriptPath !== undefined ? { transcriptPath: input.transcriptPath } : {}), ...extra },
        (deps.clock ?? systemClock).now(),
      );
    } catch {
      // The portal then shows the transcript's age alone.
    }
  };

  /**
   * A typed prompt starts a turn, so the session's wait is over; Klyro's own
   * carry-on line is a prompt too. Only `/compact` keeps the wait, and marks
   * that the next Stop ends the compaction's turn. Never fails.
   */
  const promptStartsTurn = async (session: string, prompt: string) => {
    // Only a worker records a wait.
    if (session === "" || deps.env.KLYRO_ROLE !== "worker") return;
    try {
      const lock = waitLock(deps.clock ?? systemClock);
      if (isCompactPrompt(prompt)) await updateWait(deps.paths.stateDir, session, (wait) => ({ ...wait, compactPrompt: true }), lock);
      else await deleteWait(deps.paths.stateDir, session, lock);
    } catch {
      // A wait left behind is answered by the nudge or the stop hook's rule.
    }
  };

  /**
   * SessionStart from a compaction, in a worker whose compact wait covers a
   * turn end: notes when the compaction ran and starts the detached
   * `klyro session resume-wait` that sends its one line. Never fails.
   */
  const compactDone = async () => {
    const session = deps.env.KLYRO_SESSION;
    if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") return;
    try {
      const now = (deps.clock ?? systemClock).now();
      const wait = await updateWait(deps.paths.stateDir, session, (w) => (compactWaitPending(w) ? { ...w, compactedAt: now } : undefined), waitLock(deps.clock ?? systemClock));
      if (wait?.compactedAt !== now) return;
      await resumeWaitLauncher(deps)(session, wait.at);
    } catch {
      // Nothing sends the line: the nudge follows, since compactedAt no longer holds it back.
    }
  };

  hook
    .command("session-start")
    .description("Print the rules and this session's role as SessionStart context")
    .addOption(runtimeOption())
    .action(async (options: { runtime: string }) => {
      const adapter = adapterOf(options.runtime);
      const input = hookEvent(adapter, "session-start", "start", await io.stdin());
      if (input === undefined) return;
      const codex = options.runtime === "codex";
      // It writes the file of Claude Code's Bash tool; Codex's shell is set up by the session's settings file.
      const placeholders = !codex && deps.env.KLYRO_SESSION ? await prepareShell(deps.env, deps.paths.stateDir, async (part) => countingSecrets(part, environmentStore(deps))) : false;
      await note(input, "start", input.source !== undefined ? { source: input.source } : {});
      // Started or cleared, the session no longer has the work its run of API errors was about.
      if ((input.source === "startup" || input.source === "clear") && deps.env.KLYRO_SESSION) {
        await clearFailures(deps.paths.stateDir, deps.env.KLYRO_SESSION);
      }
      if (input.source === "compact") await compactDone();
      const away = await awayMode(deps)
        .state()
        .catch(() => ({ away: false }));
      // `klyro worker secrets` lists broker commands too, which put nothing in the shell.
      const secrets = placeholders || (deps.env.KLYRO_ROLE === "worker" && (await hasBrokerCommand(brokerLookupDeps(deps))));
      const context = await sessionStartContext(deps.env, input.source !== undefined ? { source: input.source } : {}, undefined, { away: away.away, kind: codex ? "codex" : "claude-code", secrets });
      print(adapter.reply("session-start", { kind: "context", text: context }));
    });

  hook
    .command("prompt")
    .description("UserPromptSubmit: note that the owner is here, and end away mode when they type")
    .addOption(runtimeOption())
    .action(async (options: { runtime: string }) => {
      const adapter = adapterOf(options.runtime);
      const input = hookEvent(adapter, "prompt", "prompt", await io.stdin());
      if (input === undefined) return;
      // Any typed message starts a turn, the owner's or one Klyro sent (a manager's answer).
      await note(input, "prompt");
      const prompt = input.text;
      const session = deps.env.KLYRO_SESSION ?? "";
      await promptStartsTurn(session, prompt);
      // A message Klyro typed into the session is not the owner.
      if (prompt.trim() === "" || (await wasSentByKlyro(deps.paths.stateDir, session, prompt))) return;
      const ended = await awayMode(deps).ownerPrompted();
      if (!ended) return;
      print(
        adapter.reply("prompt", {
          kind: "context",
          text: "Klyro: the owner is back, and away mode is off. Before anything else, tell them in a few lines what was decided and what waits for them in the decision inbox.",
        }),
      );
    });

  hook
    .command("ask")
    .description("PreToolUse for a question tool: refused: a worker asks its manager, any other session the decision inbox")
    .addOption(runtimeOption())
    .action(async (options: { runtime: string }) => {
      const adapter = adapterOf(options.runtime);
      const askReason = async () => {
        if (hookEvent(adapter, "ask", "tool-call", await io.stdin()) === undefined) return failsClosed(options.runtime) ? CHECK_FAILED_REASON : undefined;
        return questionReason(deps.env.KLYRO_ROLE, () => awayMode(deps).state());
      };
      // Both adapters read any input as a question, so an unreadable one is refused too.
      const reason = await askReason().catch((error: unknown) => {
        if (!failsClosed(options.runtime)) throw error;
        return CHECK_FAILED_REASON;
      });
      if (reason !== undefined) print(adapter.reply("ask", { kind: "deny", reason }));
    });

  // bin.ts runs these three, stop-failure, status-line and the guards without loading the CLI; registered here too so `klyro hook --help` lists them.
  const activityHooks: ReadonlyArray<readonly [string, string]> = [
    ["notification", "Notification: record that the session shows a prompt or waits for input"],
    ["stop", "Stop: record that the session ended its turn"],
    ["session-end", "SessionEnd: record that Claude Code ended the session"],
  ];
  for (const [name, description] of activityHooks) {
    hook
      .command(name)
      .description(description)
      .addOption(runtimeOption())
      .action(async (options: { runtime: string }) => {
        const clock = deps.clock ?? systemClock;
        const output = await runActivityHook(name, deps.env, await io.stdin(), deps.paths.stateDir, clock, { kind: options.runtime });
        if (output !== "") print(output);
      });
  }

  hook
    .command("stop-failure")
    .description("StopFailure: record that an API error ended the turn, and schedule a retry when one may help")
    .addOption(runtimeOption())
    .action(async (options: { runtime: string }) => {
      await runStopFailureHook(deps.env, await io.stdin(), deps.paths.stateDir, (deps.clock ?? systemClock).now(), carryOnLauncher(deps), { kind: options.runtime });
    });

  hook
    .command("status-line")
    .description("Claude Code's status line: record the weekly usage it reports, then run the owner's own status line")
    .addOption(runtimeOption())
    .action(async (options: { runtime: string }) => {
      await runStatusLine({ env: deps.env, paths: deps.paths, clock: deps.clock ?? systemClock, kind: options.runtime });
    });

  const guardTexts: Readonly<Record<string, string>> = {
    "guard-bash": "Refuse Bash commands a Klyro session must not run",
    "guard-file": "Refuse file tool calls on credentials, Klyro's secrets, or a .env file outside the session's folder",
    "guard-tool": "Refuse every tool call a Klyro session must not make, on a runtime that sends all of them to one hook",
    "guard-helper": "Refuse a helper process's reads outside its session's folder, of credentials, or that cannot be checked",
  };
  for (const name of GUARD_HOOKS) {
    hook
      .command(name)
      .description(guardTexts[name] ?? "")
      .addOption(runtimeOption())
      .action(async (options: { runtime: string }) => {
        const output = await runGuardHook(name, deps.env, await io.stdin(), deps.paths.stateDir, deps.paths.configDir, { kind: options.runtime, away: () => awayMode(deps).state() });
        if (output !== "") print(output);
      });
  }
}

/** How `brief show` and `brief check` say why a brief is not reviewed. */
const REVIEW_DETAIL: Record<BriefReview, string> = {
  current: "",
  missing: "",
  stale: ": it changed after its review",
  untrusted: ": the issue was last edited by someone other than the owner",
};

/** The hook adapter of a runtime kind; throws for one without hooks. */
function adapterOf(kind: string): HookAdapter {
  const adapter = hookAdapter(kind);
  if (adapter === undefined) throw new Error(NO_HOOK_KIND);
  return adapter;
}

/** The event hook `hook` reads from `stdin`, when it is of `kind`; every adapter gives that kind for these hooks. */
function hookEvent<K extends HookEvent["kind"]>(adapter: HookAdapter, hook: string, kind: K, stdin: string): Extract<HookEvent, { kind: K }> | undefined {
  const event = adapter.event(hook, stdin);
  return event?.kind === kind ? (event as Extract<HookEvent, { kind: K }>) : undefined;
}
