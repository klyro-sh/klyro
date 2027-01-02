import { join } from "node:path";
import type { Command } from "commander";
import { runBrokerCommand } from "../broker.js";
import { systemClock } from "../clock.js";
import { withLock } from "../lock.js";
import { repoAccess } from "../codehost/access.js";
import { NotSignedInError, SignInTimeoutError } from "../codehost/codehost.js";
import { codeHostFor } from "../codehost/registry.js";
import { brokerDeps, brokerLookupDeps, clerkStateStore, type ContextDeps, createInbox, createRestore, createSessionService, createTrackService, decisionStore, environmentStore, eventBus, outgoingCheck, secretStore, sessionRegistry, signInCodeHosts, trackRegistry } from "../context.js";
import type { StartedRole } from "../runtimes/choices.js";
import { addTold, readTold, WAIT_TIMEOUT_MAX_MS, WAIT_TIMEOUT_MS, waitBudget, waitForReview, waitingSession, waitOutcomeText, workerOpenPull } from "../sessions/wait-review.js";
import { loadConfig } from "../config.js";
import { isInputBoxLine } from "../sessions/screen-redact.js";
import { runtimeScreenFor } from "../runtimes/index.js";
import { downloadOwnArtifact, savedArtifactIn } from "../sessions/own-artifact.js";
import { openFollowUp } from "../sessions/follow-up.js";
import { needSecret } from "../sessions/need-secret.js";
import { RESTART_COMES } from "../sessions/need-secret-text.js";
import { reportResult } from "../sessions/report.js";
import { workerSecrets, workerSecretsLines } from "../sessions/worker-secrets.js";
import { workerSelf } from "../sessions/worker-self.js";
import { safePrinter } from "./comment-lines.js";
import { issueJson, issueLines } from "./issue-text.js";
import type { Ticket } from "../tickets/model.js";
import { RateLimitedError, TicketNotFoundError } from "../tracker/tracker.js";
import { restoreJson, restoreLines } from "../sessions/restore.js";
import { activityJson, readActivity, recordActivity } from "../sessions/activity.js";
import { type Decision, DECISION_ID, SECRET_ADDED, unactedSecretAnswer } from "../decisions/model.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { carryOnPrompt } from "../sessions/failures.js";
import { readLaunchedWith } from "../sessions/launched-with.js";
import { SessionRegistry } from "../sessions/registry.js";
import { SessionError, SessionService, type SessionView, type StartOptions } from "../sessions/service.js";
import { activityText, type LaunchedWith, launchedText } from "../web/shared.js";
import { guardRepo, openWorktree, ownerGitEnv, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, trustWorktree } from "../sessions/safe-git.js";
import { COMPACT_DONE_LINE, compactWaitPending, readWait, recordWait, sendOnce, WAIT_KINDS, waitedTicket, waitLock, waitTarget, type Wait, type WaitKind } from "../sessions/wait.js";
import type { CommandIo, ErrIo } from "./io.js";
import { uncheckedLine } from "./session-texts.js";
import { isOver, isUnderWay } from "../pipeline/ticket-wait.js";
import { handStartLines, parentTrack, startWorkerByHand } from "../pipeline/actions.js";
import { inSession } from "../owner-only.js";
import { managerCaller } from "../tracks/manager-caller.js";
import { formatTicketRef, parseTicketRef, sameTicket, ticketIdentity, ticketUrl, type TicketRef } from "../refs.js";
import { safeText } from "../text.js";

export interface SessionCommandIo extends ErrIo {
  /** Runs a program attached to this terminal and resolves with its exit code. */
  readonly interactive: (argv: readonly string[]) => Promise<number>;
}

/** `klyro session …`. */
export function registerSessionCommands(program: Command, deps: ContextDeps, io: SessionCommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const service = () => createSessionService(deps);

  const session = program.command("session").description("Start, list, message and stop Klyro's sessions under tmux");

  session
    .command("start <role> <issue>")
    .description("Start a worker for a ticket (in its own git worktree) or a manager for a track")
    .option("--prompt <text>", "the first message, in place of the default")
    .option("--track <issue>", "for a worker: the track its ticket belongs to, so `klyro worker ask` reaches its manager (default: the registered track that is the ticket's parent). In a manager's session only its own track, and only for that track's tickets")
    .action(async (role: string, issue: string, options: { prompt?: string; track?: string }) => {
      if (role !== "manager" && role !== "worker") throw new Error(`role must be manager or worker, not "${role}"; \`klyro triage\` starts the triage session`);
      const ref = parseTicketRef(issue);
      const start = {
        ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
        ...(options.track !== undefined ? { track: parseTicketRef(options.track) } : {}),
      };
      const managerTrack = role === "worker" ? await callingManagersTrack(deps) : undefined;
      if (role === "manager") return (await startManagerLines(deps, ref, start)).forEach(print);
      const runtimeName = await runtimeNameOf(deps, role);
      const hand = await startWorkerByHand(deps, ref, { ...start, ...(managerTrack !== undefined ? { managerTrack } : {}) });
      for (const line of [...handStartLines(ref, hand), ...startedLines(hand.view, runtimeName)]) print(line);
    });

  session
    .command("list")
    .description("List Klyro's sessions and whether each is running")
    .option("--json", "print as JSON")
    .action(async (options: { json?: boolean }) => {
      const svc = await service();
      const views = await Promise.all(
        (await svc.list()).map(async (view) => {
          const launchedWith = await readLaunchedWith(svc.stateDir, view.record.name, (id) => svc.runtimeOf(id));
          return { ...view, ...(launchedWith !== undefined ? { launchedWith } : {}) };
        }),
      );
      // Times as ISO, as the web API sends them.
      if (options.json) return print(JSON.stringify(views.map((v) => (v.activity !== undefined ? { ...v, activity: activityJson(v.activity) } : v)), null, 2));
      if (views.length === 0) return print("No sessions. `klyro session start worker owner/repo#123` starts one.");
      const now = (deps.clock ?? systemClock).now();
      for (const v of views) print(formatView(v, now));
    });

  session
    .command("choose <session> <option>")
    .description("Pick an option of the Claude Code menu a session shows, such as a permission prompt; only while it shows one")
    .action(async (name: string, option: string) => {
      const chosen = await (await service()).choose(name, Number(option));
      print(`Chose option ${option} in ${chosen.record.name}.`);
    });

  session
    .command("send <session> <message...>")
    .description("Type a message into a session and submit it; the session is a name or its issue")
    .action(async (name: string, words: string[]) => {
      const sent = await (await service()).send(name, words.join(" "));
      print(`Sent to ${sent.record.name}.`);
    });

  session
    .command("compact <session>")
    .description("Type /compact into an idle session of your own track; a manager only")
    .action(async (name: string) => {
      const svc = await service();
      await checkCompactCaller(deps, svc, name);
      const done = await svc.compact(name);
      print(`Typed /compact into ${done.record.name}.`);
    });

  session
    .command("carry-on <session> <at>")
    .description("Resume a session whose turn ended on an API error at <at> (epoch ms) once its retry is due; the stop-failure hook starts this")
    .action(async (name: string, at: string) => {
      if (!/^\d+$/.test(at)) throw new InvalidRequest("<at> must be the failure's time in whole milliseconds");
      await carryOn(deps, name, Number(at));
    });

  session
    .command("resume-wait <session> <at>")
    .description("Tell a worker whose compaction is done to carry on, for its compact wait recorded at <at> (epoch ms); the session-start hook starts this")
    .action(async (name: string, at: string) => {
      if (!/^\d+$/.test(at)) throw new InvalidRequest("<at> must be the wait's time in whole milliseconds");
      await resumeWait(deps, name, Number(at));
    });

  session
    .command("peek <session>")
    .description("Print the last lines of a session's screen")
    .option("--lines <n>", "how many lines", "40")
    .action(async (name: string, options: { lines: string }) => {
      const lines = Number(options.lines);
      if (!Number.isInteger(lines) || lines < 1) throw new Error("--lines must be a whole number above 0");
      // The session's own output, read with its styles so dim suggestion text
      // in the input box is left out, then one line on what the box holds.
      // The session's role's runtime reads it, looked up without asking tmux again.
      const svc = await service();
      const screen = await svc.capture(name, lines, { styles: true });
      const shown = (await svc.screenReaderOf(name)).peek(screen).split("\n");
      // Klyro's own last line on the input box is printed whatever the screen holds; any other last line is the session's.
      const last = shown.at(-1);
      const inputBox = isInputBoxLine(last) ? [last] : [];
      if (inputBox.length > 0) shown.pop();
      const cleaned = await outgoingCheck(deps).cleanLines(shown.join("\n"));
      if (cleaned.unread !== undefined) io.err(uncheckedLine("the screen", cleaned.unread));
      io.out(`${[...(shown.length > 0 ? [cleaned.text] : []), ...inputBox].join("\n")}\n`);
    });

  session
    .command("attach <session>")
    .description("Open a session in this terminal; detach with Ctrl-b d")
    .action(async (name: string) => {
      const svc = await service();
      const found = await svc.find(name);
      const code = await io.interactive(svc.attachCommand(found.record.name));
      if (code !== 0) io.fail();
    });

  session
    .command("restore")
    .description("Start again the managers and workers a reboot or a tmux crash ended, each resuming its own conversation; the runner job runs it")
    .option("--dry-run", "show what it would restore; start nothing and take no lock")
    .option("--json", "print as JSON")
    .action(async (options: { dryRun?: boolean; json?: boolean }) => {
      const report = await (await createRestore(deps)).run({ dryRun: options.dryRun === true });
      if (options.json) print(JSON.stringify(restoreJson(report), null, 2));
      else for (const line of restoreLines(report)) print(line);
      if (report.failed.length > 0) io.fail();
    });

  session
    .command("stop <session>")
    .description("End a session; a worker's worktree is removed unless it has uncommitted changes or --keep-worktree")
    .option("--keep-worktree", "keep the worker's worktree and branch for a later start")
    .option("--force", "remove the worktree even with uncommitted changes, which are lost")
    .action(async (name: string, options: { keepWorktree?: boolean; force?: boolean }) => {
      const stopped = await (await service()).stop(name, {
        keepWorktree: options.keepWorktree === true,
        force: options.force === true,
      });
      const kept = stopped.record.worktree !== undefined && options.keepWorktree === true;
      print(`Stopped ${stopped.record.name}.${kept ? ` Its worktree stays at ${stopped.record.worktree?.path}.` : ""}`);
    });
}

/** The name of the role's runtime. Read before a start: a config that fails to load must not make a started session look failed. */
async function runtimeNameOf(deps: ContextDeps, role: StartedRole): Promise<string> {
  return runtimeScreenFor((await loadConfig(deps.paths.configFile)).config, role).runtimeName;
}

const startedLines = ({ record: { name, cwd } }: SessionView, runtimeName: string): string[] => [
  `Started ${name} in ${cwd}.`,
  `Watch it with \`klyro session attach ${name}\`; detach with Ctrl-b d.`,
  `The first session in a repo stops at ${runtimeName}'s folder-trust prompt until you answer it there; \`klyro session list\` shows needs-trust.`,
];

/** Starts the track's manager and gives what the owner is told of it, for `klyro session start manager` and `klyro draft publish`. */
export async function startManagerLines(deps: ContextDeps, track: TicketRef, options: StartOptions = {}): Promise<string[]> {
  const runtimeName = await runtimeNameOf(deps, "manager");
  return startedLines(await (await createSessionService(deps)).startManager(track, options), runtimeName);
}

/**
 * Waits until the retry of the failure at `at` is due, then sends the carry-on
 * prompt. It sends nothing once the session did anything else meanwhile, or
 * when it cannot take a message now (a menu, a trust prompt, gone).
 */
async function carryOn(deps: ContextDeps, name: string, at: number): Promise<void> {
  const clock = deps.clock ?? systemClock;
  const current = async () => {
    const record = await readActivity(deps.paths.stateDir, name);
    if (record?.event !== "stop-failure" || Date.parse(record.at) !== at || record.retryAt === undefined || record.error === undefined) return undefined;
    return { error: record.error, retries: record.retries ?? 0, retryAt: Date.parse(record.retryAt) };
  };
  const scheduled = await current();
  if (scheduled === undefined) return;
  await clock.sleep(Math.max(0, scheduled.retryAt - clock.now()));
  const service = await createSessionService(deps);
  // Read last, right before sending: the owner or the manager may have resumed it.
  const due = await current();
  if (due === undefined) return;
  try {
    await service.send(name, carryOnPrompt(due.error, due.retries));
  } catch (error) {
    // Refused: the session then shows as stalled, and the clerk reports it.
    if (!(error instanceof SessionError)) throw error;
  }
}

/** How long `resume-wait` lets a compaction's own hooks and output settle before it reads the wait again. */
export const RESUME_WAIT_MS = 5_000;

/**
 * Sends the one line that ends a compact wait: the worker's compaction is
 * done. It sends nothing once the wait changed or was answered, a prompt
 * began a turn after the compaction, or the screen cannot be read or shows a
 * typed line. `sentAt` is written before the send, so two runs send once.
 */
async function resumeWait(deps: ContextDeps, name: string, at: number): Promise<void> {
  const clock = deps.clock ?? systemClock;
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(name);
  if (record?.role !== "worker") throw new Refusal(`${name} is not a Klyro worker session`);
  const due = (wait: Wait | undefined): wait is Wait & { compactedAt: number } =>
    compactWaitPending(wait) && wait.at === at && wait.compactedAt !== undefined;
  if (!due(await readWait(deps.paths.stateDir, name))) return;
  await clock.sleep(RESUME_WAIT_MS);
  const wait = await readWait(deps.paths.stateDir, name);
  if (!due(wait)) return;
  // A prompt after the compaction started a turn; the compaction's own transcript writes do not count.
  const activity = await readActivity(deps.paths.stateDir, name).catch(() => undefined);
  if (activity?.event === "prompt" && Date.parse(activity.at) > wait.compactedAt) return;
  const service = await createSessionService(deps);
  const screen = await service.readScreen(name, { styles: true });
  if (screen === undefined || (await service.screenReaderOf(name)).typedText(screen) !== undefined) return;
  try {
    await sendOnce(deps.paths.stateDir, name, at, clock.now(), due, () => service.send(name, COMPACT_DONE_LINE), waitLock(clock));
  } catch (error) {
    // Refused: a later compaction or the nudge tries again.
    if (!(error instanceof SessionError)) throw error;
  }
}

function formatView(v: SessionView & { readonly launchedWith?: LaunchedWith }, now: number): string {
  const state = v.state === "exited" && v.exitCode !== undefined ? `exited ${v.exitCode}` : v.state;
  const doing = v.activity !== undefined && v.state !== "exited" && v.state !== "gone" ? `  (${activityText(activityJson(v.activity), now)})` : "";
  const ended = v.endedReason !== undefined ? `\n  Klyro ended it: ${safeText(v.endedReason)}` : "";
  return `${v.record.name}  ${state}${doing}  ${v.record.role} ${v.record.ref}  since ${v.record.startedAt}\n  ${v.record.cwd}${v.launchedWith !== undefined ? `  ${launchedText(v.launchedWith)}` : ""}${ended}`;
}

export interface WorkerCommandIo extends ErrIo {
  /** Sets the exit code this process ends with. */
  readonly exit: (code: number) => void;
  /** Ends this process soon after a failure, also while a read of the secret store that nobody waits for any more keeps it alive. */
  readonly endSoon: () => void;
}

/** `klyro worker …`: commands only a worker session runs. */
export function registerWorkerCommands(program: Command, deps: ContextDeps, io: WorkerCommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const worker = program.command("worker").description("Commands a Klyro worker session runs");

  worker
    .command("ask <question...>")
    .description("Ask this worker's manager; the question goes to the track's events and the answer comes back as a message")
    .action(async (words: string[]) => {
      const { KLYRO_SESSION: session, KLYRO_ROLE: role, KLYRO_REF: ticket } = deps.env;
      if (role !== "worker" || session === undefined || session === "" || ticket === undefined || ticket === "") {
        throw new Error("`klyro worker ask` runs only inside a Klyro worker session; a manager posts a decision for the owner instead");
      }
      const question = words.join(" ").trim().slice(0, 2000);
      if (question === "") throw new Error("the question is empty");
      const track = await workerTrack(deps, session, ticket);
      const [event] = await eventBus(deps).append(track, [{ type: "worker-question", ticket, session, detail: question }]);
      await recordActivity(deps.paths.stateDir, session, { event: "worker-ask", message: question }, (deps.clock ?? systemClock).now());
      print(
        `Asked the manager of ${formatTicketRef(track)} (event ${event?.id ?? "?"}). Keep working on what does not depend on the answer, or end your turn; the answer arrives as a message in this session.`,
      );
    });

  worker
    .command("push")
    .description("Push this worker's branch to its GitHub repo over HTTPS with gh's sign-in, without repo hooks (run the checks first)")
    .option("--force-with-lease", "after a rebase: replace the remote branch only if it is where you last saw it")
    .action(async (options: { forceWithLease?: boolean }) => {
      print(await workerPush(deps, { ...(options.forceWithLease === true ? { forceWithLease: true } : {}) }));
    });

  worker
    .command("report")
    .description("For a ships: none ticket: post the result file as a result comment and move the ticket to review")
    .requiredOption("--file <file>", "the result: the plain name of a file in the top folder of this worker's worktree (run from there)")
    .action(async (options: { file: string }) => {
      print(
        await reportResult(
          { env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}), tracks: () => createTrackService(deps) },
          options.file,
        ),
      );
    });

  worker
    .command("issue [ticket]")
    .description("Print a ticket's title, body without its brief, and all its comments; this worker's own ticket when none is named (run from the worktree's top folder)")
    .option("--json", "print them as JSON")
    .allowExcessArguments(false)
    .action(async (text: string | undefined, options: { json?: boolean }) => {
      const self = await workerSelf({ env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}) }, "klyro worker issue");
      const ref = text === undefined ? self.ref : parseTicketRef(text);
      const issue = await (await createTrackService(deps)).readConversation(ref);
      const safe = safePrinter(io);
      if (options.json === true) return safe.printJson(issueJson(ref, issue));
      for (const line of issueLines(ref, issue)) safe.print(line);
    });

  worker
    .command("secrets")
    .description("List the secrets this worker's commands can use, each with its variable, placeholder, header and hosts, never a value, and the broker commands it can run, each with its arguments (run from the worktree's top folder)")
    .option("--json", "print them as JSON")
    .allowExcessArguments(false)
    .action(async (options: { json?: boolean }) => {
      const self = await workerSelf({ env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}) }, "klyro worker secrets");
      const found = await workerSecrets(brokerLookupDeps(deps), self);
      const safe = safePrinter(io);
      if (options.json === true) return safe.printJson(found);
      for (const line of workerSecretsLines(found)) safe.print(line);
    });

  worker
    .command("need-secret <name>")
    .description("Ask the owner, in the decision inbox, for a secret this worker lacks at a host; it gives nothing by itself, and nobody ever sends the value (run from the worktree's top folder)")
    .requiredOption("--host <host>", "the one exact host the secret is for, such as api.example.com")
    .requiredOption("--why <text>", "why the ticket needs it, on one line of up to 300 characters")
    .allowExcessArguments(false)
    .action(async (name: string, options: { host: string; why: string }) => {
      const self = await workerSelf({ env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}) }, "klyro worker need-secret");
      const lines = await needSecret(
        {
          stateDir: deps.paths.stateDir,
          clock: deps.clock ?? systemClock,
          session: self.session,
          ticket: self.ref,
          track: () => workerTrack(deps, self.session, formatTicketRef(self.ref)),
          environments: environmentStore(deps),
          store: secretStore(deps),
          inbox: async () => (await createInbox(deps)).inbox,
          events: eventBus(deps),
          network: async () => (await loadConfig(deps.paths.configFile)).config.sessions.network,
        },
        { secret: name, host: options.host, why: options.why },
      );
      for (const line of lines) print(line);
    });

  worker
    .command("run <name> [arguments...]")
    .description("Run a broker command of this worker's environment outside the sandbox: a program the owner signed, with a stored secret in its environment. The arguments fill the places the owner left (run from the worktree's top folder)")
    // An argument that starts with a hyphen reaches the check of its place, which refuses it without repeating it.
    .allowUnknownOption()
    .action(async (name: string, given: string[]) => {
      const { code, stdout, stderr } = await runBrokerCommand(brokerDeps(deps), name, given).catch((error: unknown) => {
        io.endSoon();
        throw error;
      });
      io.out(stdout);
      io.err(stderr);
      if (code === 0) return;
      io.err(`${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}klyro: ${name} ended with exit code ${code}\n`);
      io.exit(code);
    });

  worker
    .command("follow-up")
    .description("Open an issue for work this worker leaves out, in its own ticket's repo and tracker, on no track; the same command run again opens no second one")
    .requiredOption("--title <text>", "the issue's title, one plain line")
    .requiredOption("--body-file <file>", "the issue's text: the plain name of a file in the top folder of this worker's worktree (run from there)")
    .allowExcessArguments(false)
    .action(async (options: { title: string; bodyFile: string }) => {
      print(
        await openFollowUp(
          { env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}), clock: deps.clock ?? systemClock, tracks: () => createTrackService(deps) },
          options,
        ),
      );
    });

  worker
    .command("artifact <run> <name>")
    .description("Save an artifact of a CI run on your own PR's head as one zip file in the top folder of this worker's worktree (run from there); it is never unpacked")
    .allowExcessArguments(false)
    .action(async (run: string, name: string) => {
      print(
        await downloadOwnArtifact(
          { env: deps.env, stateDir: deps.paths.stateDir, ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}), host: async (ticket) => codeHostFor(await signInCodeHosts(deps), ticket) },
          { run, name },
        ),
      );
    });

  worker
    .command("wait-review")
    .description("Wait, in code, for the review of this worker's PR head and its checks; run it as a background shell after a push or a review request")
    .option("--timeout <minutes>", `give up after this many minutes (1 to ${WAIT_TIMEOUT_MAX_MS / 60_000})`, String(WAIT_TIMEOUT_MS / 60_000))
    .option("--after-request", "the wait follows a review request with nothing to push: a change request older than your newest comment on the PR does not end it")
    .action(async (options: { timeout: string; afterRequest?: boolean }) => {
      const minutes = Number(options.timeout);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes * 60_000 > WAIT_TIMEOUT_MAX_MS) {
        throw new InvalidRequest(`--timeout takes whole minutes from 1 to ${WAIT_TIMEOUT_MAX_MS / 60_000}`);
      }
      const session = waitingSession(deps.env);
      // GitHub-only until a repo can name its code host (klyro-sh/klyro#161): the ticket is read from the session record inside workerOpenPull.
      const host = (await signInCodeHosts(deps)).github;
      const pr = await workerOpenPull({ env: deps.env, stateDir: deps.paths.stateDir, cacheDir: deps.paths.cacheDir, ...(deps.clock !== undefined ? { clock: deps.clock } : {}) }, host);
      const clock = deps.clock ?? systemClock;
      const { config } = await loadConfig(deps.paths.configFile);
      const budget = waitBudget(deps.paths.stateDir, clock, config.github.budgetGuardPercent, (line) => process.stderr.write(line));
      const told = await readTold(deps.paths.stateDir, session).catch(() => new Set<string>());
      const outcome = await waitForReview({ read: () => host.readReview(pr), clock, timeoutMs: minutes * 60_000, budget, told, afterRequest: options.afterRequest === true });
      // Best effort: a review not marked as told wakes the next wait on the same head once more, nothing worse.
      if (outcome.kind === "reviewed") await addTold(deps.paths.stateDir, session, outcome.fresh, clock).catch(() => undefined);
      const text = waitOutcomeText(pr, outcome);
      // A timeout exits non-zero, so the worker can tell it from a review that landed.
      if (outcome.kind === "timeout") throw new Refusal(text);
      print(text);
    });

  worker
    .command("waiting <on> [target]")
    .description("Record what you wait on before ending your turn: ci, review, compact, ticket <owner/repo#n> for another ticket to be done, or decision <id> for the owner to answer it; Klyro tells you when to carry on (push first)")
    .action(async (on: string, target: string | undefined) => {
      const recorded = await recordWorkerWait(deps, on, target);
      print(`Recorded: you wait on ${waitTarget(recorded)}. End your turn now; Klyro tells you when to carry on.`);
    });

  worker
    .command("fetch")
    .description("Fetch origin's branches over HTTPS with gh's sign-in; then rebase as its own command")
    .action(async () => {
      print(await workerFetch(deps));
    });
}

/**
 * Git options for the one unsandboxed git call: no repo hooks (a worker can
 * write `.husky/`), no fsmonitor program, HTTPS only, and gh's credentials.
 */
const SAFE_GIT = [
  ...SAFE_GIT_CONFIG,
  ...SAFE_GIT_NETWORK,
  ...repoAccess.github.gitCredentials,
];

/**
 * The track of the manager whose session starts a worker, or undefined for the
 * owner, outside every session. Any other session is refused.
 */
async function callingManagersTrack(deps: ContextDeps): Promise<TicketRef | undefined> {
  if (!inSession(deps.env)) return undefined;
  const caller = await managerCaller(await sessionRegistry(deps.paths).list(), deps.env.KLYRO_SESSION ?? "", deps.cwd ?? process.cwd());
  if (caller.kind !== "manager") throw new Refusal("only the owner or a track's manager starts a worker, the manager from its own folder; no worker was started");
  return parseTicketRef(caller.manager.ref);
}

/**
 * `klyro session compact` runs only inside a Klyro manager session, on a
 * manager or worker of that manager's own track.
 */
async function checkCompactCaller(deps: Pick<ContextDeps, "env" | "paths">, svc: { find(nameOrRef: string): Promise<SessionView> }, target: string): Promise<void> {
  const caller = deps.env.KLYRO_SESSION;
  const refused = "`klyro session compact` runs only inside a Klyro manager session";
  if (deps.env.KLYRO_ROLE !== "manager" || caller === undefined || caller === "") throw new Refusal(refused);
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(caller);
  if (record === undefined || record.role !== "manager") throw new Refusal(refused);
  const view = await svc.find(target);
  const targetTrack = view.record.role === "manager" ? view.record.ref : view.record.role === "worker" ? view.record.track : undefined;
  if (targetTrack === undefined || !sameTicket(parseTicketRef(targetTrack), parseTicketRef(record.ref))) {
    throw new Refusal(`${view.record.name} is not a session of your track`);
  }
}

/**
 * `klyro worker waiting <on>`: records the wait for the worker session the
 * environment names, which must have a worker record. For ci and review it
 * keeps the worktree's HEAD, read through Klyro's checked git; for ticket, the
 * other ticket, which the clerk must follow; for decision, an open decision of
 * the worker's own track.
 */
async function recordWorkerWait(deps: ContextDeps, on: string, target?: string): Promise<Wait> {
  const refused = "`klyro worker waiting` runs only inside a Klyro worker session";
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") throw new Refusal(refused);
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(session);
  if (record?.role !== "worker") throw new Refusal(refused);
  if (!(WAIT_KINDS as readonly string[]).includes(on)) throw new InvalidRequest(`<on> is ci, review, compact, ticket or decision, not "${on.slice(0, 40)}"`);
  const kind = on as WaitKind;
  const clock = deps.clock ?? systemClock;
  const now = clock.now();
  if (kind === "ticket") {
    // Before the lock: it may read the tracker, and another worker waits only WAIT_LOCK_MS for the lock.
    const other = await checkWaitedTicket(deps, record.ref, target);
    // One lock for every worker's ticket wait, over the check and the write, so two workers cannot each miss the other's.
    return withLock(join(deps.paths.stateDir, "ticket-waits.lock"), waitLock(clock), async () => {
      await refuseWaitLoop(deps, record.ref, other);
      return recordWait(deps.paths.stateDir, session, { on: kind, at: now, ticket: other }, waitLock(clock));
    });
  }
  if (kind === "decision") {
    const decision = await checkWaitedDecision(deps, session, record.ref, target);
    return recordWait(deps.paths.stateDir, session, { on: kind, at: now, decision }, waitLock(clock));
  }
  if (target !== undefined) throw new InvalidRequest(`only \`klyro worker waiting ticket\` takes a ticket, and \`decision\` a decision id, not \`${kind}\``);
  if (kind === "compact") return recordWait(deps.paths.stateDir, session, { on: kind, at: now }, waitLock(clock));
  const head = record.worktree !== undefined ? await worktreeHead(deps, record.worktree) : undefined;
  if (head === undefined) throw new Refusal("could not read your worktree's HEAD; nothing was recorded");
  return recordWait(deps.paths.stateDir, session, { on: kind, at: now, head }, waitLock(clock));
}

/** How many ticket waits in a row are followed to find one that leads back to the worker that asks. */
const WAIT_CHAIN_MAX = 50;

/**
 * The ticket a worker may sleep on, as text. It must be another ticket that
 * the clerk follows, that is under way and not over, or nothing would ever
 * wake the worker. The clerk's record of it can be a run old, and the runner
 * claims tickets in between, so a ticket it does not have under way is read
 * once from the tracker, and that decides.
 */
async function checkWaitedTicket(deps: ContextDeps, own: string, text: string | undefined): Promise<string> {
  if (text === undefined) throw new InvalidRequest("name the ticket you wait for: `klyro worker waiting ticket <owner/repo#n>`");
  const other = parseTicketRef(text);
  const name = formatTicketRef(other);
  if (sameTicket(other, parseTicketRef(own))) throw new Refusal(`${name} is your own ticket; nothing was recorded`);
  const known = (await clerkStateStore(deps).read()).tickets[name.toLowerCase()];
  if (known !== undefined && isUnderWay(known)) return name;
  const { ticket, followed } = await readWaited(deps, other);
  if (!followed) throw new Refusal(`${name} is not a ticket of any track here, so Klyro could not wake you; ask your manager with \`klyro worker ask\``);
  if (isOver(ticket)) throw new Refusal(`${name} is already done or closed; carry on with your ticket's next step`);
  if (!isUnderWay(ticket)) throw new Refusal(`${name} is ${ticket.status}: no one works on it yet, so it may wait on yours; ask your manager with \`klyro worker ask\``);
  return name;
}

/** Why a tracker could not be read, in fixed words that hold none of its own text; undefined for an error that is not the tracker's. */
function readFailure(error: unknown): string | undefined {
  if (error instanceof TicketNotFoundError) return "it was not found";
  if (error instanceof RateLimitedError) return "the tracker is rate limited";
  if (error instanceof NotSignedInError || error instanceof SignInTimeoutError) return "Klyro is not signed in to the tracker";
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return `the tracker answered HTTP ${status}`;
  // What fetch throws when it gets no answer: a TypeError with the network's error as its cause, or a timeout.
  if (error instanceof Error && ((error instanceof TypeError && error.cause !== undefined) || error.name === "TimeoutError" || error.name === "AbortError")) return "the tracker could not be reached";
  return undefined;
}

/** A ticket as its tracker has it now, and whether it is on a track that runs here, which is what the clerk follows. */
async function readWaited(deps: ContextDeps, ref: TicketRef): Promise<{ ticket: Ticket; followed: boolean }> {
  const service = await createTrackService(deps);
  const { ticket, parent } = await service.readTicket(ref).catch((error: unknown) => {
    const why = readFailure(error);
    if (why === undefined) {
      // Not a failure of the tracker, so trying again does not help. Its text may be the tracker's, so only its kind is named.
      const kind = error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "error";
      throw new Error(`Klyro failed on ${formatTicketRef(ref)} with an unexpected ${kind}; nothing was recorded. Log it with \`klyro friction add\`, and ask your manager with \`klyro worker ask\``, { cause: error });
    }
    throw new Refusal(`${formatTicketRef(ref)} is not under way as Klyro last saw it, and it could not be read now (${why}); nothing was recorded. Try again, or ask your manager with \`klyro worker ask\``);
  });
  return { ticket, followed: parent !== undefined && (await trackRegistry(deps.paths).get(parent)) !== undefined };
}

/** Refuses a wait on a ticket whose worker waits on this one, itself or through others. */
async function refuseWaitLoop(deps: Pick<ContextDeps, "paths">, own: string, name: string): Promise<void> {
  let next: string | undefined = name;
  for (let i = 0; next !== undefined && i < WAIT_CHAIN_MAX; i++) {
    const ref: TicketRef = parseTicketRef(next);
    if (sameTicket(ref, parseTicketRef(own))) throw new Refusal(`${name}'s worker waits on your ticket, itself or through others; ask your manager with \`klyro worker ask\` which goes first`);
    next = waitedTicket(await readWait(deps.paths.stateDir, SessionService.nameFor("worker", ref)));
  }
}

/**
 * The id of the decision a worker may sleep on: one of its own track that is
 * still open, or nothing would wake it. A worker may not read the decisions, so
 * one of another track, one that is not there and one that cannot be read get
 * the same refusal, which tells nothing about it.
 */
async function checkWaitedDecision(deps: ContextDeps, session: string, own: string, id: string | undefined): Promise<string> {
  if (id === undefined) throw new InvalidRequest("name the decision you wait for: `klyro worker waiting decision <id>`; your manager has the id, so ask with `klyro worker ask` when it did not name one");
  const track = await workerTrack(deps, session, own);
  const found = await ownDecision(deps, id, track);
  if (found === undefined) {
    throw new Refusal("that is not the id of a decision of your track, so Klyro could not wake you; ask your manager for the id with `klyro worker ask`");
  }
  if (unactedSecretAnswer(found)) throw new Refusal(`the owner added the secret that ${id} asks for. ${RESTART_COMES}`);
  if (found.posted.secretRequest !== undefined && found.acted?.chosen === SECRET_ADDED) throw new Refusal(`the owner added the secret that ${id} asks for; run \`klyro worker secrets\` to see how to use it`);
  if (found.status !== "open") throw new Refusal(`${id} is already ${found.status}; ask your manager with \`klyro worker ask\` what follows for your ticket`);
  return id;
}

/** The decision, when its id has the right form, it can be read and it is of `track`. */
async function ownDecision(deps: ContextDeps, id: string, track: TicketRef): Promise<Decision | undefined> {
  if (!DECISION_ID.test(id)) return undefined;
  try {
    const found = await decisionStore(deps).get(id);
    return sameTicket(parseTicketRef(found.posted.track), track) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** The commit a worker's worktree is on, read with Klyro's checked git; undefined when it cannot be read. */
async function worktreeHead(deps: Pick<ContextDeps, "run">, worktree: { readonly repoDir: string; readonly path: string }): Promise<string | undefined> {
  try {
    const opened = await openWorktree(deps.run, worktree.repoDir, worktree.path);
    if ("problem" in opened) return undefined;
    const result = await opened.git(["rev-parse", "--verify", "HEAD^{commit}"]);
    const head = result.stdout.trim();
    return result.code === 0 && /^[0-9a-f]{40}$/.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

type WorkerGitDeps = Pick<ContextDeps, "env" | "run" | "paths">;

/**
 * Checks this is a worker on a ticket branch whose origin is a github.com
 * repo, and returns what an unsandboxed git call needs: the branch, the
 * repo's HTTPS URL (from origin, never from the model), and an environment
 * without GIT_* variables (GIT_SSH_COMMAND and friends run programs).
 *
 * The worktree comes from the session's record, never the working folder,
 * and its `.git` file (which the sandboxed worker can rewrite to point at a
 * repo of its own) is checked against Klyro's clone, never followed. Every
 * call names the clone's git folder and the worktree, and checks the clone
 * again just before it runs.
 */
async function workerGit(deps: WorkerGitDeps) {
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Error("`klyro worker push` and `fetch` run only inside a Klyro worker session");
  }
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(session);
  const worktree = record?.role === "worker" ? record.worktree : undefined;
  if (worktree === undefined) throw new Error(`Klyro has no worktree on record for ${session}`);
  const trusted = await trustWorktree(deps.run, worktree.repoDir, worktree.path);
  if (typeof trusted === "string") throw new Error(`Klyro runs no git in ${worktree.path}: ${trusted}`);
  const env = ownerGitEnv({ ...process.env, ...deps.env });
  const raw = async (args: readonly string[], timeoutMs = 30_000) => {
    const guard = await guardRepo(deps.run, worktree.repoDir, trusted.admin);
    if ("problem" in guard) throw new Error(`Klyro's clone cannot be trusted: ${guard.problem}`);
    return deps.run("git", [`--git-dir=${trusted.admin}`, `--work-tree=${worktree.path}`, ...SAFE_GIT, ...guard.args, ...args], {
      cwd: worktree.path,
      env,
      timeoutMs,
    });
  };
  const git = async (args: readonly string[]) => {
    const result = await raw(args);
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout.trim();
  };
  const origin = await git(["remote", "get-url", "origin"]);
  const url = repoAccess.github.originUrl(origin);
  return { raw, git, url };
}

/**
 * `klyro worker push`: the worker's current branch to its GitHub repo over
 * HTTPS with gh's credentials. It is the only way a worker pushes: it runs
 * outside the sandbox (an excluded `klyro worker` command) with no repo
 * hooks, so run the repo's pre-push checks first as their own (sandboxed)
 * command. It never force-pushes (only `--force-with-lease`), never pushes
 * the default branch or a detached head, and pushes only to origin's repo.
 * It refuses commits that add what `klyro worker artifact` saved.
 */
export async function workerPush(deps: WorkerGitDeps, options: { forceWithLease?: boolean }): Promise<string> {
  const { raw, git, url } = await workerGit(deps);
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "HEAD" || branch === "") throw new Error("HEAD is detached; check out your ticket's branch first");
  const head = await raw(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const defaultBranch = head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "";
  if (["main", "master", defaultBranch].includes(branch)) throw new Error(`${branch} is the default branch; push your ticket's own branch and open a PR`);
  await refuseSavedArtifacts(git, branch);
  const lease = options.forceWithLease === true ? [`--force-with-lease=refs/heads/${branch}:refs/remotes/origin/${branch}`] : [];
  const result = await raw(["push", "--no-verify", ...lease, url, `refs/heads/${branch}:refs/heads/${branch}`], 10 * 60_000);
  if (result.code !== 0) throw new Error(`the push of ${branch} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  // The push named a URL, not origin, so move origin/<branch> by hand; a later lease compares with it.
  await raw(["update-ref", `refs/remotes/origin/${branch}`, `refs/heads/${branch}`]);
  return `Pushed ${branch} to ${url}.${result.stderr.trim() !== "" ? `\n${result.stderr.trim()}` : ""}`;
}

/**
 * Refuses a push of commits, new to origin, that add a file `klyro worker
 * artifact` saved or one unpacked from it. Every new commit is read, not only
 * the last: a file a later commit deletes would still be pushed. `-c` lists
 * what a merge commit adds itself, not what came in from a parent, and
 * `--full-history` keeps a merged side branch that added and deleted one.
 */
async function refuseSavedArtifacts(git: (args: readonly string[]) => Promise<string>, branch: string): Promise<void> {
  const added = await git(["log", "-z", "--format=", "--name-only", "--no-renames", "--full-history", "-c", "--diff-filter=A", `refs/heads/${branch}`, "--not", "--remotes=origin", "--", ":(top)artifact-*"]);
  const saved = [...new Set(added.split(/[\0\n]/).map(savedArtifactIn).filter((name) => name !== undefined))];
  if (saved.length === 0) return;
  throw new Refusal(`nothing was pushed: a commit on ${branch} adds ${saved.join(", ")}, which klyro worker artifact saved; take it out of every commit that is not pushed yet, delete it, then push again`);
}

/**
 * `klyro worker fetch`: origin's branches into `origin/*` over HTTPS with
 * gh's credentials, which a sandboxed `git fetch` cannot read for a private
 * repo. No hooks, no submodules, no tags. Rebase afterwards as its own
 * sandboxed command. A clone that a `git fetch --depth` in some worktree
 * made shallow gets its full history back (`--unshallow`): without it
 * `git merge-base` and `klyro prove` find no merge base.
 */
export async function workerFetch(deps: WorkerGitDeps): Promise<string> {
  const { raw, url } = await workerGit(deps);
  const shallow = (await raw(["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
  const result = await raw(["fetch", "--no-tags", "--no-recurse-submodules", "--prune", ...(shallow ? ["--unshallow"] : []), url, "+refs/heads/*:refs/remotes/origin/*"], 10 * 60_000);
  if (result.code !== 0) throw new Error(`the fetch from ${url} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return shallow ? `Fetched ${url} into origin/*, with the full history: the clone was shallow.` : `Fetched ${url} into origin/*.`;
}

/**
 * The track a worker's ticket belongs to: from the environment or the session
 * record the runner wrote, else the track whose events name the ticket, else
 * the registered track that is the ticket's parent issue.
 */
async function workerTrack(deps: ContextDeps, session: string, ticket: string): Promise<TicketRef> {
  const record = await new SessionRegistry(join(deps.paths.stateDir, "sessions.json")).get(session).catch(() => undefined);
  const named = deps.env.KLYRO_TRACK ?? record?.track;
  if (named !== undefined && named !== "") return parseTicketRef(named);
  const wanted = ticketIdentity(parseTicketRef(ticket));
  const bus = eventBus(deps);
  for (const entry of await trackRegistry(deps.paths).list()) {
    const events = await bus.read(entry.ref).catch(() => []);
    if (events.some((e) => e.ticket?.toLowerCase() === wanted)) return entry.ref;
  }
  // A worker started by hand on a ticket whose track has no event about it yet: its parent issue on GitHub.
  let why = "";
  try {
    const parent = await parentTrack(deps, parseTicketRef(ticket));
    if (parent !== undefined) return parent;
  } catch (error) {
    why = ` (its parent issue could not be read: ${(error as Error).message})`;
  }
  throw new Error(`no track here names ${ticket}${why}; ask the owner to start this worker through the runner`);
}
