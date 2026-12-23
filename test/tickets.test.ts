import { describe, expect, it } from "vitest";
import { isStartable, nextStartable, type Ticket, type Track, whyNotStartable } from "../src/tickets/model.js";
import { formatTicketRef, parseTicketRef, sameTicket } from "../src/refs.js";
import { KLYRO_LABELS, readStatus } from "../src/github/labels.js";
import { claimOrder } from "../src/tracks/claim-order.js";

describe("parseTicketRef", () => {
  it("reads the short form and a github.com link", () => {
    expect(parseTicketRef("octo/klyro#12").key).toBe("octo/klyro#12");
    expect(parseTicketRef(" https://github.com/octo/my.repo/issues/7?x=1 ").key).toBe("octo/my.repo#7");
    expect(formatTicketRef(parseTicketRef("a-b/c_d#3"))).toBe("a-b/c_d#3");
  });

  it("refuses anything else", () => {
    for (const bad of ["octo/klyro", "octo#1", "octo/klyro#0", "../x#1", "octo/..#1", "https://github.com/o/r/pull/1", "o/r#1 extra"]) {
      expect(() => parseTicketRef(bad), bad).toThrow(/is not an issue/);
    }
  });

  it("compares owner and repo without case", () => {
    expect(sameTicket(parseTicketRef("Octo/Klyro#1"), parseTicketRef("octo/klyro#1"))).toBe(true);
    expect(sameTicket(parseTicketRef("octo/klyro#1"), parseTicketRef("octo/klyro#2"))).toBe(false);
  });
});

describe("readStatus", () => {
  it("reads one status label, none as new, closed as done", () => {
    expect(readStatus(["bug", "klyro:ready"], false)).toEqual({ status: "ready" });
    expect(readStatus(["Klyro:Working"], false)).toEqual({ status: "working" });
    expect(readStatus(["bug"], false)).toEqual({ status: "new" });
    expect(readStatus(["klyro:ready"], true)).toEqual({ status: "done" });
  });

  it("flags several status labels and takes the most advanced", () => {
    const read = readStatus(["klyro:working", "klyro:ready"], false);
    expect(read.status).toBe("working");
    expect(read.problem).toMatch(/2 status labels/);
  });

  it("defines a valid label for every status and marker", () => {
    expect(KLYRO_LABELS.map((l) => l.name)).toContain("klyro:track");
    for (const label of KLYRO_LABELS) expect(label.color).toMatch(/^[0-9a-f]{6}$/);
  });
});

function ticket(n: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    ref: parseTicketRef(`o/r#${n}`),
    title: `t${n}`,
    url: "",
    closed: false,
    status: "ready",
    labels: [],
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
    ...fields,
  };
}

describe("startable tickets", () => {
  it("needs ready, open, clear labels and every blocker closed", () => {
    expect(isStartable(ticket(1))).toBe(true);
    expect(whyNotStartable(ticket(1, { status: "new" }))).toBe("status is new");
    expect(whyNotStartable(ticket(1, { closed: true }))).toBe("closed");
    expect(whyNotStartable(ticket(1, { statusProblem: "x" }))).toMatch(/labels/);
    expect(whyNotStartable(ticket(1, { blockersUnread: 1 }))).toBe("has 1 blocker Klyro cannot read");
    const blocked = ticket(1, { blockedBy: [{ ref: parseTicketRef("o/r#9"), closed: false }] });
    expect(whyNotStartable(blocked)).toBe("blocked by 1 open issue");
    const cleared = ticket(1, { blockedBy: [{ ref: parseTicketRef("o/r#9"), closed: true }] });
    expect(isStartable(cleared)).toBe(true);
  });

  it("picks the first startable ticket in sub-issue order, none on a closed track", () => {
    const order = claimOrder(new Map());
    const track: Track = {
      ref: parseTicketRef("o/r#100"),
      title: "T",
      url: "",
      closed: false,
      labelled: true,
      tickets: [ticket(1, { status: "working" }), ticket(2, { status: "new" }), ticket(3), ticket(4)],
      ticketsTruncated: false,
      fetchedAt: "",
    };
    expect(nextStartable(track, order)?.ref).toEqual(parseTicketRef("o/r#3"));
    expect(nextStartable({ ...track, closed: true }, order)).toBeUndefined();
    // An urgent ticket comes first, but only when it can start.
    const urgent = { ...track, tickets: [...track.tickets, ticket(5, { labels: ["klyro:urgent"], status: "new" }), ticket(6, { labels: ["Klyro:Urgent"] })] };
    expect(nextStartable(urgent, order)?.ref).toEqual(parseTicketRef("o/r#6"));
    // So does one others wait on, after an urgent one, and again only when it can start.
    const counted = claimOrder(new Map([["o/r#2", 9], ["o/r#4", 1]]));
    expect(nextStartable(track, counted)?.ref).toEqual(parseTicketRef("o/r#4"));
    expect(nextStartable(urgent, counted)?.ref).toEqual(parseTicketRef("o/r#6"));
    // The track keeps its own order.
    expect(track.tickets.map((t) => t.title)).toEqual(["t1", "t2", "t3", "t4"]);
  });
});
