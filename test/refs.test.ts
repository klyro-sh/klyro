import { describe, expect, it } from "vitest";
import {
  changeIdentity,
  changeShortId,
  changeUrl,
  compareTickets,
  formatChangeRef,
  formatTicketRef,
  parseChangeRef,
  parseTicketRef,
  sameChange,
  sameTicket,
  ticketChangesUrl,
  ticketFromPathSegments,
  ticketIdentity,
  ticketPathSegments,
  ticketRepo,
  ticketRepoKey,
  ticketShortId,
  ticketUrl,
} from "../src/refs.js";
import { IssueRefError } from "../src/github/refs.js";
import { formatIssueRef, fromChangeRef, fromTicketRef, IssueRefError as ShimError, parseIssueRef, sameIssue, toChangeRef, toTicketRef } from "../src/tickets/ref.js";

const message = (text: string) => `"${text}" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link`;

describe("ticket and change refs", () => {
  it("round-trips the short form, and reads a link as the short form", () => {
    const short = parseTicketRef("Octo/App.x#12");
    expect(short).toEqual({ kind: "ticket", provider: "github", key: "Octo/App.x#12" });
    expect(formatTicketRef(short)).toBe("Octo/App.x#12");
    expect(formatTicketRef(parseTicketRef(" https://github.com/Octo/App.x/issues/12/?x=1#c "))).toBe("Octo/App.x#12");
    expect(formatTicketRef(parseTicketRef("https://github.com/Octo/App.x/issues/12"))).toBe("Octo/App.x#12");
    // The key is what formatIssueRef(parseIssueRef(text)) gave.
    expect(parseTicketRef("o/r#1").key).toBe(formatIssueRef(parseIssueRef("o/r#1")));
  });

  it("reads a change from the same text as a ticket, and no /pull/ link", () => {
    const change = parseChangeRef("Octo/App#30");
    expect(change).toEqual({ kind: "change", provider: "github", key: "Octo/App#30" });
    expect(formatChangeRef(change)).toBe("Octo/App#30");
    expect(formatChangeRef(parseChangeRef("https://github.com/Octo/App/issues/30"))).toBe("Octo/App#30");
    expect(() => parseChangeRef("https://github.com/Octo/App/pull/30")).toThrow(IssueRefError);
  });

  it.each([
    "-o/r#1",
    "o/-r#1",
    "./r#1",
    "../r#1",
    "o/.#1",
    "o/..#1",
    "o/r#0",
    "o/r#9007199254740992",
    "github:o/r#1",
    "o/r#-1",
    "o/r#1.5",
    "o/r",
    "https://gitlab.com/o/r/issues/1",
    "http://github.com/o/r/issues/1",
    "https://github.com/-o/r/issues/1",
  ])("refuses %s, with IssueRefError's message", (text) => {
    expect(() => parseTicketRef(text)).toThrow(new IssueRefError(text));
    expect(() => parseChangeRef(text)).toThrow(message(text));
    expect(() => parseIssueRef(text)).toThrow(ShimError);
  });

  it("keeps IssueRefError's message and name, the same class through the old module", () => {
    let caught: unknown;
    try {
      parseTicketRef("nope");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ShimError);
    expect((caught as Error).message).toBe(message("nope"));
    expect((caught as Error).name).toBe("IssueRefError");
  });

  it("compares tickets and changes ignoring case", () => {
    expect(sameTicket(parseTicketRef("Octo/App#12"), parseTicketRef("octo/APP#12"))).toBe(true);
    expect(sameTicket(parseTicketRef("Octo/App#12"), parseTicketRef("octo/app#13"))).toBe(false);
    expect(sameTicket(parseTicketRef("a/b#1"), parseTicketRef("a/c#1"))).toBe(false);
    expect(ticketIdentity(parseTicketRef("Octo/App#12"))).toBe("octo/app#12");
    expect(ticketIdentity(parseTicketRef("Octo/App#12"))).toBe(ticketIdentity(parseTicketRef("https://github.com/octo/app/issues/12")));
    expect(changeIdentity(parseChangeRef("Octo/App#30"))).toBe("octo/app#30");
    expect(sameChange(parseChangeRef("Octo/App#30"), parseChangeRef("octo/app#30"))).toBe(true);
    expect(changeShortId(parseChangeRef("Octo/App#30"))).toBe("30");
  });

  it("names the repo as written and by its comparison key", () => {
    const ticket = parseTicketRef("Octo/App.x#12");
    expect(ticketRepo(ticket)).toBe("Octo/App.x");
    expect(ticketRepoKey(ticket)).toBe("octo/app.x");
    expect(ticketShortId(ticket)).toBe("12");
  });

  it("orders tickets by number, not by text", () => {
    const refs = ["o/r#10", "o/r#9", "o/r#100", "o/r#2"].map(parseTicketRef);
    expect(refs.sort(compareTickets).map(formatTicketRef)).toEqual(["o/r#2", "o/r#9", "o/r#10", "o/r#100"]);
    expect(compareTickets(parseTicketRef("o/r#5"), parseTicketRef("O/R#5"))).toBe(0);
  });

  it("builds the links the page shows", () => {
    const ticket = parseTicketRef("Octo/App#12");
    expect(ticketUrl(ticket)).toBe("https://github.com/Octo/App/issues/12");
    expect(changeUrl(parseChangeRef("Octo/App#30"))).toBe("https://github.com/Octo/App/pull/30");
    expect(ticketChangesUrl(ticket, "klyro/12")).toBe("https://github.com/Octo/App/pulls?q=is%3Apr%20head%3Aklyro%2F12");
  });
});

describe("path segments", () => {
  it("are the owner and repo in lower case and the number", () => {
    expect(ticketPathSegments(parseTicketRef("Octo/App.x#12"))).toEqual(["octo", "app.x", "12"]);
  });

  it("read back as the ticket", () => {
    const back = ticketFromPathSegments("github", ["octo", "app.x", "12"]);
    expect(back).toEqual({ kind: "ticket", provider: "github", key: "octo/app.x#12" });
    expect(sameTicket(back ?? parseTicketRef("x/y#1"), parseTicketRef("Octo/App.x#12"))).toBe(true);
  });

  it.each([
    [["o", "r"]],
    [["o", "r", "1", "x"]],
    [["-x", "r", "1"]],
    [["o", "-r", "1"]],
    [[".", "r", "1"]],
    [["o", "..", "1"]],
    [["o/x", "r", "1"]],
    [["", "r", "1"]],
    [["o", "r", "012"]],
    [["o", "r", "0"]],
    [["o", "r", ""]],
    [["o", "r", "-1"]],
    [["o", "r", "1e3"]],
    [["o", "r", "9007199254740992"]],
  ])("refuse %j", (segments) => {
    expect(ticketFromPathSegments("github", segments)).toBeUndefined();
  });

  it("never leave the folder they are joined under", () => {
    for (const text of ["o/r#1", "a.b/c_d-e#99", "O/R.x#12"]) {
      for (const segment of ticketPathSegments(parseTicketRef(text))) {
        expect(segment).not.toMatch(/^(\.|\.\.|-.*|)$/);
        expect(segment).not.toContain("/");
      }
    }
  });
});

describe("the IssueRef shim", () => {
  it("converts to and from ticket and change refs", () => {
    const issue = parseIssueRef("Octo/App#12");
    expect(toTicketRef(issue)).toEqual(parseTicketRef("Octo/App#12"));
    expect(fromTicketRef(toTicketRef(issue))).toEqual(issue);
    expect(toChangeRef(issue)).toEqual(parseChangeRef("Octo/App#12"));
    expect(fromChangeRef(toChangeRef(issue))).toEqual(issue);
    expect(sameIssue(issue, parseIssueRef("octo/app#12"))).toBe(true);
    expect(sameIssue(issue, parseIssueRef("octo/app#13"))).toBe(false);
  });
});
