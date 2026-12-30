import { inWindow } from "../away.js";
import { type Clock, DAY } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import { fileExists, IdentityStoreError } from "../identity/common.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { formatTicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import type { StoredSecretCheck } from "../secret-store/outgoing.js";
import { safeText, withoutPaths } from "../text.js";
import { PUSH_PLATFORM_WORDS, type PushPlatform } from "../web/shared-push.js";
import type { PushCredentials } from "./credentials.js";
import { type CountingPhones, type PushPhone, PushPhonesUnreadableError } from "./phones.js";
import { countOf, keptPushes, type MadePush, MAX_ITEMS, newPushId, type PushItem, type PushQueue, PushQueueDamagedError, type PushQueueStore, queueText } from "./queue.js";
import { endText, InvalidPushError, type PushResult, type PushSender, waitAfter } from "./send.js";
import { AGAIN_MS, isOf, keyOf, type LogEvent, passed, PushSources, type PushSourcesDeps, type Standing } from "./sources.js";
import { groupTitle, itemTitle, type KindCounts, PUSH_KINDS, type PushKind } from "./title.js";
import { closable, type ClosableNetwork, MINUTE, type PushNetwork } from "./transport.js";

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
/** No push is made or tried for this long after one could not be sent, since `send` rejected. */
const HOLD_MS = 10 * MINUTE;
/** The least wait after each try but the last. */
const WAITS_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE] as const;
const MAX_TRIES = WAITS_MS.length + 1;
/** How long the server's stop waits for the requests under way. */
export const CUT_MS = 3_000;

const SETTING: Readonly<Record<PushKind, Exclude<keyof KlyroConfig["push"], "quietHours">>> = {
  decision: "decisions",
  merge: "merges",
  question: "questions",
  "failed-checks": "failedChecks",
};

const HOLD_LINE = `push notifications: a push could not be sent; Klyro waits ${HOLD_MS / MINUTE} minutes before the next try`;
const DAMAGED_LINE = "push notifications: the list of what waits was damaged, so it starts anew; what waited is not sent";

type Settings = Pick<KlyroConfig, "push" | "awayHours" | "timeZone">;

export interface PushNotifierDeps extends PushSourcesDeps {
  readonly queue: PushQueueStore;
  readonly phones: () => Promise<CountingPhones>;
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
  private readonly sources: PushSources;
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
    this.sources = new PushSources(deps);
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
      if ((await this.whole()) && this.sources.errors().length === 0) this.said.clear();
    } catch (error) {
      this.logOnce(`push notifications: ${causeOf(error)}`);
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

  /** Says why decisions or events do not come: the pass goes on without what cannot be read. */
  private tellUnread(): void {
    for (const error of this.sources.errors()) this.logOnce(`push notifications: the decisions or the events of a track could not be read: ${causeOf(error)}`);
  }

  /** Notes all that is there as seen, so that nothing old is ever sent. */
  private async firstLook(start: number): Promise<void> {
    this.sources.forget();
    this.lookBefore.clear();
    const { tracks, decisions } = await this.sources.read([], start);
    if (decisions.value === undefined) throw decisions.error;
    this.tellUnread();
    const { open, unread } = decisions.value;
    const logs = [...tracks].map(([key, track]) => {
      const log = this.sources.log(key);
      return log === undefined ? { track: formatTicketRef(track), from: start } : { track: formatTicketRef(track), after: log.newest };
    });
    await this.deps.queue.write(queueText({ version: 1, lookedAt: start, decisions: [...open.keys(), ...unread], logs, waiting: { items: [] }, pushes: [] }));
  }

  /** Brings the queue up to date: what ended goes, and what is new comes. It works on what is kept in memory too, since another process may have written the queue. */
  private async look({ queue, start, settings, phones }: Pass): Promise<void> {
    const { tracks, decisions: { value: decisions } } = await this.sources.read(queue.decisions, start);
    this.tellUnread();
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
      const log = this.sources.log(key);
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

  /** Whether an item is still to be sent: its setting is on, and what this pass read does not end it. */
  private standing(item: PushItem, { push }: Settings, now: number): Standing {
    return push[SETTING[item.kind]] ? this.sources.standing(item, now) : "ended";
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
    // The hold is over and nothing is tried: a later one does not follow it directly.
    if (this.hold !== undefined && due.length === 0) this.outage = false;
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
      // No wait is longer than a day, so a later time says that the clock was set back.
      const clients = push.clients.filter(({ next }) => next <= start || next - start > DAY);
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
    const { question = "", trustFolder = true } = this.sources.decision(item.decision) ?? {};
    return itemTitle({ kind: item.kind, question, trustFolder }, look);
  }

  /** Makes all tries at the same time and saves each result as it comes, so that no phone waits for another. */
  private async tryAll(tries: readonly DueTry[], save: () => Promise<void>): Promise<void> {
    const rejected: unknown[] = [];
    let answered = false;
    const once = async ({ push, client, phone, title }: DueTry): Promise<void> => {
      if (this.stopping) return;
      let result: PushResult;
      try {
        result = await this.sender.send(phone, { title, id: push.id, maxWaitMs: 0 });
      } catch (error) {
        if (error instanceof InvalidPushError) result = { state: "failed", reason: error.message };
        else {
          rejected.push(error);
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
    if (rejected.length > 0 && !this.stopping) {
      this.hold = this.deps.clock.now();
      if (!this.outage) this.deps.log(`${HOLD_LINE}: ${causeOf(rejected[0])}`);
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
      if (text !== undefined) this.deps.log(`push notifications: a push to a phone (${PUSH_PLATFORM_WORDS[platform]}) ended without being accepted: ${text}`);
      return [];
    });
  }
}

/**
 * Why a pass failed or `send` rejected, for the log. The phones', the clients' and the secret
 * store's own errors hold no key, push token or title, and of the system's the
 * code and the call are told. Any other error can quote what it was given, as a `SyntaxError` does, so only its
 * name is told.
 */
function causeOf(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const { errno, code, syscall } = error as NodeJS.ErrnoException;
  const known = error instanceof Refusal || error instanceof IdentityStoreError || error instanceof PushPhonesUnreadableError;
  if (known) return safeText(withoutPaths(error.message));
  // Not its message: that names the file, and a temporary one has another name each time.
  if (typeof errno === "number" && syscall !== undefined) return safeText(withoutPaths(`${code} (${syscall})`));
  return /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "unknown error";
}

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
