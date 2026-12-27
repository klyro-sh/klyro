/** How the clerk follows a ticket that closed, on a tracker whose closed tickets do not show their last status. */
import { describe, expect, it } from "vitest";
import type { KlyroEvent } from "../src/events/bus.js";
import { mergedEventKey, settleClosed, statusBeforeClose } from "../src/pipeline/closed-tickets.js";
import { parseTicketRef } from "../src/refs.js";
import type { Ticket } from "../src/tickets/model.js";

const LINEAR = "linear:example:owner/app:APP-42";
const GITHUB = "owner/app#42";
const ticketOf = (ref: string, closed: boolean): Ticket => ({
  ref: parseTicketRef(ref), url: "", title: "", labels: [], status: closed ? "done" : "review", closed, askBeforeMerge: false, blockedBy: [], blockersUnread: 0,
});
const recordOf = (status: Ticket["status"]) => ({ track: "owner/app#1", status, closed: false, ciPending: false });

describe("statusBeforeClose", () => {
  it("gives the last open status of a Linear ticket that closed", () => {
    expect(statusBeforeClose(ticketOf(LINEAR, true), recordOf("review"))).toBe("review");
  });

  it("gives none for an open ticket, one never read open, one already done, or a GitHub ticket", () => {
    expect(statusBeforeClose(ticketOf(LINEAR, false), recordOf("review"))).toBeUndefined();
    expect(statusBeforeClose(ticketOf(LINEAR, true), undefined)).toBeUndefined();
    expect(statusBeforeClose(ticketOf(LINEAR, true), recordOf("done"))).toBeUndefined();
    expect(statusBeforeClose(ticketOf(GITHUB, true), recordOf("review"))).toBeUndefined();
  });
});

describe("settleClosed", () => {
  const settled = (ref: string, closed: boolean, run: { finished: boolean; pullsRead: boolean }) => {
    const known = recordOf("review");
    settleClosed(ticketOf(ref, closed), known, run);
    return [known.status, known.closed];
  };

  it("records a Linear ticket as done once the run finished it, or read a closed one's pull requests", () => {
    expect(settled(LINEAR, false, { finished: true, pullsRead: false })).toEqual(["done", true]);
    expect(settled(LINEAR, true, { finished: false, pullsRead: true })).toEqual(["done", true]);
  });

  it("keeps the last status while a closed ticket's pull requests are not read, of an open one, and of a GitHub ticket", () => {
    expect(settled(LINEAR, true, { finished: false, pullsRead: false })).toEqual(["review", false]);
    expect(settled(LINEAR, false, { finished: false, pullsRead: true })).toEqual(["review", false]);
    expect(settled(GITHUB, true, { finished: true, pullsRead: true })).toEqual(["review", false]);
  });
});

describe("mergedEventKey", () => {
  const none = { keyTaken: () => false, queued: [] };
  const baseTaken = { keyTaken: (key: string) => key === "merged:owner/app#81", queued: [] };
  const unread = async (): Promise<KlyroEvent[]> => { throw new Error("read"); };
  const sent = { id: 1, at: "", type: "merged", ticket: LINEAR, pr: "Owner/app#81", detail: "" } as KlyroEvent;

  it("names the ticket too, since one pull request can close several Linear tickets", async () => {
    const other = { ...sent, ticket: "linear:example:owner/app:APP-7" };
    expect(await mergedEventKey(ticketOf(LINEAR, true), "Owner/app#81", async () => [other], none)).toBe(`merged:owner/app#81:${LINEAR.toLowerCase()}`);
  });

  it("gives none when the log already has the event", async () => {
    expect(await mergedEventKey(ticketOf(LINEAR, true), "Owner/app#81", async () => [sent], none)).toBeUndefined();
  });

  it("does not read the log for the first GitHub ticket of a pull request", async () => {
    expect(await mergedEventKey(ticketOf(GITHUB, true), "Owner/app#81", unread, none)).toBe("merged:owner/app#81");
  });

  it("names a GitHub ticket too when another one took the pull request's key, also when the log cannot be read", async () => {
    const other = { ...sent, ticket: "owner/app#7" };
    const own = "merged:owner/app#81:owner/app#42";
    expect(await mergedEventKey(ticketOf(GITHUB, true), "Owner/app#81", async () => [other], baseTaken)).toBe(own);
    expect(await mergedEventKey(ticketOf(GITHUB, true), "Owner/app#81", unread, baseTaken)).toBe(own);
  });

  it("gives none when a GitHub ticket's own event took the key, in the log or still queued", async () => {
    const mine = { ...sent, ticket: GITHUB };
    expect(await mergedEventKey(ticketOf(GITHUB, true), "Owner/app#81", async () => [mine], baseTaken)).toBeUndefined();
    expect(await mergedEventKey(ticketOf(GITHUB, true), "Owner/app#81", unread, { ...baseTaken, queued: [mine] })).toBeUndefined();
  });

  it("fails for a Linear ticket when the log cannot be read, since a later run reads the ticket again", async () => {
    await expect(mergedEventKey(ticketOf(LINEAR, true), "Owner/app#81", unread, none)).rejects.toThrow("read");
  });
});
