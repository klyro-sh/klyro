/** Which pushes go out for decisions and events, when, to whom, and what is kept of them. The services, the store and the clock are fakes. */
import { chmod, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, decisionStore, eventBus, pushNotifier, pushQueue, trackRegistry } from "../src/context.js";
import type { NewEvent } from "../src/events/bus.js";
import { withLock } from "../src/lock.js";
import { type AppleCredential, appleValue, type GoogleCredential, googleValue, PUSH_SECRETS } from "../src/push/credentials.js";
import type { PushNotifier } from "../src/push/notify.js";
import { Refusal } from "../src/refusal.js";
import { InvalidPushError, PushSender } from "../src/push/send.js";
import { keptPushes, type MadePush, type PushQueue } from "../src/push/queue.js";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { type Act, ANDROID, APPLE_HOST, appleKey, FCM_HOST, googleKey, IOS, pushWorld, TOKEN_HOST } from "./push-world.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TRACK = parseTicketRef("o/r#1");
const REMINDER = "Reminder, this still stands: ";
const apple = (status: number, reason?: string, headers = {}): Act => ({ status, headers, body: reason === undefined ? "" : JSON.stringify({ reason }) });

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const end of ends.splice(0)) await end();
});

class CountedStore extends FakeSecretStore {
  all = 0;
  override async readAll() {
    this.all += 1;
    return super.readAll();
  }
}

/** A machine with a track, keys and by default both phones, whose first look is over. */
async function rig({ phones = true, looked = true }: { phones?: boolean; looked?: boolean } = {}) {
  const w = await pushWorld();
  const { paths, clock, services } = w;
  const store = new CountedStore();
  const key = appleValue(appleKey() as AppleCredential);
  await store.write(PUSH_SECRETS.production, key);
  await store.write(PUSH_SECRETS.google, googleValue(googleKey() as GoogleCredential));
  const deps = { env: {}, paths, clock, run: async () => Promise.reject(new Error("no program runs")), pushNetwork: services.network, secretStore: store } as unknown as ContextDeps;
  const lines: string[] = [];
  const notifiers: PushNotifier[] = [];
  /** Another process, or this one after a restart. */
  const make = () => {
    const made = pushNotifier({ ...deps }, (line) => void lines.push(line));
    notifiers.push(made);
    return made;
  };
  const r = { now: make() };
  const [decisions, bus, queue] = [decisionStore(deps), eventBus(deps), pushQueue(deps)];
  await trackRegistry(paths).add(TRACK, new Date(clock.now()));
  let n = 0;
  const post = async (question: string, change: Record<string, unknown> = {}) => {
    const posted = { id: `d-${++n}`, track: "o/r#1", session: "klyro-manager-o-r-1", question, why: "w", evidence: [{ fact: "f", source: "s" }], options: [{ id: "a", label: "A", effect: "e", example: "x" }, { id: "b", label: "B", effect: "e", example: "x" }], recommended: "a", recommendedBecause: "b", meanwhile: "m", ...change };
    return (await decisions.post(posted)).decision.posted.id;
  };
  const mergeQuestion = (question = "Merge o/r#9?") => post(question, { id: `merge-o-r-9-${++n}`, session: "clerk", kind: "approval", askFirst: "merge", pr: "o/r#9" });
  const event = (type: NewEvent["type"], change: Partial<NewEvent> = {}, track = TRACK) => bus.append(track, [{ type, ticket: "o/r#2", detail: "MARKER detail", ...change }]);
  const failed = (pr = "o/r#9", change: Partial<NewEvent> = {}) => event("ci-failed", { pr, ...change });
  const ask = (ticket = "o/r#2") => event("worker-question", { ticket, session: "klyro-worker-x" });
  const pass = () => r.now.pass();
  /** Lets time go by and makes a pass. */
  const after = async (ms: number) => {
    clock.advance(ms);
    await pass();
  };
  /** The first pass that sees what is new, and the one that sends it. */
  const deliver = async () => {
    await pass();
    await after(MINUTE);
  };
  const sent = (host?: string) =>
    services.seen
      .filter((s) => (host === undefined ? s.host !== TOKEN_HOST : s.host === host))
      .map(({ host: to, body }) => {
        const json = JSON.parse(body);
        return to === FCM_HOST ? { title: json.message.notification.title as string, id: json.message.data.id as string } : { title: json.aps.alert.title as string, id: json.id as string };
      });
  const titles = (host = APPLE_HOST) => sent(host).map((s) => s.title);
  const file = async (): Promise<PushQueue> => JSON.parse(await readFile(queue.file, "utf8"));
  const setPush = (push: Record<string, boolean>, rest: Record<string, unknown> = {}) => writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: true }, push, ...rest }));
  const logFile = bus.fileFor(TRACK);
  const decisionFile = (id: string) => join(paths.stateDir, "decisions", `${id}.json`);
  const ios = phones ? await w.phone(IOS()) : undefined;
  const android = phones ? await w.phone(ANDROID()) : undefined;
  if (looked) await pass();
  ends.push(async () => {
    for (const made of notifiers) await made.stop();
    await vi.waitFor(() => expect(services.open, "connections left").toBe(0));
  });
  return { ...w, r, store, key, deps, lines, make, decisions, bus, queue, post, mergeQuestion, event, failed, ask, pass, after, deliver, sent, titles, file, setPush, logFile, decisionFile, ios, android };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const answer = (w: Rig, id: string) => w.decisions.answer(id, { chosen: "a", by: "cli" });

describe("what makes a push", () => {
  it.each<[string, (w: Rig) => Promise<unknown>, string]>([
    ["a decision", (w) => w.post("Which port?"), "Which port?"],
    ["a merge question, with its event", async (w) => [await w.mergeQuestion(), await w.event("merge-needs-approval", { pr: "o/r#9" })], "Merge o/r#9?"],
    ["a worker's question, with the clerk's reminder of it", async (w) => [await w.ask(), await w.event("worker-question", { detail: `${REMINDER}it waits` })], "A worker asks about o/r#2"],
    ["a failed CI run", (w) => w.failed(), "Checks failed on o/r#9"],
  ])("is %s: one to each phone, with a title and an id alone", async (_name, make, title) => {
    const w = await rig();
    await make(w);
    await w.deliver();
    await w.after(HOUR);
    const [push] = (await w.file()).pushes;
    const id = push?.id ?? "";
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(w.services.to(APPLE_HOST).map((s) => s.body)).toEqual([JSON.stringify({ aps: { alert: { title } }, id })]);
    expect(w.services.to(FCM_HOST).map((s) => s.body)).toEqual([JSON.stringify({ message: { token: "fake-test-token:one", notification: { title }, data: { id }, android: { ttl: "86400s" } } })]);
    expect((await w.queue.items(id, w.clock.now()))?.items).toHaveLength(1);
  });

  it("is only an event of the four kinds", async () => {
    const w = await rig();
    for (const type of ["claimed", "pr-opened", "worker-idle", "changes-requested"] as const) await w.event(type);
    await w.deliver();
    expect(w.sent()).toEqual([]);
  });

  it("each setting stops its own kind and no other, and what came meanwhile never goes out", async () => {
    const all = { decisions: "Which port?", merges: "Merge o/r#9?", questions: "A worker asks about o/r#2", failedChecks: "Checks failed on o/r#9" };
    for (const off of Object.keys(all) as (keyof typeof all)[]) {
      const w = await rig();
      await w.setPush({ [off]: false });
      const make = { decisions: () => w.post("Which port?"), merges: () => w.mergeQuestion(), questions: () => w.ask(), failedChecks: () => w.failed() };
      for (const name of Object.keys(all) as (keyof typeof all)[]) {
        await make[name]();
        await w.deliver();
        await w.after(MINUTE);
      }
      await w.setPush({});
      await w.after(HOUR);
      expect(w.titles(), off).toEqual(Object.entries(all).flatMap(([name, title]) => (name === off ? [] : [title])));
    }
  });

  it("does not send what waited when its setting is turned off, also once it is on again", async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.pass();
    await w.setPush({ decisions: false });
    await w.after(MINUTE);
    await w.setPush({});
    await w.after(MINUTE);
    expect(w.sent()).toEqual([]);
  });

  it("keeps a worker's text and an event's detail out of requests, the file and the log, and the file and the log without title, token and key", async () => {
    const w = await rig();
    await w.ask();
    await w.failed("MARKER pr");
    await w.failed("o/r#9", { session: "MARKER session" });
    await w.post("TITLE of a decision?");
    w.services.answer(APPLE_HOST, apple(400, "BadDeviceToken"));
    await w.deliver();
    expect(w.sent(APPLE_HOST)).toHaveLength(1);
    const kept = `${await readFile(w.queue.file, "utf8")}${w.lines.join("\n")}`;
    expect(kept + w.services.seen.map((s) => s.body).join("\n")).not.toContain("MARKER");
    for (const secret of ["TITLE", "fake-test-token", "abab", "PRIVATE KEY", "ABCDE12345"]) expect(kept).not.toContain(secret);
    expect(w.lines).toEqual(["push notifications: a push to a phone (iOS) ended without being accepted: BadDeviceToken"]);
    expect((await stat(w.queue.file)).mode & 0o777).toBe(0o600);
  });
});

describe("what was there before", () => {
  it.each(["without a file", "with a damaged file"])("is not sent, and what comes after the first look is (%s)", async (how) => {
    const w = await rig({ looked: false });
    for (let i = 0; i < 3; i += 1) await w.post(`Old ${i}?`);
    await w.failed();
    if (how === "with a damaged file") await writeFile(w.queue.file, '{"version":1}');
    await w.deliver();
    expect(w.sent()).toEqual([]);
    await w.post("New?");
    await w.deliver();
    expect(w.titles()).toEqual(["New?"]);
    expect(w.lines).toEqual(how === "with a damaged file" ? ["push notifications: the list of what waits was damaged, so it starts anew; what waited is not sent"] : []);
  });

  it("is not sent when the first phone registers, and without one there is no file, no folder and no read of the store", async () => {
    const w = await rig({ phones: false });
    await rm(join(w.paths.stateDir, "identity"), { recursive: true, force: true });
    await w.post("Old?");
    await w.deliver();
    await expect(stat(join(w.paths.stateDir, "identity"))).rejects.toThrow("ENOENT");
    expect(w.store.all).toBe(0);
    await w.phone(IOS());
    await w.deliver();
    expect(w.sent()).toEqual([]);
    await w.post("New?");
    await w.deliver();
    expect(w.titles()).toEqual(["New?"]);
    await w.signIn(false);
    await w.pass();
    await expect(stat(w.queue.file)).rejects.toThrow("ENOENT");
  });

  it("brings nothing old once a decision file and a log that the first look could not read can be read", async () => {
    const w = await rig({ looked: false });
    const id = await w.post("Old?");
    await w.failed();
    for (const file of [w.decisionFile(id), w.logFile]) await chmod(file, 0);
    await w.after(5_000);
    for (const file of [w.decisionFile(id), w.logFile]) await chmod(file, 0o600);
    await w.after(MINUTE);
    await w.after(MINUTE);
    expect(w.sent()).toEqual([]);
    await w.ask();
    await w.deliver();
    expect(w.titles()).toEqual(["A worker asks about o/r#2"]);
  });

  it("is sent once when it came while the server was down, events for a day", async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.ask("o/r#3");
    w.clock.advance(23 * HOUR);
    await w.ask("o/r#4");
    const other = parseTicketRef("o/r#5");
    await w.bus.append(other, [{ type: "worker-question", ticket: "o/r#6", detail: "x" }]);
    await trackRegistry(w.paths).add(other, new Date(w.clock.now()));
    w.clock.advance(2 * HOUR);
    w.r.now = w.make();
    await w.deliver();
    await w.after(HOUR);
    expect(w.titles()).toEqual(["Klyro: 1 decision, 2 questions"]);
  });
});

describe("a crash and a second process", () => {
  const states = async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.pass();
    w.clock.advance(MINUTE);
    return w;
  };

  it("sends a push that was saved and not sent once after the restart", async () => {
    const w = await states();
    const write = vi.spyOn(Object.getPrototypeOf(w.queue), "write");
    const saved: string[] = [];
    write.mockImplementation(async function (this: { file: string }, text: unknown) {
      saved.push(String(text));
      await writeFile(this.file, String(text));
    });
    await w.pass();
    write.mockRestore();
    const first = saved.find((text) => (JSON.parse(text) as PushQueue).pushes.length > 0);
    expect(w.sent(APPLE_HOST)).toHaveLength(1);
    // As if the process had ended between the save and the request.
    w.services.seen.length = 0;
    await writeFile(w.queue.file, first ?? "");
    w.r.now = w.make();
    await w.pass();
    await w.after(HOUR);
    expect(w.sent().map((s) => s.id)).toEqual(Array(2).fill((JSON.parse(first ?? "") as PushQueue).pushes[0]?.id));
  });

  it("sends a push again with its id when the results were not saved, and a finished one never", async () => {
    const w = await states();
    const ids = new Set<string>();
    const failing = vi.spyOn(Object.getPrototypeOf(w.queue), "write");
    let made = false;
    failing.mockImplementation(async function (this: { file: string }, text: unknown) {
      if (made) throw Object.assign(new Error("ENOSPC: no space left on device, open '/Users/MARKER/push-queue.json'"), { errno: -28, code: "ENOSPC", syscall: "open" });
      made = (JSON.parse(String(text)) as PushQueue).pushes.length > 0;
      await writeFile(this.file, String(text));
    });
    await w.pass();
    // The same process knows what it sent, and does not send it again.
    await w.after(5_000);
    expect(w.sent()).toHaveLength(2);
    failing.mockRestore();
    w.r.now = w.make();
    await w.pass();
    for (const { id } of w.sent()) ids.add(id);
    expect([w.sent().length, ids.size]).toEqual([4, 1]);
    w.r.now = w.make();
    await w.after(HOUR);
    expect(w.sent()).toHaveLength(4);
    expect(w.lines).toEqual(["push notifications: ENOSPC (open)"]);
  });

  it("sends each item once with two notifiers on one folder, and does nothing while another holds the lock", async () => {
    const w = await rig();
    const other = w.make();
    await w.post("Which port?");
    await w.failed();
    await Promise.all([w.pass(), other.pass()]);
    await other.pass();
    w.clock.advance(MINUTE);
    await withLock(w.queue.lock, { clock: w.clock, waitMs: 0 }, async () => {
      await w.pass();
      await w.failed("o/r#10");
    });
    expect(w.sent()).toEqual([]);
    for (let i = 0; i < 4; i += 1) {
      await Promise.all([other.pass(), w.pass()]);
      await w.after(MINUTE);
    }
    expect(w.titles()).toEqual(["Klyro: 1 decision, 2 failed checks"]);
    expect(w.lines).toEqual([]);
  });

  it("does not stand in the way of a run of the clerk while its lock is held", async () => {
    const w = await rig();
    let failed = 0;
    const program = buildProgram({ ...w.deps, env: { GITHUB_TOKEN: "t" }, github: { fetch: new FakeGitHub().fetch, throttle: false }, run: async () => ({ code: 1, stdout: "", stderr: "no server running" }), out: () => {}, fail: () => void (failed += 1), interactive: async () => 0, stdin: async () => "" });
    await trackRegistry(w.paths).remove(TRACK);
    await withLock(w.queue.lock, { clock: w.clock, waitMs: 0 }, async () => void (await program.parseAsync(["node", "klyro", "clerk"])));
    expect(failed).toBe(0);
  });

  it("says once that the file is damaged while the first look cannot finish", async () => {
    const w = await rig();
    await writeFile(w.queue.file, "{");
    const folder = join(w.paths.stateDir, "decisions");
    await w.post("Old?");
    await chmod(folder, 0);
    for (let i = 0; i < 3; i += 1) await w.after(5_000);
    await chmod(folder, 0o700);
    expect(w.lines.filter((line) => line.includes("damaged"))).toHaveLength(1);
    expect(w.lines).toHaveLength(2);
  });

  it("logs a failure once until a pass went well", async () => {
    const w = await rig();
    const config = await readFile(w.paths.configFile, "utf8");
    const fail = async () => {
      await writeFile(w.paths.configFile, "{");
      for (let i = 0; i < 3; i += 1) await w.after(5_000);
    };
    await fail();
    expect(w.lines).toHaveLength(1);
    await writeFile(w.paths.configFile, config);
    await w.after(5_000);
    await fail();
    expect(w.lines).toEqual([w.lines[0], w.lines[0]]);
  });
});

describe("files that cannot be read, and logs that change", () => {
  it("neither sends nor drops an item while its log cannot be read, and sends the others without it", async () => {
    const w = await rig();
    await w.failed();
    await w.pass();
    await chmod(w.logFile, 0);
    await w.event("claimed").catch(() => {});
    // The stamp is the same: the mode is not in it. Another line is, so the log is read again.
    await chmod(w.logFile, 0o600);
    await w.event("claimed");
    await chmod(w.logFile, 0);
    await w.after(5 * MINUTE);
    expect(w.sent()).toEqual([]);
    await w.post("Which port?");
    await w.deliver();
    expect(w.titles()).toEqual(["Which port?"]);
    await chmod(w.logFile, 0o600);
    await w.after(MINUTE);
    await w.after(MINUTE);
    expect(w.titles()).toEqual(["Which port?", "Checks failed on o/r#9"]);
  });

  it("sends what comes on another track while one track's log cannot be read, and that one's events once it can be", async () => {
    const w = await rig();
    const other = parseTicketRef("o/r#5");
    await trackRegistry(w.paths).add(other, new Date(w.clock.now()));
    await w.ask();
    await w.pass();
    // Written while the log cannot be read by the notifier: no pass runs in between.
    await w.ask("o/r#7");
    await chmod(w.logFile, 0);
    await w.event("worker-question", { ticket: "o/r#6" }, other);
    await w.deliver();
    expect(w.titles()).toEqual(["A worker asks about o/r#6"]);
    await chmod(w.logFile, 0o600);
    await w.after(MINUTE);
    await w.after(MINUTE);
    await w.after(HOUR);
    expect(w.titles()).toEqual(["A worker asks about o/r#6", "Klyro: 2 questions"]);
  });

  it("sends a decision once that could not be read when it came, though the folder did not change", async () => {
    const w = await rig();
    const id = await w.post("Which port?");
    await chmod(w.decisionFile(id), 0);
    await w.deliver();
    expect((await w.file()).decisions).toEqual([]);
    await chmod(w.decisionFile(id), 0o600);
    await w.after(MINUTE);
    await w.after(MINUTE);
    await w.after(HOUR);
    expect(w.titles()).toEqual(["Which port?"]);
  });

  it("keeps a push waiting while its only item cannot be read, and counts no try", async () => {
    const w = await rig();
    const id = await w.post("Which port?");
    w.services.answer(APPLE_HOST, apple(503));
    await w.deliver();
    const next = await w.post("Another?");
    await w.decisions.withdraw(next, "x");
    await chmod(w.decisionFile(id), 0);
    await w.after(20 * MINUTE);
    expect((await w.file()).pushes[0]?.clients.map((c) => c.tries)).toEqual([1]);
    await chmod(w.decisionFile(id), 0o600);
    await w.after(MINUTE);
    expect(w.titles()).toEqual(["Which port?", "Which port?"]);
  });

  const line = (id: number, at: number, ticket: string) => `${JSON.stringify({ id, at: new Date(at).toISOString(), type: "worker-question", track: formatTicketRef(TRACK), ticket, detail: "x" })}\n`;

  it.each(["replaced", "removed first"])("sends the events of a new log from after the last look, and none of the old one (%s)", async (how) => {
    const w = await rig();
    for (const ticket of ["o/r#20", "o/r#21", "o/r#22"]) await w.ask(ticket);
    await w.pass();
    await unlink(w.logFile);
    if (how === "removed first") await w.after(5_000);
    const now = w.clock.now();
    await writeFile(w.logFile, (how === "replaced" ? line(1, now - HOUR, "o/r#30") : "") + line(how === "replaced" ? 2 : 1, now + 1, "o/r#31"));
    await w.after(5_000);
    await w.after(MINUTE);
    await w.after(HOUR);
    expect(w.titles()).toEqual(["A worker asks about o/r#31"]);
  });

  it("sends what is left once of a log trimmed past the place", async () => {
    const w = await rig();
    await w.ask();
    await w.pass();
    w.clock.advance(MINUTE);
    const now = w.clock.now();
    await writeFile(w.logFile, line(50, now, "o/r#50") + line(51, now, "o/r#51"));
    await w.pass();
    await w.after(MINUTE);
    await w.after(HOUR);
    expect(w.titles()).toEqual(["Klyro: 3 questions"]);
  });

  it("reads nothing again and leaves the file as it is while nothing is new", async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.ask();
    await w.deliver();
    const reads = [vi.spyOn(Object.getPrototypeOf(w.decisions), "list"), vi.spyOn(Object.getPrototypeOf(w.decisions), "get"), vi.spyOn(Object.getPrototypeOf(w.bus), "read")];
    const state = async () => [await readFile(w.queue.file, "utf8"), (await stat(w.queue.file)).mtimeMs];
    const before = await state();
    for (let i = 0; i < 11; i += 1) await w.after(5_000);
    expect(await state()).toEqual(before);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    await w.after(5_000);
    expect((await w.file()).lookedAt).toBe(w.clock.now());
    vi.restoreAllMocks();
  });
});

describe("an item that ended", () => {
  const cases: [string, (w: Rig) => Promise<unknown>, (w: Rig, made: unknown) => Promise<unknown>][] = [
    ["a decision that was answered", (w) => w.post("Which port?"), (w, id) => answer(w, String(id))],
    ["a decision that was withdrawn", (w) => w.post("Which port?"), (w, id) => w.decisions.withdraw(String(id), "x")],
    ["a question whose ticket was merged", (w) => w.ask(), (w) => w.event("merged")],
    ["a question whose ticket was closed", (w) => w.ask(), (w) => w.event("ticket-closed", { ticket: "O/R#2" })],
    ["a failure whose pull request was closed", (w) => w.failed(), (w) => w.event("pr-closed", { pr: "o/r#9" })],
    ["a question of a track that is gone", (w) => w.ask(), (w) => trackRegistry(w.paths).remove(TRACK)],
  ];
  it.each(cases)("%s is not sent, before the push and before a later try", async (_name, make, end) => {
    const w = await rig();
    const made = await make(w);
    await w.pass();
    await end(w, made);
    await w.after(MINUTE);
    expect(w.sent()).toEqual([]);
    expect((await w.file()).waiting.items).toEqual([]);

    const later = await rig();
    const again = await make(later);
    later.services.answer(APPLE_HOST, apple(503));
    await later.deliver();
    await end(later, again);
    await later.after(HOUR);
    expect(later.sent(APPLE_HOST)).toHaveLength(1);
    expect((await later.file()).pushes[0]?.clients).toEqual([]);
  });

  it("a failure whose pull request failed again gives way to the newer one, and another ticket's end changes nothing", async () => {
    const w = await rig();
    await w.failed();
    await w.pass();
    await w.failed();
    await w.event("merged", { ticket: "o/r#77" });
    await w.after(MINUTE);
    await w.after(MINUTE);
    expect(w.titles()).toEqual(["Checks failed on o/r#9"]);
  });
});

describe("grouping", () => {
  it("makes one push of what comes within a minute, and its id gives all of it", async () => {
    const w = await rig();
    await w.post("One?");
    await w.pass();
    await w.after(20_000);
    await w.post("Two?");
    await w.mergeQuestion();
    await w.ask();
    await w.failed();
    await w.after(20_000);
    expect(w.sent()).toEqual([]);
    await w.after(20_000);
    await w.after(HOUR);
    expect(w.titles()).toEqual(["Klyro: 2 decisions, 1 merge, 1 question, 1 failed check"]);
    const items = (await w.queue.items(w.sent()[0]?.id ?? "", w.clock.now() - MINUTE))?.items;
    expect(items?.map((i) => i.kind).sort()).toEqual(["decision", "decision", "failed-checks", "merge", "question"]);
  });

  it("makes at most one push a minute of items that keep coming", async () => {
    const w = await rig();
    for (let i = 0; i < 60; i += 1) {
      await w.post(`Number ${i}?`);
      await w.after(5_000);
    }
    const { pushes } = await w.file();
    expect(pushes.length).toBeGreaterThan(2);
    for (const [i, push] of pushes.entries()) if (i > 0) expect(push.at - (pushes[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(MINUTE);
  });

  const many = async (w: Rig, n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push(await w.post(`Number ${i}?`));
    return ids;
  };

  it("lists 100 items and counts the others", async () => {
    const w = await rig();
    await many(w, 130);
    await w.deliver();
    expect(w.titles()).toEqual(["Klyro: 130 decisions"]);
    const found = await w.queue.items(w.sent()[0]?.id ?? "", w.clock.now());
    expect([found?.items.length, found?.more]).toEqual([100, 30]);
  });

  it("leaves out counted ones whose setting is off, for good, before the push and at a later try", async () => {
    const w = await rig();
    await many(w, 100);
    await w.pass();
    await w.failed();
    await w.failed("o/r#10");
    await w.after(5_000);
    expect((await w.file()).waiting.more?.counts).toEqual({ "failed-checks": 2 });
    await w.setPush({ failedChecks: false });
    await w.after(5_000);
    await w.setPush({});
    await w.failed("o/r#11");
    w.services.answer(APPLE_HOST, apple(503));
    await w.after(MINUTE);
    expect(w.titles()).toEqual(["Klyro: 100 decisions, 1 failed check"]);
    await w.setPush({ failedChecks: false });
    await w.after(5_000);
    await w.setPush({});
    await w.after(HOUR);
    expect(w.titles().slice(1)).toEqual(["Klyro: 100 decisions"]);
  });

  it("sends counted ones when every listed one ended, a single one with a group's title", async () => {
    const w = await rig();
    const ids = await many(w, 101);
    await w.pass();
    for (const { decision } of (await w.file()).waiting.items as { decision: string }[]) await answer(w, decision);
    expect(ids).toHaveLength(101);
    await w.after(MINUTE);
    expect(w.titles()).toEqual(["Klyro: 1 decision"]);
  });

  it("keeps 1,000 pushes for 7 days: the oldest finished one goes first, then the oldest", () => {
    const now = 100 * 24 * HOUR;
    const push = (id: number, open: boolean, at = now): MadePush => ({ id: String(id), at, items: [], more: {}, clients: open ? [{ client: "c", tries: 1, next: now }] : [] });
    const ids = (pushes: readonly MadePush[], limit?: number) => keptPushes(pushes, now, limit).map((p) => Number(p.id));
    const all = Array.from({ length: 1_001 }, (_, i) => push(i, i === 0));
    expect(ids(all)).toEqual([0, ...Array.from({ length: 999 }, (_, i) => i + 2)]);
    expect(ids([push(1, true), push(2, true)], 1)).toEqual([2]);
    expect(ids([push(1, true, now - 7 * 24 * HOUR), push(2, false, now - 7 * 24 * HOUR + 1)])).toEqual([2]);
  });
});

describe("quiet hours", () => {
  const night = { start: "23:00", end: "07:00" };
  const at = (w: Rig, day: number, hour: number, minute = 0) => (w.clock.time = Date.UTC(2026, 11, day, hour, minute));

  it("send nothing, and one push after them for what still waits", async () => {
    const w = await rig();
    await w.setPush({ quietHours: true }, { awayHours: night });
    at(w, 10, 23, 30);
    const first = await w.post("Early?");
    await w.pass();
    at(w, 11, 2);
    await w.post("Late?");
    await w.failed();
    await w.pass();
    at(w, 11, 6);
    await answer(w, first);
    await w.pass();
    expect((await w.file()).waiting.items).toHaveLength(2);
    at(w, 11, 6, 59);
    await w.pass();
    expect(w.sent()).toEqual([]);
    at(w, 11, 7);
    await w.pass();
    expect(w.titles()).toEqual(["Klyro: 1 decision, 1 failed check"]);
  });

  it("hold the later try of a push made before them, which keeps its id", async () => {
    const w = await rig();
    await w.setPush({ quietHours: true }, { awayHours: night });
    at(w, 10, 22, 58);
    await w.post("Which port?");
    w.services.answer(APPLE_HOST, apple(503));
    await w.deliver();
    at(w, 11, 3);
    await w.pass();
    expect(w.sent(APPLE_HOST)).toHaveLength(1);
    at(w, 11, 7);
    await w.pass();
    const [one, two] = w.sent(APPLE_HOST);
    expect(two).toEqual(one);
  });

  it.each<[string, Record<string, boolean>, unknown, boolean]>([
    ["with `klyro away on` outside them", { quietHours: true }, { start: "01:00", end: "02:00" }, true],
    ["without away hours", { quietHours: true }, null, false],
    ["with the setting off", {}, night, false],
  ])("hold nothing %s", async (_name, push, awayHours, away) => {
    const w = await rig();
    await w.setPush(push, { awayHours });
    if (away) await writeFile(join(w.paths.stateDir, "away"), "2026-12-10T12:00:00.000Z\n");
    at(w, 10, 23, 30);
    await w.post("Which port?");
    await w.deliver();
    expect(w.titles()).toEqual(["Which port?"]);
  });
});

describe("what follows a result", () => {
  const start = async (...acts: Act[]) => {
    const w = await rig();
    await w.post("Which port?");
    w.services.answer(APPLE_HOST, ...acts);
    await w.deliver();
    return w;
  };
  const entry = async (w: Rig) => (await w.file()).pushes[0]?.clients;

  it.each<[string, Act, string[]]>([
    ["delivered", { status: 200 }, []],
    ["dropped", apple(410, "Unregistered"), ["the phone's address is dead"]],
    ["failed", apple(400, "PayloadTooLarge"), ["PayloadTooLarge"]],
  ])("%s: the client is finished, and the other phone has its push", async (_name, act, ended) => {
    const w = await start(act);
    expect(await entry(w)).toEqual([]);
    await w.after(HOUR);
    expect([w.sent(APPLE_HOST).length, w.sent(FCM_HOST).length]).toEqual([1, 1]);
    expect(w.lines).toEqual(ended.map((text) => `push notifications: a push to a phone (iOS) ended without being accepted: ${text}`));
  });

  it("a push that send refuses to take: the client is finished, and no hold starts for the other phone or the next push", async () => {
    const w = await rig();
    await w.post("Which port?");
    vi.spyOn(PushSender.prototype, "send").mockRejectedValueOnce(new InvalidPushError("the title is not one a push can have"));
    await w.deliver();
    expect(await entry(w)).toEqual([]);
    expect(w.sent()).toHaveLength(1);
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]).toContain("the title is not one a push can have");
    await w.post("Another?");
    await w.deliver();
    expect(w.sent()).toHaveLength(3);
  });

  it("no key: the client is finished", async () => {
    const w = await rig();
    await w.store.delete(PUSH_SECRETS.production);
    await w.post("Which port?");
    await w.deliver();
    expect(await entry(w)).toEqual([]);
    expect([w.sent(APPLE_HOST).length, w.sent(FCM_HOST).length]).toEqual([0, 1]);
    expect(w.lines[0]).toContain("klyro push setup apple");
  });

  it("later: 1, 5, 15 and 60 minutes, or what the service asks for, and nothing after the fifth try", async () => {
    const waits: number[] = [];
    const w = await start(...Array<Act>(9).fill(apple(500, undefined, {})));
    let before = w.clock.now();
    // Apple's own faults ask for 15 minutes.
    for (const wait of [15, 15, 15, 60]) {
      waits.push(((await entry(w))?.[0]?.next ?? 0) - before);
      expect(waits.at(-1)).toBe(wait * MINUTE);
      await w.after(wait * MINUTE - 1);
      const sent = w.sent(APPLE_HOST).length;
      await w.after(1);
      expect(w.sent(APPLE_HOST)).toHaveLength(sent + 1);
      before = w.clock.now();
    }
    expect(await entry(w)).toEqual([]);
    await w.after(5 * HOUR);
    expect([w.sent(APPLE_HOST).length, w.sent(FCM_HOST).length, new Set(w.sent().map((s) => s.id)).size]).toEqual([5, 1, 1]);
    expect(w.lines).toHaveLength(1);
  });

  it("later: waits 1, 5, 15 and 60 minutes when the service asks for less", async () => {
    const w = await rig();
    await w.post("Which port?");
    w.services.answer(FCM_HOST, ...Array<Act>(5).fill({ status: 503 }));
    await w.deliver();
    for (const wait of [1, 5, 15, 60]) {
      expect((await entry(w))?.[0]?.next).toBe(w.clock.now() + wait * MINUTE);
      await w.after(wait * MINUTE);
    }
    expect([w.sent(FCM_HOST).length, w.sent(APPLE_HOST).length, (await entry(w))?.length]).toEqual([5, 1, 0]);
  });

  it("refused: tried again after 20 minutes, with a new JWT", async () => {
    const w = await start(apple(403, "InvalidProviderToken"));
    expect((await entry(w))?.[0]).toMatchObject({ tries: 1, next: w.clock.now() + 20 * MINUTE });
    await w.after(20 * MINUTE);
    const [one, two] = w.services.to(APPLE_HOST).map((s) => s.headers.authorization);
    expect(two).toBeDefined();
    expect(two).not.toBe(one);
    expect([w.sent(FCM_HOST).length, await entry(w)]).toEqual([1, []]);
  });

  it("gone: finished, or tried again once the client has another phone, and the try counts", async () => {
    for (const again of [false, true]) {
      const w = await rig();
      await w.post("Which port?");
      await w.pass();
      w.clock.advance(MINUTE);
      const { ios } = w;
      if (ios === undefined) throw new Error("no phone");
      const owner = { client: ios.client, family: ios.family };
      // The address changes between the start of the pass and the request.
      const get = w.store.readAll.bind(w.store);
      vi.spyOn(w.store, "readAll").mockImplementation(async () => {
        if (again) await w.identity.phones.register(owner, IOS("production", "cd"));
        else await w.identity.phones.remove(ios.client);
        return get();
      });
      await w.pass();
      vi.restoreAllMocks();
      expect(w.sent(APPLE_HOST)).toEqual([]);
      expect((await entry(w))?.[0]?.tries).toBe(1);
      await w.after(5_000);
      expect(await entry(w)).toHaveLength(again ? 1 : 0);
      await w.after(MINUTE);
      expect(w.services.to(APPLE_HOST).map((s) => s.path)).toEqual(again ? [`/3/device/${"cd".repeat(32)}`] : []);
      expect(w.lines).toEqual([]);
    }
  });

  it("a client revoked while an item waits, or between two tries, gets nothing more", async () => {
    for (const tried of [false, true]) {
      const w = await rig();
      await w.post("Which port?");
      await w.pass();
      w.services.answer(APPLE_HOST, apple(503));
      if (tried) await w.after(MINUTE);
      await w.identity.clients.remove(w.ios?.client ?? "");
      await w.after(HOUR);
      expect([w.sent(APPLE_HOST).length, w.sent(FCM_HOST).length]).toEqual([tried ? 1 : 0, 1]);
    }
  });
});

describe("a store that cannot be read", () => {
  it("holds every push for 10 minutes: the first keeps its id, and what comes in the holds is one new push after them", async () => {
    const w = await rig();
    await w.post("First?");
    await w.pass();
    w.store.data.failure = "locked";
    await w.after(MINUTE);
    const id = (await w.file()).pushes[0]?.id;
    for (let i = 0; i < 10; i += 1) {
      if (i === 2 || i === 5) await w.post(`Later ${i}?`);
      await w.after(3 * MINUTE);
    }
    expect(w.sent()).toEqual([]);
    expect((await w.file()).pushes.map((p) => [p.id, p.clients.map((c) => c.tries)])).toEqual([[id, [0, 0]]]);
    expect(w.lines).toHaveLength(1);
    w.store.data.failure = undefined;
    for (let i = 0; i < 4; i += 1) await w.after(3 * MINUTE);
    await w.after(5_000);
    expect(w.sent(APPLE_HOST).map((s) => [s.title, s.id === id])).toEqual([["First?", true], ["Klyro: 2 decisions", false]]);
    w.store.data.failure = "locked";
    await w.post("Again?");
    await w.deliver();
    expect(w.lines).toHaveLength(2);
  });

  const system = Object.assign(new Error("EACCES: permission denied, open '/Users/MARKER/secrets.json'"), { errno: -13, code: "EACCES", syscall: "open" });
  it.each<[string, unknown, string]>([
    ["the store's own error", new Refusal("the store is locked"), "the store is locked"],
    ["a system error without its path", system, "EACCES (open)"],
    ["the name alone of an error that can quote a value", new SyntaxError(`Unexpected token 'M', "MARKER key" is not valid JSON`), "SyntaxError"],
    ["nothing of an error whose name is a value too", Object.assign(new Error("MARKER key"), { name: "MARKER-key 1" }), "unknown error"],
    ["nothing of what is no error", "MARKER key", "unknown error"],
  ])("logs the cause of a hold: %s", async (_, error, cause) => {
    const w = await rig();
    await w.post("MARKER question?");
    await w.pass();
    vi.spyOn(w.store, "readAll").mockRejectedValue(error);
    await w.after(MINUTE);
    await w.after(11 * MINUTE);
    expect(w.sent()).toEqual([]);
    expect(w.lines).toEqual([`push notifications: a push could not be sent; Klyro waits 10 minutes before the next try: ${cause}`]);
  });

  it("is read once a pass for the keys and at most once for the titles, and the JWT is used again", async () => {
    const w = await rig();
    await w.post("Which port should it use?");
    await w.pass();
    expect(w.store.all).toBe(0);
    await w.after(MINUTE);
    expect(w.store.all).toBe(2);
    w.clock.advance(9 * MINUTE);
    await w.post("Another question?");
    await w.deliver();
    const jwts = w.services.to(APPLE_HOST).map((s) => s.headers.authorization);
    expect([jwts.length, new Set(jwts).size, w.services.to(TOKEN_HOST).length]).toEqual([2, 1, 1]);
  });
});

describe("a pass that takes time, and a clock that is set back", () => {
  it("sends an event that was written after the pass began and before its log was read", async () => {
    const w = await rig();
    await w.post("Something new?");
    const list = vi.spyOn(Object.getPrototypeOf(w.decisions), "list");
    list.mockImplementationOnce(async () => {
      w.clock.advance(1);
      await w.failed();
      return [];
    });
    await w.pass();
    await w.deliver();
    expect((await w.file()).waiting.items).toEqual([]);
    expect(w.titles()).toEqual(["Klyro: 1 decision, 1 failed check"]);
  });

  it("tries a push again though its next try is days ahead", async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.pass();
    w.services.answer(APPLE_HOST, { status: 503 });
    w.services.answer(FCM_HOST, { status: 503 });
    await w.after(MINUTE);
    const before = w.titles().length;
    w.clock.advance(-3 * 24 * 60 * MINUTE);
    await w.pass();
    expect([before, w.titles().length]).toEqual([1, 2]);
  });
});

describe("what the log says of what cannot be read", () => {
  it("names the cause of a log once, and again after it could be read", async () => {
    const w = await rig();
    const line = "push notifications: the decisions or the events of a track could not be read: EACCES (open)";
    for (const times of [1, 2]) {
      await w.event("claimed");
      await chmod(w.logFile, 0);
      for (let i = 0; i < 3; i += 1) await w.after(2 * MINUTE);
      expect(w.lines).toEqual(Array.from({ length: times }, () => line));
      await chmod(w.logFile, 0o600);
      await w.after(2 * MINUTE);
    }
  });

  it("tells of a hold again when the one before it ended with nothing to send", async () => {
    const w = await rig();
    const id = await w.post("First?");
    await w.pass();
    w.store.data.failure = "locked";
    await w.after(MINUTE);
    await answer(w, id);
    await w.after(11 * MINUTE);
    expect(w.lines).toHaveLength(1);
    await w.post("Second?");
    await w.deliver();
    expect(w.lines).toHaveLength(2);
  });

  it("holds no path of this machine when a dead address cannot be removed", async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.pass();
    vi.spyOn(Object.getPrototypeOf(w.identity.phones), "drop").mockRejectedValue(new Error("another klyro still holds /Users/MARKER/push-phones.json.lock"));
    w.services.answer(APPLE_HOST, apple(410, "Unregistered"));
    await w.after(MINUTE);
    expect(w.lines.join("\n")).toContain("still holds <path>");
    expect(w.lines.join("\n")).not.toContain("MARKER");
  });
});

describe("the server's stop", () => {
  const waiting = async () => {
    const w = await rig();
    await w.post("Which port?");
    await w.pass();
    w.clock.advance(MINUTE);
    return w;
  };

  it("sends no push after it, though Google's token came", async () => {
    const w = await waiting();
    let stopped: Promise<void> | undefined;
    w.services.answer(APPLE_HOST, { status: 200 });
    w.services.answer(TOKEN_HOST, () => {
      stopped = w.r.now.stop();
      return { status: 200, body: JSON.stringify({ access_token: "fake-access-token", expires_in: 3600 }) };
    });
    await w.pass();
    await stopped;
    expect(w.sent(FCM_HOST)).toEqual([]);
    expect((await w.file()).pushes[0]?.clients.find((c) => c.client === w.android?.client)?.tries).toBe(0);
    await w.after(HOUR);
    expect(w.sent(FCM_HOST)).toEqual([]);
  });

  it("cuts a request that hangs after 3 seconds, and the push goes out after the restart with its try not counted", async () => {
    const w = await waiting();
    w.services.answer(APPLE_HOST, "hang");
    w.services.answer(FCM_HOST, "hang");
    const passing = w.pass();
    await vi.waitFor(() => expect(w.sent()).toHaveLength(2));
    const stopped = w.r.now.stop();
    const cut = [...w.services.timers.values()].find((t) => t.ms === 3_000);
    expect(w.services.open).toBe(2);
    cut?.fn();
    await Promise.all([passing, stopped]);
    await vi.waitFor(() => expect(w.services.open).toBe(0));
    expect((await w.file()).pushes[0]?.clients.map((c) => c.tries)).toEqual([0, 0]);
    expect(w.lines).toEqual([]);
    w.r.now = w.make();
    await w.pass();
    expect(w.sent()).toHaveLength(4);
    expect(new Set(w.sent().map((s) => s.id)).size).toBe(1);
  });

  it("makes a pass at once and every 5 seconds until then", async () => {
    const w = await waiting();
    w.r.now.start();
    await vi.waitFor(() => expect(w.sent()).toHaveLength(2));
    const timer = () => [...w.services.timers].find(([, t]) => t.ms === 5_000);
    await vi.waitFor(() => expect(timer()).toBeDefined());
    await w.post("Another?");
    const [key, { fn }] = timer() ?? expect.fail("no timer");
    // The fake keeps a timer that went off.
    w.services.timers.delete(key);
    fn();
    await vi.waitFor(async () => expect((await w.file()).waiting.items).toHaveLength(1));
    await w.r.now.stop();
    expect(timer()).toBeUndefined();
  });
});
