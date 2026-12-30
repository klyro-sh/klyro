import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { RemoteAccess, REBIND_EVERY_MS } from "../remote/access.js";
import { Tailscale } from "../remote/tailscale.js";
import { McpHttp } from "../web/mcp.js";
import { startRemoteServer } from "../web/remote.js";
import { mcpWriteServices } from "./mcp.js";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { activityLog, askAgainDeps, type ContextDeps, createInbox, draftsService, identityCodes, identityStore, createWebViews, enrollmentStore, environmentsService, eventBus, feedWatch, mcpServices, openSessions, pushNotifier, pushQueue, releaseNotNowAction, rolesSource, runtimeSignIns, sbomPages, serveRecordStore, sessionTerminals, settingsService, signInConfig, trackRegistry, updatesService } from "../context.js";
import { LiveFeed } from "../web/feed.js";
import { decidesWithoutAsking, type DecisionView, RecordFailedError } from "../decisions/inbox.js";
import { DecisionNotFoundError, type DecisionStore } from "../decisions/store.js";
import { notAskedLine, RECORD_FAILED_LINE } from "../gates.js";
import { formatTicketRef, parseTicketRef, sameTicket } from "../refs.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { launchRecordSchema } from "../sessions/launch-record.js";
import { launchRecordFile } from "../sessions/service.js";
import { unmarkedCommandFields, unmarkedCommandWarning } from "../decisions/unmarked-commands.js";
import { DECISION_WAIT_MINUTES, isClerkCloseQuestion, isClerkFindingQuestion, isSectionQuestion, isTriageQuestion, isTrustDecision, optionLabel } from "../decisions/model.js";
import { startInboxServer, TRUST_ONLY_CLERK, withdraw } from "../web/server.js";
import { awayControl, portalActions, ticketPriority } from "../web/actions.js";
import { clerkAfterMergeAnswer } from "../web/merge-answer.js";
import { clerkOnce, parentTrack } from "../pipeline/actions.js";
import type { BriefIo } from "./briefs.js";
import { type ErrIo, errLine } from "./io.js";
import { createAdminService } from "./admin.js";
import { checkSessionText } from "./session-texts.js";
import { ASK_AGAIN_MANAGER_ONLY, ASK_FINDING_MANAGER_ONLY, DECISION_ANSWER_OWNER_ONLY, inSession, MANAGER_NOT_CONFIRMED, refuseInSession } from "../owner-only.js";
import { askAgain, askFinding } from "../pipeline/ask-again.js";
import { checkedFindingId } from "../pipeline/finding-reply.js";
import { MAX_ASK_AGAIN_REASON } from "../pipeline/held-findings.js";
import { allFailed, type FailedSteps, IdentityRemovalError, remainsOfPasskey, removedLines } from "../identity/removal.js";
import { Refusal } from "../refusal.js";

export interface DecisionIo extends BriefIo, ErrIo {
  /** Keeps `klyro inbox serve` running until the process is stopped; tests resolve it at once. */
  readonly untilStopped?: () => Promise<void>;
}

/** Whether Klyro's launch record of this session confirms its name, its role, and its config and state folders. Any doubt means no; it never throws. */
async function launchConfirmed(deps: Pick<ContextDeps, "env" | "paths">): Promise<boolean> {
  try {
    const { KLYRO_ROLE: role, KLYRO_SESSION: session } = deps.env;
    if (role === undefined || session === undefined || !SAFE_NAME.test(session)) return false;

    const { configDir, stateDir } = deps.paths;
    const launched = launchRecordSchema.parse(JSON.parse(await readFile(launchRecordFile(stateDir, session), "utf8"))).env;
    const own = { KLYRO_SESSION: session, KLYRO_ROLE: role, KLYRO_CONFIG_DIR: configDir, KLYRO_STATE_DIR: stateDir };
    return Object.entries(own).every(([name, value]) => launched[name] === value);
  } catch {
    return false;
  }
}

/**
 * What this process is to `track`; it never throws, and only `manager` allows
 * anything:
 * - `manager`: the manager session Klyro started for it, and it is registered;
 * - `unregistered`: that session, but the track is not registered, or the registry cannot be read;
 * - `unconfirmed`: it says it is that session, but its launch record does not confirm it;
 * - `other`: any other session.
 */
async function standingOn(deps: Pick<ContextDeps, "env" | "paths">, track: string): Promise<"manager" | "unregistered" | "unconfirmed" | "other"> {
  try {
    const { KLYRO_ROLE: role, KLYRO_REF: ref } = deps.env;
    if (role !== "manager" || ref === undefined || !sameTicket(parseTicketRef(track), parseTicketRef(ref))) return "other";
  } catch {
    return "other";
  }
  if (!(await launchConfirmed(deps))) return "unconfirmed";
  try {
    const managed = parseTicketRef(track);
    return (await trackRegistry(deps.paths).list()).some((entry) => sameTicket(entry.ref, managed)) ? "manager" : "unregistered";
  } catch {
    return "unregistered";
  }
}

/**
 * Whether this process is the manager session Klyro started for `track`, a
 * registered one, on the config and state folders Klyro started it with. Any
 * doubt means no; it never throws. It is for cooperative sessions (SPEC "Gates").
 */
async function managesTrack(deps: Pick<ContextDeps, "env" | "paths">, track: string): Promise<boolean> {
  return (await standingOn(deps, track)) === "manager";
}

/** Refuses a session that is not the confirmed manager of `track`, with `reason`. Outside every session it is the owner. */
async function refuseUnlessManages(deps: Pick<ContextDeps, "env" | "paths">, track: string, reason: string): Promise<void> {
  if (!inSession(deps.env)) return;
  const standing = await standingOn(deps, track);
  if (standing !== "manager") throw new Refusal(standing === "unconfirmed" ? `${reason} ${MANAGER_NOT_CONFIRMED}` : reason);
}

/**
 * Whether this process may decide `input` itself, once a gate covers it:
 * it is the manager of the decision's own track (`managesTrack`), it posts
 * under its own name, and nothing was ever posted under the decision's id.
 * Any doubt means no, and the owner is asked; it never throws.
 */
export async function decidePathAllowed(deps: Pick<ContextDeps, "env" | "paths">, store: Pick<DecisionStore, "get">, input: unknown): Promise<boolean> {
  try {
    const { id, track, session: poster } = input as Record<string, unknown>;
    if (typeof id !== "string" || typeof track !== "string" || poster !== deps.env.KLYRO_SESSION) return false;
    if (!(await managesTrack(deps, track))) return false;
    return await store.get(id).then(
      () => false,
      (error: unknown) => error instanceof DecisionNotFoundError,
    );
  } catch {
    return false;
  }
}

/** `klyro decision …`, `klyro inbox …` and `klyro passkey …`. */
export function registerDecisionCommands(program: Command, deps: ContextDeps, io: DecisionIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const inbox = async () => (await createInbox(deps)).inbox;

  const decision = program.command("decision").description("Ask the owner in the decision inbox, and read the answers");

  decision
    .command("post")
    .description("Post a decision from a JSON file (see the klyro:decision-brief skill); prints its id, or `Not asked:` when a gate the owner set lets the track's manager decide it; warns when a command for the owner seems to be unmarked")
    .requiredOption("--file <path>", "the decision as JSON; - reads standard input")
    .action(async (options: { file: string }) => {
      const text = options.file === "-" ? await io.stdin() : await readFile(options.file, "utf8");
      let input: unknown;
      try {
        input = JSON.parse(text);
      } catch {
        // The parser's message can quote the text, and so a stored secret in it.
        throw new Error("the decision is not JSON");
      }
      await checkSessionText(deps, io.err, input);
      const { inbox: box, config } = await createInbox(deps);
      const askFirst = decidesWithoutAsking(input, config.gates);
      if (askFirst !== undefined && (await decidePathAllowed(deps, box.store, input))) {
        try {
          const { recommended } = await box.recordDecided(input, askFirst, deps.env.KLYRO_SESSION ?? "");
          return print(notAskedLine(askFirst, recommended));
        } catch (error) {
          if (!(error instanceof RecordFailedError)) throw error;
          io.err(`${RECORD_FAILED_LINE}\n`);
        }
      }
      const { decision: posted, created } = await box.post(input);
      print(posted.posted.id);
      print(created ? `Posted. The owner answers at http://localhost:${config.inbox.port}/inbox` : "Already posted with this content; nothing changed.");
      const pick = posted.blindPick;
      if (pick?.state === "done") {
        print(`Second, blind pick: ${pick.picked} (${pick.picked === posted.posted.recommended ? "agrees" : "disagrees"}): ${pick.reason}`);
      } else if (pick?.state === "failed") {
        print(`The second, blind pick failed: ${pick.error}`);
      }
      print(`Wait for the answer in the background with \`klyro decision wait ${posted.posted.id}\`.`);
      // The names are read now: src/cli.ts registers more commands after these.
      const unmarked = unmarkedCommandFields(posted.posted, new Set(program.commands.map((command) => command.name())));
      if (unmarked.length > 0) io.err(`${unmarkedCommandWarning(unmarked)}\n`);
    });

  decision
    .command("show <id>")
    .description("Print a decision and its answer")
    .option("--json", "print it as JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const view = await (await inbox()).view(id);
      print(options.json ? JSON.stringify(view, null, 2) : formatDecision(view));
    });

  decision
    .command("list")
    .description("List open decisions and answers not acted on yet")
    .option("--all", "include acted-on and withdrawn ones")
    .option("--track <track>", "only this track's")
    .action(async (options: { all?: boolean; track?: string }) => {
      const box = await inbox();
      const all = await box.store.list(options.track !== undefined ? { track: options.track } : {});
      const shown = options.all ? all : all.filter((d) => d.status === "open" || (d.status === "answered" && d.acted === undefined));
      if (shown.length === 0) return print("No decisions.");
      for (const d of shown) {
        const state = d.status === "answered" ? `answered ${d.answer?.chosen ?? ""}${d.acted ? ", acted on" : ""}` : d.status;
        print(`${d.posted.id}  [${state}]  ${d.posted.question}`);
      }
    });

  decision
    .command("wait <id>")
    .description("Block until the owner answers; exits 1 if the time runs out or the decision was withdrawn")
    .option("--timeout-minutes <n>", "give up after this long", String(DECISION_WAIT_MINUTES))
    .action(async (id: string, options: { timeoutMinutes: string }) => {
      const minutes = Number(options.timeoutMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--timeout-minutes must be a positive number");
      const box = await inbox();
      const waited = await box.store.wait(id, minutes * 60_000);
      const view = await box.viewOf(waited);
      print(formatDecision(view));
      if (!view.settled) io.fail();
    });

  decision
    .command("answer <id> <option>")
    .description("Answer from the terminal (owner only); an answer that needs a passkey is refused here")
    .option("--note <text>", "a note for the asker")
    .action(async (id: string, option: string, options: { note?: string }) => {
      refuseInSession(deps.env, DECISION_ANSWER_OWNER_ONLY);
      const { view, told, gateSkipped } = await (await inbox()).answer(id, { chosen: option, ...(options.note !== undefined ? { note: options.note } : {}), by: "cli" });
      const untold = told ? "" : " The track's manager could not be told.";
      const unrecorded = !told && gateSkipped ? " The gate-skipped record of this unsigned answer was not written; the decision file still shows it unsigned." : "";
      print(`Answered ${id}: ${option} (${optionLabel(view.decision, option)}).${untold}${unrecorded}`);
    });

  decision
    .command("acted <id> <option>")
    .description("Record that you acted on the answer; refused if the answer is no longer <option>")
    .action(async (id: string, option: string) => {
      const box = await inbox();
      const view = await box.view(id);
      if (isTrustDecision(view.decision)) throw new Error(TRUST_ONLY_CLERK(id));
      if (isClerkFindingQuestion(view.decision)) throw new Error(`${id} is the clerk's held-finding question; only Klyro's clerk acts on it`);
      if (isClerkCloseQuestion(view.decision)) throw new Error(`${id} asks to close a finished track; only Klyro's clerk acts on it`);
      if (isSectionQuestion(view.decision)) throw new Error(`${id} asks to approve a changed section; only Klyro's runner acts on it`);
      if (isTriageQuestion(view.decision)) throw new Error(`${id} asks to merge a pull request of the triage; only Klyro's clerk acts on it`);
      if (!view.settled) throw new Error(`${id} has no answer you may act on: ${formatState(view)}`);
      await box.store.acted(id, option);
      print(`Recorded: ${id} acted on with ${option}.`);
    });

  decision
    .command("ask-again <id>")
    .description('Ask the owner once more about a held review finding they answered with "fix", when it cannot be fixed as asked; prints the new id (the owner or the track\'s manager)')
    .requiredOption("--reason <text>", `why it cannot be fixed as asked, up to ${MAX_ASK_AGAIN_REASON} characters`)
    .action(async (id: string, options: { reason: string }) => {
      const box = await inbox();
      const asked = await box.store.get(id);
      await refuseUnlessManages(deps, asked.posted.track, ASK_AGAIN_MANAGER_ONLY);
      print((await askAgain(askAgainDeps(deps, box), asked, options.reason)).posted.id);
    });

  decision
    .command("ask-finding <ticket> <finding>")
    .description("Ask the owner whether to accept a finding the AI review keeps on the ticket's pull request, when neither a fix nor the brief settles it; prints the id (the owner or the track's manager)")
    .requiredOption("--reason <text>", `why it is not to be fixed, up to ${MAX_ASK_AGAIN_REASON} characters`)
    .action(async (text: string, finding: string, options: { reason: string }) => {
      refuseInSession(deps.env, ASK_FINDING_MANAGER_ONLY, "manager");
      const findingId = checkedFindingId(finding);
      const ticket = parseTicketRef(text);
      const track = await parentTrack(deps, ticket);
      if (track === undefined) {
        // A session learns no more than for a ticket on another track.
        throw new Refusal(inSession(deps.env) ? ASK_FINDING_MANAGER_ONLY : `${formatTicketRef(ticket)} is on no registered track`);
      }
      await refuseUnlessManages(deps, formatTicketRef(track), ASK_FINDING_MANAGER_ONLY);
      print((await askFinding(askAgainDeps(deps, await inbox()), { track, ticket, findingId }, options.reason)).posted.id);
    });

  decision
    .command("withdraw <id>")
    .description("Take a decision back, so a late answer is refused")
    .requiredOption("--reason <text>", "why it is no longer needed")
    .action(async (id: string, options: { reason: string }) => {
      const box = await inbox();
      // Only the owner's Inbox (which calls withdraw() directly) or the clerk takes one back: a session must not withdraw the owner's signed answer.
      const asked = await box.store.get(id);
      if (isClerkCloseQuestion(asked)) {
        throw new Error(`${id} asks to close a finished track; only the owner in the Inbox, or Klyro's clerk, withdraws it`);
      }
      if (isClerkFindingQuestion(asked)) {
        throw new Error(`${id} is the clerk's held-finding question; only the owner in the Inbox, or Klyro's clerk, withdraws it`);
      }
      if (isSectionQuestion(asked)) {
        throw new Error(`${id} asks to approve a changed section; only the owner in the Inbox, or Klyro's runner, withdraws it`);
      }
      if (isTriageQuestion(asked)) {
        throw new Error(`${id} asks to merge a pull request of the triage; only the owner in the Inbox, or Klyro's clerk, withdraws it`);
      }
      print((await withdraw(box, id, options.reason)).text);
    });

  decision
    .command("verify <id>")
    .description("Check a decision's answer and signature from the files; exits 0 only when it may be acted on")
    .action(async (id: string) => {
      const view = await (await inbox()).view(id);
      print(formatState(view));
      if (!view.settled) io.fail();
    });

  const server = program.command("inbox").description("The decision inbox page");

  server
    .command("serve")
    .description("Serve the web app (Inbox, Board, Sessions, Shipped, Memory, System, Settings) on http://localhost:<port>; the scheduled job runs this")
    .option("--port <port>", "override inbox.port")
    .action(async (options: { port?: string }) => {
      const { inbox: box, passkeys, remoteKeys, config } = await createInbox(deps);
      const port = options.port !== undefined ? Number(options.port) : config.inbox.port;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a port number");
      const clock = deps.clock ?? systemClock;
      const views = createWebViews(deps, box);
      const updates = updatesService(deps);
      const settings = settingsService(deps);
      // One feed for both pages: it reads the files only while a client listens.
      const feed = new LiveFeed({ store: box.store, registry: trackRegistry(deps.paths), events: eventBus(deps), clock, watch: feedWatch(deps), log: print });
      const signIn = signInConfig(deps);
      // One for both pages and for streams and terminals alike, so one timer looks after all that is open.
      const open = openSessions(deps, { signInConfig: signIn, log: print });
      const signIns = runtimeSignIns(deps, { log: print });
      const terminal = sessionTerminals(deps, { signInOn: () => signIn.signInOn(), openSessions: open, signIns, log: print });
      const away = awayControl(deps);
      const priority = ticketPriority(deps, views);
      const admin = createAdminService(deps, views, passkeys, print);
      const onAnswered = clerkAfterMergeAnswer(() => clerkOnce(deps, { dryRun: false }), print);
      const identity = identityStore(deps, print);
      // Before the server answers, so that what was signed in or approved before this version is no notice.
      await identity.notices.seed(print);
      const codes = identityCodes(deps);
      // One for both listeners, so a client's counts outlive a restart of the Tailscale one.
      const mcp = new McpHttp({ reads: mcpServices(deps), writes: (session) => mcpWriteServices(deps, session), clock });
      // One for both listeners.
      const activity = activityLog(deps);
      const pushes = pushQueue(deps);
      const running = await startInboxServer({ activity, sboms: sbomPages(deps, print), pushes, drafts: draftsService(deps), inbox: box, passkeys, clock, port, views, settings, updates, releaseNotNow: releaseNotNowAction(deps), roles: rolesSource(deps, passkeys), feed, actions: portalActions(deps), away, priority, terminal, signIns, admin, environments: environmentsService(deps, { log: print }), identity, identityCodes: codes, signInConfig: signIn, openSessions: open, mcp, log: print, onAnswered });
      print(`Serving Klyro's web app at ${running.url}`);
      const notifier = pushNotifier(deps, print);
      notifier.start();
      // The remote settings and the serve record are read again on every tick, so
      // `klyro remote setup` and `klyro remote off` take effect within REBIND_EVERY_MS, with no restart.
      const tailscale = new Tailscale(deps.run);
      const records = serveRecordStore(deps);
      const remote = new RemoteAccess({
        settings: async () => (await loadConfig(deps.paths.configFile)).config.remote,
        record: () => records.read(),
        log: print,
        start: (record, login, full) =>
          startRemoteServer({
            inbox: box,
            onAnswered,
            views,
            settings,
            updates,
            remoteKeys,
            enrollment: enrollmentStore(deps),
            // The same four as the localhost page, so one cached reader decides for both.
            identity,
            identityCodes: codes,
            signInConfig: signIn,
            openSessions: open,
            activity,
            pushes,
            mcp,
            feed,
            terminal,
            away,
            priority,
            clock,
            port: Number(new URL(record.backend).port),
            host: record.host,
            httpsPort: record.port,
            login,
            whois: (ip) => tailscale.whois(ip),
            log: print,
            // remote.full: the inbox server's handlers of the local-only routes, and the terminal's WebSocket.
            ...(full ? { full: running.fullRemote, listedConfig: running.listedConfig } : {}),
          }),
      });
      let ticking = Promise.resolve();
      const tick = () => {
        ticking = ticking.then(() => remote.tick()).catch((error: unknown) => print(`remote access check failed: ${(error as Error).message}`));
      };
      tick();
      const timer = setInterval(tick, REBIND_EVERY_MS);
      timer.unref();
      await (io.untilStopped ?? untilSignal)();
      const notified = notifier.stop();
      clearInterval(timer);
      await ticking;
      await remote.stop();
      feed.close();
      await running.close();
      await notified;
    });

  server
    .command("url")
    .description("Print the inbox page's address")
    .action(async () => print((await createInbox(deps)).inbox.url));

  const passkey = program.command("passkey").description("The owner's passkey for signing risky answers");

  passkey
    .command("status")
    .description("Say whether a passkey is registered")
    .action(async () => {
      const { passkeys, inbox: box } = await createInbox(deps);
      const key = await passkeys.read();
      print(key === undefined ? `No passkey is registered. Register one on the inbox page: ${box.url}` : `A passkey is registered (since ${key.registeredAt}).`);
    });

  passkey
    .command("remove")
    .description("Forget the registered passkey, to register another on the inbox page; signed answers it made stop verifying")
    .action(async () => {
      const { passkeys } = await createInbox(deps);
      // A passkey file that does not read is still removed, and then no device can stay tied to it.
      const unreadable = await passkeys.read().then(
        () => false,
        () => true,
      );
      const removed = await passkeys.remove();
      print(removed !== undefined || unreadable ? "Removed the passkey. Register a new one on the inbox page." : "No passkey was registered.");
      if (removed === undefined && !unreadable) return;
      // The devices that passkey signed in, the clients it approved and their signing keys go with it; the passkey stays removed if a step fails.
      const identity = identityStore(deps, errLine(io));
      try {
        if (removed !== undefined) for (const line of removedLines(await identity.removeForCredential(removed.id))) print(line);
        else {
          await identity.forgetAll();
          print(forgotten({}));
        }
      } catch (error) {
        // A store that does not parse, a held lock or a failed write alike: the passkey is removed already.
        if (error instanceof IdentityRemovalError) {
          if (removed !== undefined) for (const line of removedLines(error.removed)) print(line);
          else if (!allFailed(error.failed)) print(forgotten(error.failed));
        }
        for (const line of await remainsOfPasskey(error, identity, removed?.id)) print(line);
        io.fail();
      }
    });
}

/** What went with a passkey whose file could not be read: all of it, but for the steps that failed. */
function forgotten(failed: FailedSteps): string {
  const went = [
    ...(failed.devices === undefined ? ["sign-in device"] : []),
    ...(failed.clients === undefined ? ["OAuth client"] : []),
    ...(failed.keys === undefined ? ["app signing key"] : []),
  ];
  return `The passkey file could not be read, so every ${went.join(", every ")} was forgotten.`;
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

function formatState(view: DecisionView): string {
  const d = view.decision;
  if (d.status === "withdrawn") return `WITHDRAWN: ${d.withdrawn?.reason ?? ""}`;
  if (d.status === "open" || d.answer === undefined) return "OPEN: no answer yet";
  const answer = `"${d.answer.chosen}" (${optionLabel(d, d.answer.chosen)})${d.answer.note !== "" ? `, note: ${d.answer.note}` : ""}`;
  // An answer about a pull request of the triage can fail to count also where none needs a signature.
  if (!view.needsSignature && view.settled) return `ANSWERED ${answer}${d.acted ? "; acted on" : ""}`;
  if (view.signature.state === "signed") return `SIGNED ${answer}${d.acted ? "; acted on" : ""}`;
  return `NOT SIGNED ${answer}: ${view.signature.state === "invalid" ? view.signature.why : "it needs the owner's passkey"}; do not act on it`;
}

export function formatDecision(view: DecisionView): string {
  const p = view.decision.posted;
  const lines = [
    `${p.id}: ${p.question}`,
    formatState(view),
    isTriageQuestion(view.decision)
      ? `Triage, PR ${p.pr ?? p.track}; asked by ${p.session}.`
      : `Track ${p.track}${p.ticket !== undefined ? `, ticket ${p.ticket}` : ""}${p.pr !== undefined ? `, PR ${p.pr}` : ""}; asked by ${p.session}.`,
    ...p.options.map((o) => `- ${o.id}: ${o.label}${o.id === p.recommended ? " (recommended)" : ""}`),
  ];
  const pick = view.decision.blindPick;
  if (pick?.state === "done") lines.push(`Second, blind pick: ${pick.picked}: ${pick.reason}`);
  return lines.join("\n");
}
