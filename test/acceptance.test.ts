import { describe, expect, it } from "vitest";
import { resolveAcceptance } from "../src/pipeline/acceptance.js";
import type { Decision } from "../src/decisions/model.js";

type Stored = Pick<Decision, "posted" | "status" | "answer" | "acted">;

const AT = "2026-12-01T00:00:00.000Z";

function question(over: { status?: Stored["status"]; chosen?: string; acted?: boolean; session?: string } = {}): Stored {
  return {
    posted: { id: "accept-2-abc-9001-def", session: over.session ?? "clerk", kind: "approval" } as unknown as Decision["posted"],
    status: over.status ?? "open",
    ...(over.chosen !== undefined ? { answer: { chosen: over.chosen, note: "", at: AT, by: "page" as const } } : {}),
    ...(over.acted === true && over.chosen !== undefined ? { acted: { chosen: over.chosen, at: AT } } : {}),
  };
}

const open = { finishOnly: false, ticketClosed: false, settled: true };
const closed = { finishOnly: true, ticketClosed: true, settled: true };

describe("resolveAcceptance", () => {
  it("asks when nothing was asked yet, and keeps waiting on an open question", () => {
    expect(resolveAcceptance(undefined, open)).toEqual({ kind: "ask" });
    expect(resolveAcceptance(question(), open)).toEqual({ kind: "ask" });
  });

  it("asks again after a withdrawal, and after a decision the clerk did not ask", () => {
    expect(resolveAcceptance(question({ status: "withdrawn" }), open)).toEqual({ kind: "ask-again", foreign: false });
    expect(resolveAcceptance(question({ session: "worker" }), open)).toEqual({ kind: "ask-again", foreign: true });
  });

  it("finishes on a signed accept, and holds on any other signed answer", () => {
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept" }), open)).toEqual({ kind: "finish" });
    expect(resolveAcceptance(question({ status: "answered", chosen: "hold" }), open)).toEqual({ kind: "hold", chosen: "hold" });
  });

  it("does nothing on an unsigned answer, whatever was chosen", () => {
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept" }), { ...open, settled: false })).toEqual({ kind: "none", unsigned: true });
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept" }), { ...closed, settled: false })).toEqual({ kind: "none", unsigned: true });
  });

  it("asks again on an acted answer for a ticket open in review again", () => {
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept", acted: true }), open)).toEqual({ kind: "ask-again", foreign: false });
    expect(resolveAcceptance(question({ status: "answered", chosen: "hold", acted: true }), open)).toEqual({ kind: "ask-again", foreign: false });
  });

  it("finishes a closed ticket on an accept, acted or not, and never asks or holds it", () => {
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept", acted: true }), closed)).toEqual({ kind: "finish" });
    expect(resolveAcceptance(question({ status: "answered", chosen: "accept" }), closed)).toEqual({ kind: "finish" });
    for (const stored of [undefined, question(), question({ status: "withdrawn" }), question({ session: "worker" }), question({ status: "answered", chosen: "hold" })]) {
      expect(resolveAcceptance(stored, closed)).toEqual({ kind: "none", unsigned: false });
    }
  });
});
