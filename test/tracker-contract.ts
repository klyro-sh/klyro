/**
 * The tracker contract: what every `Tracker` (src/tracker/tracker.ts) must do,
 * written only against that interface. A new tracker implements `Tracker` and
 * passes `trackerContract`, run from its own test file with a world that seeds
 * its tickets and acts as other accounts would. test/tracker-contract.test.ts
 * runs it against GitHubTracker over FakeGitHub and against FakeTracker.
 *
 * Every case runs on a fresh world, on repo Zed/App. Cases seed numbers 100
 * and up, and seed all their tickets before they create any, so a created
 * number never meets a seeded one.
 */
import { describe, expect, it } from "vitest";
import { compareTickets, parseTicketRef, sameTicket, ticketUrl, type TicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { RESULT_MARKER } from "../src/tickets/brief.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { isUrgent, marksFor } from "../src/tracker/marks.js";
import { StatusConflictError, TicketNotFoundError, type Tracker } from "../src/tracker/tracker.js";

/** A ticket a world puts in place, as another account or an earlier run would have left it. */
export interface SeedTicket {
  title?: string | undefined;
  body?: string | undefined;
  closed?: boolean | undefined;
  /** The status marks the ticket carries; none by default. */
  statuses?: readonly TicketStatus[] | undefined;
  track?: boolean | undefined;
  askBeforeMerge?: boolean | undefined;
  /** The world's owner by default. */
  author?: string | undefined;
  /** Who last edited the body; nobody by default. */
  editedBy?: string | undefined;
  /** Keys of the tickets that block this one, in order. */
  blockedBy?: readonly string[] | undefined;
  /** Blockers the tracker counts but does not list. */
  hiddenBlockers?: number | undefined;
}

/** A tracker and the hooks that act on it from outside, as another account would. */
export interface TrackerWorld {
  tracker: Tracker;
  /** The login the tracker reads and writes with. */
  owner: string;
  seed(key: string, ticket?: SeedTicket): TicketRef;
  /** Whether the tracker gives the text of each edit of a body. */
  hasBodyHistory: boolean;
  /** Changes a ticket's body. */
  editBodyAs(ref: TicketRef, login: string, body: string): void;
  commentAs(ref: TicketRef, login: string, body: string): { id: number };
  /** The name `readConversation` shows for an account: to be read, and not always what `owner()` gives. */
  shownName(login: string): string;
  editCommentAs(ref: TicketRef, id: number, login: string, body: string): void;
}

export interface TrackerCase {
  readonly name: string;
  run(world: TrackerWorld): Promise<void>;
}

const REPO = { owner: "Zed", repo: "App" } as const;

/** What a promise rejected with; fails when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.fail("expected a rejection, but it resolved"),
    (error: unknown) => error,
  );
}

async function expectStatusConflict(promise: Promise<unknown>, message?: RegExp): Promise<void> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(StatusConflictError);
  if (message !== undefined) expect((error as Error).message).toMatch(message);
}

function expectSame(actual: TicketRef | undefined, expected: TicketRef): void {
  expect(actual).toBeDefined();
  expect(sameTicket(actual as TicketRef, expected), `${actual?.key} is ${expected.key}`).toBe(true);
}

async function expectBlockers(tracker: Tracker, ticket: TicketRef, blockers: readonly TicketRef[]): Promise<void> {
  const { blockedBy } = (await tracker.readTicket(ticket)).ticket;
  expect(blockedBy).toHaveLength(blockers.length);
  for (const [i, blocker] of blockers.entries()) expectSame(blockedBy[i]?.ref, blocker);
}

export const TRACKER_CASES: readonly TrackerCase[] = [
  {
    name: "owner",
    async run(world) {
      expect(await world.tracker.owner()).toBe(world.owner);
    },
  },
  {
    name: "create unlinked",
    async run({ tracker }) {
      const { ref, url } = await tracker.createUnlinked(REPO, "A title", "A body");
      expect(url).toBe(ticketUrl(ref));
      expect(await tracker.readText(ref)).toEqual({ title: "A title", body: "A body", closed: false, status: { status: "new" } });
    },
  },
  {
    name: "create follow-up",
    async run({ tracker, owner }) {
      const { ref, url } = await tracker.createFollowUp(REPO, "A title", "A body\n\nof two parts");
      expect(url).toBe(ticketUrl(ref));
      expect(await tracker.readText(ref)).toEqual({ title: "A title", body: "A body\n\nof two parts", closed: false, status: { status: "new" } });
      const { ticket, parent } = await tracker.readTicket(ref);
      expect(ticket.labels).toEqual([]);
      expect(parent).toBeUndefined();
      const listed = await tracker.listOpenBy(REPO, owner, "2026-01-01T00:00:00Z");
      expect(listed).toHaveLength(1);
      expectSame(listed[0]?.ref, ref);
      expect(listed[0]).toMatchObject({ body: "A body\n\nof two parts", url });
    },
  },
  {
    name: "track marks",
    async run({ tracker }) {
      const { ref } = await tracker.createUnlinked(REPO, "Track", "");
      await tracker.markTrack(ref);
      const track = await tracker.readTrack(ref, () => Date.UTC(2026, 11, 10, 12));
      expectSame(track.ref, ref);
      expect(track).toMatchObject({
        labelled: true,
        tickets: [],
        ticketsTruncated: false,
        closed: false,
        url: ticketUrl(ref),
        fetchedAt: "2026-12-10T12:00:00.000Z",
      });
      await tracker.unmarkTrack(ref);
      expect((await tracker.readTrack(ref, () => 0)).labelled).toBe(false);
      await expect(tracker.unmarkTrack(ref)).resolves.toBeUndefined();
    },
  },
  {
    name: "tickets on a track",
    async run({ tracker }) {
      const { ref: track } = await tracker.createUnlinked(REPO, "Track", "");
      const first = await tracker.createTicket(track, REPO, "First", "one");
      const second = await tracker.createTicket(track, REPO, "Second", "two");
      const read = await tracker.readTrack(track, () => 0);
      expect(read.tickets).toHaveLength(2);
      for (const [ticket, ref, title] of [
        [read.tickets[0], first, "First"],
        [read.tickets[1], second, "Second"],
      ] as const) {
        expectSame(ticket?.ref, ref);
        expect(ticket).toMatchObject({ title, status: "new", closed: false, blockedBy: [], blockersUnread: 0, askBeforeMerge: false });
        expect(ticket?.statusProblem).toBeUndefined();
      }
      expectSame((await tracker.readTicket(first)).parent, track);

      const { ref: loose } = await tracker.createUnlinked(REPO, "Loose", "");
      expect((await tracker.readTicket(loose)).parent).toBeUndefined();
      await tracker.linkTicket(track, loose);
      expectSame((await tracker.readTicket(loose)).parent, track);
      const after = await tracker.readTrack(track, () => 0);
      expect(after.tickets).toHaveLength(3);
      expectSame(after.tickets.at(-1)?.ref, loose);
    },
  },
  {
    name: "set status",
    async run({ tracker }) {
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "");
      await tracker.setStatus(ref, "ready");
      expect((await tracker.readText(ref)).status).toEqual({ status: "ready" });
      const { ticket } = await tracker.readTicket(ref);
      expect(marksFor(ref.provider).marked(ticket)).toEqual(["ready"]);
    },
  },
  {
    name: "urgent mark",
    async run({ tracker }) {
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "");
      await tracker.setStatus(ref, "ready");
      const read = async () => {
        const { ticket } = await tracker.readTicket(ref);
        return { urgent: isUrgent(ticket), status: ticket.status, problem: ticket.statusProblem };
      };
      const setUrgent = async (on: boolean) => tracker.setUrgent((await tracker.readTicket(ref)).ticket, on);
      await setUrgent(true);
      expect(await read()).toEqual({ urgent: true, status: "ready", problem: undefined });
      await setUrgent(false);
      expect(await read()).toEqual({ urgent: false, status: "ready", problem: undefined });
      await expect(setUrgent(false)).resolves.toBeUndefined();
    },
  },
  {
    name: "status from guard",
    async run({ tracker }) {
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "");
      await expectStatusConflict(tracker.setStatus(ref, "working", { from: ["ready"] }), /is new, not ready/);
      expect((await tracker.readText(ref)).status).toEqual({ status: "new" });
      await tracker.setStatus(ref, "ready");
      await tracker.setStatus(ref, "working", { from: ["ready"] });
      expect((await tracker.readText(ref)).status).toEqual({ status: "working" });
    },
  },
  {
    name: "two status marks",
    async run(world) {
      const ref = world.seed("Zed/App#100", { statuses: ["ready", "working"] });
      const { ticket } = await world.tracker.readTicket(ref);
      expect(ticket.status).toBe("working");
      expect(ticket.statusProblem).toBeDefined();
      const { status } = await world.tracker.readText(ref);
      expect(status.status).toBe("working");
      expect(status.problem).toBeDefined();
      await expectStatusConflict(world.tracker.setStatus(ref, "review", { from: ["working"] }));
    },
  },
  {
    name: "closed ticket",
    async run({ tracker }) {
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "");
      await tracker.closeTicket(ref);
      const text = await tracker.readText(ref);
      expect(text.closed).toBe(true);
      expect(text.status).toEqual({ status: "done" });
      const { ticket } = await tracker.readTicket(ref);
      expect(ticket.closed).toBe(true);
      expect(ticket.status).toBe("done");
      await expectStatusConflict(tracker.setStatus(ref, "ready"), /is closed/);
      await expect(tracker.setStatus(ref, "done")).resolves.toBeUndefined();
    },
  },
  {
    name: "body and editor",
    async run(world) {
      const { tracker, owner } = world;
      const edited = world.seed("Zed/App#100", { body: "old", editedBy: "mallory" });
      const authored = world.seed("Zed/App#101", { body: "theirs", author: "mallory" });
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "first");
      await tracker.writeBody(ref, "second");
      expect((await tracker.readText(ref)).body).toBe("second");
      const brief = await tracker.readBrief(ref);
      expect(brief.body).toBe("second");
      expect(brief.editor).toBe(owner);
      expect(brief.viewer).toBe(owner);
      expect(brief.author).toBe(owner);

      expect(await tracker.readBrief(edited)).toMatchObject({ editor: "mallory", author: owner });
      expect(await tracker.readBrief(authored)).toMatchObject({ editor: "mallory", author: "mallory" });
      // Many at once: what the single read gives, in the order asked, and a missing ticket fails alone.
      const missing = parseTicketRef("Zed/App#9999");
      const many = await tracker.readBriefs([edited, missing, ref]);
      expect(many.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
      expect(many[0]).toEqual({ status: "fulfilled", value: await tracker.readBrief(edited) });
      expect(many[2]).toEqual({ status: "fulfilled", value: brief });
      await tracker.writeBody(edited, "new");
      expect((await tracker.readBrief(edited)).editor).toBe(owner);
    },
  },
  {
    name: "body history",
    async run(world) {
      const { tracker, owner } = world;
      const edited = world.seed("Zed/App#100", { body: "seeded", editedBy: "mallory" });
      const authored = world.seed("Zed/App#101", { body: "theirs", author: "mallory" });
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "first");
      await tracker.writeBody(ref, "second");
      world.editBodyAs(ref, "mallory", "third");
      const read = async (ticket: TicketRef) => {
        const { body, viewer, edits } = await tracker.readBodyHistory(ticket);
        expect(viewer).toBe(owner);
        return { body, edits: edits.map((edit) => [edit.body, edit.editor?.login, edit.editor?.isUser]) };
      };
      const history = (...edits: unknown[]) => (world.hasBodyHistory ? edits : []);
      expect(await read(ref)).toEqual({ body: "third", edits: history(["third", "mallory", true], ["second", owner, true], ["first", owner, true]) });
      expect(await read(authored)).toEqual({ body: "theirs", edits: history(["theirs", "mallory", true]) });
      // What was there before the seeded edit is not known.
      expect(await read(edited)).toEqual({ body: "seeded", edits: history(["seeded", "mallory", true], [undefined, owner, true]) });
    },
  },
  {
    name: "result comment",
    async run(world) {
      const { tracker } = world;
      const { ref } = await tracker.createUnlinked(REPO, "Ticket", "");
      const a = await tracker.comment(ref, "plain");
      const b = await tracker.comment(ref, "another");
      expect(typeof a.id).toBe("number");
      expect(typeof a.url).toBe("string");
      expect(a.id).not.toBe(b.id);
      expect(await tracker.readResult(ref)).toBeUndefined();

      await tracker.comment(ref, `${RESULT_MARKER}\nfirst`);
      const secondBody = `${RESULT_MARKER}\nsecond`;
      const second = await tracker.comment(ref, secondBody);
      const expected = { id: second.id, url: second.url, body: secondBody };
      expect(await tracker.readResult(ref)).toEqual(expected);

      await tracker.comment(ref, `a note\n${RESULT_MARKER}`);
      expect(await tracker.readResult(ref)).toEqual(expected);
      world.commentAs(ref, "mallory", `${RESULT_MARKER}\nmallory's`);
      expect(await tracker.readResult(ref)).toEqual(expected);

      const forged = `${RESULT_MARKER}\nforged`;
      world.editCommentAs(ref, second.id, "mallory", forged);
      expect(forged.split("\n")[0]).toBe(RESULT_MARKER);
      expect(await tracker.readResult(ref)).toBeUndefined();
    },
  },
  {
    name: "conversation",
    async run(world) {
      const { tracker, owner } = world;
      const ref = world.seed("Zed/App#100", { title: "A title", body: "A body\n\nof two parts" });
      const silent = world.seed("Zed/App#101", { title: "Silent", body: "", closed: true });
      await tracker.comment(ref, "first\nof two lines");
      world.commentAs(ref, "mallory", "second");
      const { comments, ...rest } = await tracker.readConversation(ref);
      expect(rest).toEqual({ title: "A title", body: "A body\n\nof two parts", closed: false });
      expect(comments.map(({ author, body }) => ({ author, body }))).toEqual([
        { author: world.shownName(owner), body: "first\nof two lines" },
        { author: world.shownName("mallory"), body: "second" },
      ]);
      for (const { url } of comments) expect(url).toMatch(/^https:\/\//);
      expect(await tracker.readConversation(silent)).toEqual({ title: "Silent", body: "", closed: true, comments: [] });
    },
  },
  {
    name: "list open by creator",
    async run(world) {
      const { tracker, owner } = world;
      world.seed("Zed/App#100", { author: "mallory" });
      world.seed("Zed/App#101", { closed: true });
      const a = await tracker.createUnlinked(REPO, "A", "body a");
      const b = await tracker.createUnlinked(REPO, "B", "body b");
      const listed = (await tracker.listOpenBy(REPO, owner, "2026-01-01T00:00:00Z")).sort((x, y) => compareTickets(x.ref, y.ref));
      expect(listed).toHaveLength(2);
      for (const [item, made, title, body] of [
        [listed[0], a, "A", "body a"],
        [listed[1], b, "B", "body b"],
      ] as const) {
        expectSame(item?.ref, made.ref);
        expect(item).toMatchObject({ title, author: owner });
        expect(item?.body).toBe(body);
        expect(item?.url).toBe(made.url);
      }
      expect(await tracker.listOpenBy(REPO, owner, "2099-01-01T00:00:00Z")).toEqual([]);
    },
  },
  {
    name: "blockers",
    async run(world) {
      const closed = world.seed("Zed/App#100", { closed: true });
      const open = world.seed("Zed/App#101");
      const blocked = world.seed("Zed/App#102", { blockedBy: ["Zed/App#100", "Zed/App#101"] });
      world.seed("Zed/App#103");
      const hidden = world.seed("Zed/App#104", { blockedBy: ["Zed/App#103"], hiddenBlockers: 2 });

      const { ticket } = await world.tracker.readTicket(blocked);
      expect(ticket.blockedBy).toHaveLength(2);
      expectSame(ticket.blockedBy[0]?.ref, closed);
      expect(ticket.blockedBy[0]?.closed).toBe(true);
      expectSame(ticket.blockedBy[1]?.ref, open);
      expect(ticket.blockedBy[1]?.closed).toBe(false);
      expect(ticket.blockersUnread).toBe(0);
      expect((await world.tracker.readTicket(hidden)).ticket.blockersUnread).toBe(2);
    },
  },
  {
    name: "create track",
    async run({ tracker }) {
      const { ref, url } = await tracker.createTrack(REPO, "A track", "Its goal\n\nin two parts");
      expect(url).toBe(ticketUrl(ref));
      expect(await tracker.readText(ref)).toMatchObject({ title: "A track", body: "Its goal\n\nin two parts", closed: false });
      expect(await tracker.readTrack(ref, () => 0)).toMatchObject({ labelled: true, tickets: [] });
      const { ticket, parent } = await tracker.readTicket(ref);
      expect(ticket.labels).toEqual([marksFor(ref.provider).track]);
      expect(parent).toBeUndefined();
    },
  },
  {
    name: "add a blocker",
    async run(world) {
      const blocker = world.seed("Zed/App#100");
      const ticket = world.seed("Zed/App#101");
      expect(await world.tracker.addBlocker(ticket, blocker)).toBe(true);
      await expectBlockers(world.tracker, ticket, [blocker]);
      await expectBlockers(world.tracker, blocker, []);
    },
  },
  {
    name: "add a blocker again",
    async run(world) {
      const blocker = world.seed("Zed/App#100");
      const ticket = world.seed("Zed/App#101");
      await world.tracker.addBlocker(ticket, blocker);
      expect(await world.tracker.addBlocker(ticket, blocker)).toBe(false);
      await expectBlockers(world.tracker, ticket, [blocker]);
    },
  },
  {
    name: "a ticket does not block itself",
    async run(world) {
      const ticket = world.seed("Zed/App#100");
      expect(await rejection(world.tracker.addBlocker(ticket, ticket))).toBeInstanceOf(Refusal);
      await expectBlockers(world.tracker, ticket, []);
    },
  },
  {
    name: "a blocker is not blocked by its ticket",
    async run(world) {
      const blocker = world.seed("Zed/App#100");
      const ticket = world.seed("Zed/App#101", { blockedBy: ["Zed/App#100"] });
      expect(await rejection(world.tracker.addBlocker(blocker, ticket))).toBeInstanceOf(Refusal);
      await expectBlockers(world.tracker, ticket, [blocker]);
      await expectBlockers(world.tracker, blocker, []);
    },
  },
  {
    name: "a blocker or ticket that is not found",
    async run(world) {
      const known = world.seed("Zed/App#100");
      const missing = parseTicketRef(known.key.replace("100", "999"));
      for (const [ticket, blocker] of [[known, missing], [missing, known]] as const) {
        const error = await rejection(world.tracker.addBlocker(ticket, blocker));
        expect(error).toBeInstanceOf(TicketNotFoundError);
        expectSame((error as TicketNotFoundError).ref, missing);
      }
      await expectBlockers(world.tracker, known, []);
    },
  },
  {
    name: "ask before merge",
    async run(world) {
      const ask = world.seed("Zed/App#100", { askBeforeMerge: true });
      const track = world.seed("Zed/App#101", { track: true });
      expect((await world.tracker.readTicket(ask)).ticket.askBeforeMerge).toBe(true);
      expect((await world.tracker.readTrack(track, () => 0)).labelled).toBe(true);
    },
  },
  {
    name: "not found",
    async run({ tracker }) {
      const ref = parseTicketRef("Zed/App#999");
      const reads: Array<[string, () => Promise<unknown>]> = [
        ["readTrack", () => tracker.readTrack(ref, () => 0)],
        ["readTicket", () => tracker.readTicket(ref)],
        ["readText", () => tracker.readText(ref)],
        ["readConversation", () => tracker.readConversation(ref)],
        ["readBrief", () => tracker.readBrief(ref)],
        ["readBodyHistory", () => tracker.readBodyHistory(ref)],
        ["readResult", () => tracker.readResult(ref)],
      ];
      for (const [name, read] of reads) {
        const error = await rejection(read());
        expect(error, name).toBeInstanceOf(TicketNotFoundError);
        expectSame((error as TicketNotFoundError).ref, ref);
      }
    },
  },
];

/** One describe per tracker, one test per case, each on a fresh world. */
export function trackerContract(label: string, make: () => TrackerWorld | Promise<TrackerWorld>): void {
  describe(label, () => {
    for (const c of TRACKER_CASES) {
      it(c.name, async () => {
        await c.run(await make());
      });
    }
  });
}
