import { inWindow } from "../away.js";
import { type Clock, DAY } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import { type Decision, isTrustDecision } from "../decisions/model.js";
import { DecisionNotFoundError, type DecisionStore } from "../decisions/store.js";
import type { EventBus, KlyroEvent } from "../events/bus.js";
import { fileStamp } from "../fsutil.js";
import { fileExists } from "../identity/common.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { isAnyClerkMergeQuestion } from "../pipeline/merge-hold.js";
import { isQuestionReminder } from "../pipeline/reminders.js";
import { changeIdentity, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketIdentity, type TicketRef } from "../refs.js";
import type { StoredSecretCheck } from "../secret-store/outgoing.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { safeText } from "../text.js";
import { PUSH_PLATFORM_WORDS, type PushPlatform } from "../web/shared-push.js";
import type { PushCredentials } from "./credentials.js";
import type { CountingPhones, PushPhone } from "./phones.js";
import { countOf, type EventItem, keptPushes, type MadePush, MAX_ITEMS, newPushId, type PushItem, type PushQueue, PushQueueDamagedError, type PushQueueStore, queueText } from "./queue.js";
import { InvalidPushError, type PushResult, type PushSender } from "./send.js";
import { groupTitle, itemTitle, type KindCounts, PUSH_KINDS, type PushKind } from "./title.js";
import { MINUTE, type PushNetwork } from "./transport.js";

/**
 * Sends a push for each new decision, merge question, worker's question and
 * failed CI run (SPEC "Push notifications"). `klyro inbox serve` alone runs
 * it. It reads what the commands and the clerk write anyway, keeps what waits
 * in the queue (queue.ts), and never sends an item that ended meanwhile.
 *
 * No line it logs holds a title, a ref, an id, an address or a client.
 */

/** The time between two passes. */
export const PASS_MS = 5_000;
/** How long a new push waits for more items, and after the push before it. */
const GROUP_MS = MINUTE;
/** A decision folder or log that could not be read is read again after this, and the last look is written this often. */
const AGAIN_MS = MINUTE;
/** No push is made or tried for this long after the phones, the clients or the keys could not be read. */
const HOLD_MS = 10 * MINUTE;
/** The least wait after each try but the last. */
const WAITS_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE] as const;
const MAX_TRIES = WAITS_MS.length + 1;
/** Klyro makes a new JWT for Apple after a refusal at the earliest then. */
const REFUSED_MS = 20 * MINUTE;
/** How long the server's stop waits for the requests under way. */
export const CUT_MS = 3_000;

const SETTING: Readonly<Record<PushKind, Exclude<keyof KlyroConfig["push"], "quietHours">>> = {
  decision: "decisions",
  merge: "merges",
  question: "questions",
  "failed-checks": "failedChecks",
};

const HOLD_LINE = "push notifications: a push was not tried, since the phones, their sign-ins or the secret store could not be read; the next try is in 10 minutes";
const DAMAGED_LINE = "push notifications: the list of what waits was damaged, so it starts anew; what waited is not sent";

type Settings = Pick<KlyroConfig, "push" | "awayHours" | "timeZone">;

export interface PushNotifierDeps {
  readonly queue: PushQueueStore;
  readonly phones: () => Promise<CountingPhones>;
  readonly decisions: Pick<DecisionStore, "ids" | "list" | "get">;
  readonly decisionsDir: string;
  /** The registered tracks. */
  readonly tracks: () => Promise<readonly TicketRef[]>;
  readonly events: Pick<EventBus, "read" | "fileFor">;
  /** Read afresh by each pass. */
  readonly settings: () => Promise<Settings>;
  readonly credentials: () => Promise<PushCredentials>;
  readonly look: StoredSecretCheck["look"];
  /** Makes the one sender, so that its JWTs and access token are used again. */
  readonly sender: (options: { readonly credentials: () => Promise<PushCredentials>; readonly network: PushNetwork }) => Pick<PushSender, "send">;
  readonly network: PushNetwork;
  readonly clock: Clock;
  readonly log: (line: string) => void;
}

/** What was read of a folder or file, kept until its stamp changes. */
interface Kept<T> {
  readonly stamp: string;
  readonly readAt: number;
  /** Undefined when it could not be read. */
  readonly value: T | undefined;
  /** False when it, or a part of it, has to be read again though nothing changed. */
  readonly whole: boolean;
  readonly error?: unknown;
}

interface OpenDecision {
  readonly kind: "decision" | "merge";
  readonly at: string;
  readonly question: string;
  readonly trustFolder: boolean;
}

interface DecisionsRead {
  readonly open: ReadonlyMap<string, OpenDecision>;
  /** The ids whose file cannot be read. */
  readonly unread: ReadonlySet<string>;
}

/** An event with its refs in the form they are compared by, and the item it makes, if any. */
interface LogEvent {
  readonly id: number;
  readonly at: string;
  readonly type: string;
  readonly ticket: string | undefined;
  readonly pr: string | undefined;
  readonly item: Omit<EventItem, "seen"> | undefined;
}

interface LogRead {
  readonly oldest: number;
  readonly newest: number;
  /** Only those of ENDING and those with an item. */
  readonly events: readonly LogEvent[];
}

/** The events that end an item, or may. */
const ENDING: ReadonlySet<string> = new Set(["merged", "ticket-closed", "pr-closed", "ci-failed"]);

type Standing = "stands" | "ended" | "unread";

interface DueTry {
  readonly push: MadePush;
  readonly client: string;
  readonly phone: PushPhone;
  readonly title: string;
}

/** What one pass works on. */
interface Pass {
  readonly queue: PushQueue;
  readonly start: number;
  readonly settings: Settings;
  readonly phones: ReadonlyMap<string, PushPhone>;
  /** Writes the queue as it is now, when it changed; one write at a time. */
  readonly save: () => Promise<void>;
}

export class PushNotifier {
  private readonly network: ClosableNetwork;
  private readonly sender: Pick<PushSender, "send">;
  private running: Promise<void> | undefined;
  private stopping = false;
  private cancelTimer = (): void => {};
  /** The lines logged since a pass last went well. */
  private readonly said = new Set<string>();

  private decisions: Kept<DecisionsRead> | undefined;
  /** By the track's identity. */
  private logs = new Map<string, Kept<LogRead>>();
  /** The last look before a log could no longer be read, by the track's identity: what came since is still new if the log was replaced meanwhile. */
  private readonly lookBefore = new Map<string, number>();

  private keys: Promise<PushCredentials> | undefined;
  /** When the hold began. */
  private hold: number | undefined;
  /** Whether the last tries could not be made, so that the holds that follow one another log one line. */
  private outage = false;
  /** A queue that could not be written, with the text the file had. The next pass writes it first, so that nothing sent is sent again. */
  private unsaved: { readonly onDisk: string | undefined; readonly next: string } | undefined;

  constructor(private readonly deps: PushNotifierDeps) {
    this.network = closable(deps.network);
    this.sender = deps.sender({ credentials: () => (this.keys ??= deps.credentials()), network: this.network.network });
  }

  /** Makes a pass now and every PASS_MS until `stop`. */
  start(): void {
    void this.pass().then(() => {
      if (!this.stopping) this.cancelTimer = this.deps.network.after(PASS_MS, () => this.start());
    });
  }

  /** From now on no pass starts and no connection is opened. It resolves when the pass under way ended, whose requests are cut after CUT_MS. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelTimer();
    this.network.close();
    const cancel = this.deps.network.after(CUT_MS, () => this.network.cut());
    await this.running;
    cancel();
  }

  /** One pass; a call while one runs waits for that one. It never rejects. */
  pass(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.running ??= this.guarded().finally(() => (this.running = undefined));
    return this.running;
  }

  private async guarded(): Promise<void> {
    try {
      if (await this.whole()) this.said.clear();
    } catch (error) {
      this.logOnce(`push notifications: ${safeText(error instanceof Error ? error.message : "unknown error")}`);
    }
  }

  /** Logs a line, and the same one again only after a pass went well. */
  private logOnce(line: string): void {
    if (this.said.has(line)) return;
    this.said.add(line);
    this.deps.log(line);
  }

  /** False when another process has the lock, and nothing was done. */
  private async whole(): Promise<boolean> {
    const { queue, clock } = this.deps;
    const start = clock.now();
    const read = await this.deps.phones();
    if ("unreadable" in read) throw read.unreadable;
    // Taking the lock would create the folder.
    if (read.phones.length === 0 && !(await fileExists(queue.file))) return true;
    let mine = false;
    try {
      await withLock(queue.lock, { clock, waitMs: 0 }, async () => {
        mine = true;
        if (read.phones.length === 0) await queue.remove();
        else await this.locked(read.phones, start);
      });
      return true;
    } catch (error) {
      if (!mine && error instanceof LockTimeoutError) return false;
      throw error;
    }
  }

  private async locked(counting: readonly PushPhone[], start: number): Promise<void> {
    this.keys = undefined;
    const settings = await this.deps.settings();
    const kept = await this.readQueue();
    if (kept === undefined) return this.firstLook(start);
    const { queue } = kept;
    /** All but the time of the last look, which alone is written once a minute at most. */
    const held = (): string => JSON.stringify({ ...queue, lookedAt: 0 });
    let written = held();
    let onDisk = kept.text;
    let writing: Promise<void> = Promise.resolve();
    const write = async (): Promise<void> => {
      const now = held();
      if (now === written && !passed(queue.lookedAt, AGAIN_MS, start)) return;
      queue.lookedAt = start;
      const next = queueText(queue);
      this.unsaved = { onDisk, next };
      await this.deps.queue.write(next);
      this.unsaved = undefined;
      onDisk = next;
      written = now;
    };
    const save = (): Promise<void> => {
      // A write that failed does not stop the next one, which holds all that it would have.
      writing = writing.catch(() => {}).then(write);
      return writing;
    };
    const pass: Pass = { queue, start, settings, phones: new Map(counting.map((phone) => [phone.client, phone])), save };

    await this.look(pass);
    await save();
    await this.send(pass);
  }

  /** The queue as the last pass left it, or undefined when there is none that can be used. */
  private async readQueue(): Promise<{ readonly text: string; readonly queue: PushQueue } | undefined> {
    try {
      const kept = await this.deps.queue.read();
      const { unsaved } = this;
      this.unsaved = undefined;
      if (unsaved === undefined || unsaved.onDisk !== kept?.text) return kept;
      this.unsaved = unsaved;
      await this.deps.queue.write(unsaved.next);
      this.unsaved = undefined;
      return await this.deps.queue.read();
    } catch (error) {
      if (!(error instanceof PushQueueDamagedError)) throw error;
      this.logOnce(DAMAGED_LINE);
      return undefined;
    }
  }

  // ---- what is new ----

  /** Notes all that is there as seen, so that nothing old is ever sent. */
  private async firstLook(start: number): Promise<void> {
    this.decisions = undefined;
    this.logs = new Map();
    this.lookBefore.clear();
    const { tracks, decisions } = await this.read([], start);
    if (decisions.value === undefined) throw decisions.error;
    const { open, unread } = decisions.value;
    const logs = [...tracks].map(([key, track]) => {
      const log = this.logs.get(key)?.value;
      return log === undefined ? { track: formatTicketRef(track), from: start } : { track: formatTicketRef(track), after: log.newest };
    });
    await this.deps.queue.write(queueText({ version: 1, lookedAt: start, decisions: [...open.keys(), ...unread], logs, waiting: { items: [] }, pushes: [] }));
  }

  /** Reads again what changed. Gives the registered tracks by their identity, and what is known of the decisions. */
  private async read(noted: readonly string[], now: number): Promise<{ readonly tracks: ReadonlyMap<string, TicketRef>; readonly decisions: Kept<DecisionsRead> }> {
    const tracks = new Map((await this.deps.tracks()).map((ref) => [ticketIdentity(ref), ref]));
    const decisions = await readAgain(this.decisions, this.deps.decisionsDir, now, () => this.readDecisions(noted));
    const logs = new Map<string, Kept<LogRead>>();
    for (const [key, track] of tracks) {
      const { events } = this.deps;
      logs.set(key, await readAgain(this.logs.get(key), events.fileFor(track), now, async () => ({ value: logOf(track, await events.read(track)), whole: true })));
    }
    this.decisions = decisions;
    this.logs = logs;
    return { tracks, decisions };
  }

  private async readDecisions(noted: readonly string[]): Promise<{ value: DecisionsRead; whole: boolean }> {
    const { decisions } = this.deps;
    const listed = await decisions.list();
    const open = new Map(listed.filter((d) => d.status === "open").map((d) => [d.posted.id, openDecision(d)]));
    const known = new Set(listed.map((d) => d.posted.id));
    const unread = new Set<string>();
    // The ids after the list: one posted between the two is read here. `list` leaves out what it cannot read.
    for (const id of new Set([...(await decisions.ids()), ...noted])) {
      if (known.has(id)) continue;
      try {
        const decision = await decisions.get(id);
        if (decision.status === "open") open.set(id, openDecision(decision));
      } catch (error) {
        if (!(error instanceof DecisionNotFoundError)) unread.add(id);
      }
    }
    return { value: { open, unread }, whole: unread.size === 0 };
  }

  /** Brings the queue up to date: what ended goes, and what is new comes. It works on what is kept in memory too, since another process may have written the queue. */
  private async look({ queue, start, settings, phones }: Pass): Promise<void> {
    const { tracks, decisions: { value: decisions } } = await this.read(queue.decisions, start);
    const fresh: PushItem[] = [];

    if (decisions !== undefined) {
      const noted = new Set(queue.decisions);
      queue.decisions = queue.decisions.filter((id) => decisions.open.has(id) || decisions.unread.has(id));
      for (const [id, { kind, at }] of decisions.open) {
        if (noted.has(id)) continue;
        queue.decisions.push(id);
        fresh.push({ kind, at, seen: start, decision: id });
      }
    }

    const places = new Map(queue.logs.map((place) => [keyOf(place.track), place]));
    queue.logs = [...tracks].map(([key, ref]) => {
      const track = formatTicketRef(ref);
      const place = places.get(key) ?? { track, from: queue.lookedAt };
      const log = this.logs.get(key)?.value;
      if (log === undefined) {
        if (!this.lookBefore.has(key)) this.lookBefore.set(key, queue.lookedAt);
        return place;
      }
      const look = this.lookBefore.get(key) ?? queue.lookedAt;
      this.lookBefore.delete(key);
      const replaced = "after" in place && log.newest < place.after;
      if (replaced) queue.waiting.items = queue.waiting.items.filter((item) => !("event" in item) || keyOf(item.track) !== key);
      const isNew = (event: LogEvent): boolean => {
        if (!("after" in place)) return Date.parse(event.at) >= place.from;
        // An event the old log had too may be in a push already.
        return replaced ? Date.parse(event.at) >= look && !queue.pushes.some((push) => push.items.some((item) => isOf(item, key, event))) : event.id > place.after;
      };
      for (const event of log.events) if (event.item !== undefined && isNew(event)) fresh.push({ ...event.item, seen: start });
      return { track, after: log.newest };
    });

    const { waiting } = queue;
    const standing = (item: PushItem): Standing => this.standing(item, settings, start);
    waiting.items = waiting.items.filter((item) => standing(item) !== "ended");
    if (waiting.more !== undefined) {
      waiting.more.counts = withSettings(waiting.more.counts, settings);
      if (countOf(waiting.more.counts) === 0) delete waiting.more;
    }
    for (const item of fresh) {
      if (standing(item) === "ended") continue;
      if (waiting.items.length < MAX_ITEMS) waiting.items.push(item);
      else {
        waiting.more ??= { counts: {}, since: start };
        waiting.more.counts[item.kind] = (waiting.more.counts[item.kind] ?? 0) + 1;
      }
    }

    queue.pushes = keptPushes(queue.pushes, start);
    for (const push of queue.pushes) {
      if (push.clients.length === 0) continue;
      push.more = withSettings(push.more, settings);
      // A phone that no longer counts, or whose client is gone, gets nothing more.
      push.clients = push.clients.filter(({ client }) => phones.has(client));
    }
  }

  /** Whether an item is still to be sent, by what this pass read. */
  private standing(item: PushItem, { push }: Settings, now: number): Standing {
    if (!push[SETTING[item.kind]]) return "ended";
    if ("decision" in item) {
      const read = this.decisions?.value;
      if (read === undefined || read.unread.has(item.decision)) return "unread";
      return read.open.has(item.decision) ? "stands" : "ended";
    }
    const key = keyOf(item.track);
    const kept = this.logs.get(key);
    // Not registered, or too old.
    if (kept === undefined || passed(Date.parse(item.at), DAY, now)) return "ended";
    const log = kept.value;
    if (log === undefined) return "unread";
    const own = log.events.find((event) => event.id === item.event);
    // Missing below the oldest event, it was trimmed; anywhere else, or with another time, the log is not the one it came from.
    if (own === undefined ? !(item.event < log.oldest) : own.at !== item.at) return "ended";
    const ticket = keyOf(item.ticket);
    const pr = changeKeyOf(item.pr);
    const ends = ({ id, type, ...event }: LogEvent): boolean => {
      if (id <= item.event) return false;
      if (type === "merged" || type === "ticket-closed") return ticket !== undefined && event.ticket === ticket;
      return item.kind === "failed-checks" && (type === "pr-closed" || type === "ci-failed") && pr !== undefined && event.pr === pr;
    };
    return log.events.some(ends) ? "ended" : "stands";
  }

  // ---- sending ----

  private async send(pass: Pass): Promise<void> {
    const { queue, start, settings, save } = pass;
    const { awayHours, timeZone } = settings;
    if (settings.push.quietHours && awayHours !== null && inWindow(awayHours, start, timeZone)) return;
    if (this.stopping || (this.hold !== undefined && !passed(this.hold, HOLD_MS, start))) return;
    const look = lookOnce(this.deps.look);
    const due = await this.dueTries(pass, queue.pushes, look);
    // After a hold the pushes made before it go alone, so that a new one is made only once they could be tried: by the next pass.
    if (this.hold === undefined || due.length === 0) {
      const made = this.newPush(pass);
      if (made !== undefined) due.push(...(await this.dueTries(pass, [made], look)));
    }
    this.hold = undefined;
    // Before the first request: after a crash the push goes out with the id it has here.
    await save();
    await this.tryAll(due, save);
  }

  /** Makes a push of all that waits, when it is time for one. */
  private newPush({ queue, start, settings, phones }: Pass): MadePush | undefined {
    const { waiting, pushes } = queue;
    const ready = waiting.items.filter((item) => this.standing(item, settings, start) === "stands");
    const since = [...ready.map((item) => item.seen), ...(waiting.more === undefined ? [] : [waiting.more.since])];
    if (!since.some((seen) => passed(seen, GROUP_MS, start)) || pushes.some((push) => !passed(push.at, GROUP_MS, start))) return undefined;
    const made: MadePush = { id: newPushId(), at: start, items: ready, more: waiting.more?.counts ?? {}, clients: [...phones.keys()].map((client) => ({ client, tries: 0, next: start })) };
    waiting.items = waiting.items.filter((item) => !ready.includes(item));
    delete waiting.more;
    queue.pushes = keptPushes([...pushes, made], start);
    return made;
  }

  /** The tries that are due, each with a title made of what still stands. A push with nothing left is finished. */
  private async dueTries({ start, settings, phones }: Pass, pushes: readonly MadePush[], look: StoredSecretCheck["look"]): Promise<DueTry[]> {
    const tries: DueTry[] = [];
    for (const push of pushes) {
      const clients = push.clients.filter(({ next }) => next <= start);
      if (clients.length === 0) continue;
      const states = push.items.map((item) => this.standing(item, settings, start));
      const live = push.items.filter((_, i) => states[i] === "stands");
      const all = live.length + countOf(push.more);
      if (all === 0) {
        if (!states.includes("unread")) push.clients = [];
        continue;
      }
      const [only] = live;
      const title = all === 1 && only !== undefined ? await this.titleOf(only, look) : groupTitle(sumOf(live, push.more));
      for (const { client } of clients) {
        const phone = phones.get(client);
        if (phone !== undefined) tries.push({ push, client, phone, title });
      }
    }
    return tries;
  }

  private async titleOf(item: PushItem, look: StoredSecretCheck["look"]): Promise<string> {
    if (!("decision" in item)) return itemTitle({ kind: item.kind, ticket: item.ticket, pr: item.pr }, look);
    // It stands, so it was read.
    const { question = "", trustFolder = true } = this.decisions?.value?.open.get(item.decision) ?? {};
    return itemTitle({ kind: item.kind, question, trustFolder }, look);
  }

  /** Makes all tries at the same time and saves each result as it comes, so that no phone waits for another. */
  private async tryAll(tries: readonly DueTry[], save: () => Promise<void>): Promise<void> {
    let rejected = false;
    let answered = false;
    const once = async ({ push, client, phone, title }: DueTry): Promise<void> => {
      if (this.stopping) return;
      let result: PushResult;
      try {
        result = await this.sender.send(phone, { title, id: push.id, maxWaitMs: 0 });
      } catch (error) {
        if (error instanceof InvalidPushError) result = { state: "failed", reason: error.message };
        else {
          rejected = true;
          return;
        }
      }
      answered = true;
      // A request that was cut may have arrived or not: it is tried again after the restart, as after a crash.
      if (this.stopping && result.state === "later") return;
      this.settle(push, client, phone.platform, result);
      await save();
    };
    const done = await Promise.allSettled(tries.map(once));
    if (rejected && !this.stopping) {
      this.hold = this.deps.clock.now();
      if (!this.outage) this.deps.log(HOLD_LINE);
      this.outage = true;
    } else if (answered) this.outage = false;
    for (const one of done) if (one.status === "rejected") throw one.reason;
  }

  /** Notes what came of one try: the time of the next, or that the client is finished. */
  private settle(push: MadePush, client: string, platform: PushPlatform, result: PushResult): void {
    const now = this.deps.clock.now();
    push.clients = push.clients.flatMap((entry) => {
      if (entry.client !== client) return [entry];
      const tries = entry.tries + 1;
      const wait = waitAfter(result);
      const least = WAITS_MS[tries - 1];
      if (wait !== undefined && least !== undefined && tries < MAX_TRIES) return [{ client, tries, next: now + Math.max(wait, least) }];
      const text = endText(result);
      if (text !== undefined) this.deps.log(`push notifications: a push to a phone (${PUSH_PLATFORM_WORDS[platform]}) was not accepted: ${text}`);
      return [];
    });
  }
}

/** How long the result asks to wait before the next try; undefined when there is none. A phone that is gone may have registered again by the next pass, which else ends it. */
function waitAfter(result: PushResult): number | undefined {
  if (result.state === "later") return result.waitMs;
  if (result.state === "refused") return REFUSED_MS;
  return result.state === "gone" ? 0 : undefined;
}

/** Why a push ended without being accepted, in fixed words; undefined when nothing went wrong. */
function endText(result: PushResult): string | undefined {
  switch (result.state) {
    case "delivered":
    case "gone":
      return undefined;
    case "dropped":
      return "the phone's address is dead";
    case "no-key":
      return result.text;
    case "refused":
      return `the key was refused (${result.code})`;
    case "failed":
    case "later":
      return result.reason;
  }
}

/** Whether `ms` passed since then. A time later than now says that the clock was set back, and nothing about its age. */
const passed = (since: number, ms: number, now: number): boolean => since > now || now - since >= ms;

async function readAgain<T>(kept: Kept<T> | undefined, path: string, now: number, read: () => Promise<{ readonly value: T; readonly whole: boolean }>): Promise<Kept<T>> {
  // Before the read: a change during it then shows at the next pass.
  const stamp = await fileStamp(path);
  if (kept !== undefined && kept.stamp === stamp && (kept.whole || !passed(kept.readAt, AGAIN_MS, now))) return kept;
  try {
    return { stamp, readAt: now, ...(await read()) };
  } catch (error) {
    return { stamp, readAt: now, value: undefined, whole: false, error };
  }
}

const openDecision = (decision: Decision): OpenDecision => ({
  kind: isAnyClerkMergeQuestion(decision) ? "merge" : "decision",
  at: decision.postedAt,
  question: decision.posted.question,
  trustFolder: isTrustDecision(decision),
});

function logOf(track: TicketRef, events: readonly KlyroEvent[]): LogRead {
  const ids = events.map(({ id }) => id);
  const shown = formatTicketRef(track);
  return {
    // Of an empty log nothing was trimmed.
    oldest: ids.reduce((a, b) => Math.min(a, b), ids[0] ?? 0),
    newest: ids.reduce((a, b) => Math.max(a, b), 0),
    events: events.flatMap((event) => {
      const item = itemOf(shown, event);
      if (item === undefined && !ENDING.has(event.type)) return [];
      return [{ id: event.id, at: event.at, type: event.type, ticket: keyOf(event.ticket), pr: changeKeyOf(event.pr), item }];
    }),
  };
}

/** The item an event makes. Its detail is not in it, and its refs only when each of them parses. */
function itemOf(track: string, event: KlyroEvent): LogEvent["item"] {
  const kind = event.type === "ci-failed" ? "failed-checks" : event.type === "worker-question" && !isQuestionReminder(event) ? "question" : undefined;
  if (kind === undefined) return undefined;
  return { kind, at: event.at, track, event: event.id, ...refsOf(event), ...(event.session !== undefined && SAFE_NAME.test(event.session) ? { session: event.session } : {}) };
}

function refsOf({ ticket, pr }: KlyroEvent): { ticket?: string; pr?: string } {
  try {
    return { ...(ticket !== undefined ? { ticket: formatTicketRef(parseTicketRef(ticket)) } : {}), ...(pr !== undefined ? { pr: formatChangeRef(parseChangeRef(pr)) } : {}) };
  } catch {
    return {};
  }
}

/** The text two refs of one ticket share; undefined for none, or one that does not parse. */
function keyOf(ticket: string): string;
function keyOf(ticket: string | undefined): string | undefined;
function keyOf(ticket: string | undefined): string | undefined {
  try {
    return ticket === undefined ? undefined : ticketIdentity(parseTicketRef(ticket));
  } catch {
    return undefined;
  }
}

function changeKeyOf(pr: string | undefined): string | undefined {
  try {
    return pr === undefined ? undefined : changeIdentity(parseChangeRef(pr));
  } catch {
    return undefined;
  }
}

const isOf = (item: PushItem, track: string, event: LogEvent): boolean => "event" in item && item.event === event.id && item.at === event.at && keyOf(item.track) === track;

/** The counts without the kinds whose setting is off. */
const withSettings = (counts: KindCounts, { push }: Settings): KindCounts => Object.fromEntries(PUSH_KINDS.flatMap((kind) => (counts[kind] !== undefined && push[SETTING[kind]] ? [[kind, counts[kind]]] : [])));

function sumOf(items: readonly PushItem[], more: KindCounts): KindCounts {
  const sum: Partial<Record<PushKind, number>> = { ...more };
  for (const { kind } of items) sum[kind] = (sum[kind] ?? 0) + 1;
  return sum;
}

/** `look`, which after a store that cannot be read does not try it again: one read of it per pass is enough. */
function lookOnce(look: StoredSecretCheck["look"]): StoredSecretCheck["look"] {
  let unread: { readonly unread: string } | undefined;
  return async (payload) => {
    if (unread !== undefined) return unread;
    const looked = await look(payload);
    if ("unread" in looked) unread = looked;
    return looked;
  };
}

interface ClosableNetwork {
  readonly network: PushNetwork;
  /** From now on every connection is refused. */
  close(): void;
  /** Destroys the connections still open, with their sockets. */
  cut(): void;
}

function closable(real: PushNetwork): ClosableNetwork {
  let closed = false;
  let isCut = false;
  const open = new Set<{ destroy(): unknown }>();
  const keep = (part: { destroy(): unknown; once(event: "close", listener: () => void): unknown }): void => {
    open.add(part);
    part.once("close", () => open.delete(part));
    if (isCut) part.destroy();
  };
  const refuse = (): void => {
    if (closed) throw new Error("the server stops");
  };
  return {
    network: {
      after: real.after,
      http2: (authority, options) => {
        refuse();
        const session = real.http2(authority, options);
        keep(session);
        session.once("connect", (_session, socket) => keep(socket));
        return session;
      },
      https: (options) => {
        refuse();
        const request = real.https(options);
        keep(request);
        request.once("socket", keep);
        return request;
      },
    },
    close: () => void (closed = true),
    cut: () => {
      isCut = true;
      for (const part of [...open]) part.destroy();
    },
  };
}
