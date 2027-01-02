import { describe, expect, it } from "vitest";
import {
  addressedId,
  changeIdentity,
  changeShortId,
  changeUrl,
  compareTickets,
  formatChangeRef,
  formatTicketRef,
  linearIssue,
  parseChangeRef,
  parseRepoText,
  parseTicketRef,
  REPO_KEY,
  sameChange,
  sameTicket,
  shortRef,
  ticketFromPathSegments,
  ticketIdentity,
  ticketPathSegments,
  ticketRepo,
  ticketRepoKey,
  ticketShortId,
  ticketUrl,
} from "../src/refs.js";
import { shortRef as shortRefOfNeeds } from "../src/web/needs.js";
import { TicketRefError, trackerName } from "../src/refs.js";
import { TicketRefError as GitHubTicketRefError } from "../src/github/refs.js";

const message = (text: string) => `"${text}" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link`;

describe("ticket and change refs", () => {
  it("round-trips the short form, and reads a link as the short form", () => {
    const short = parseTicketRef("Octo/App.x#12");
    expect(short).toEqual({ kind: "ticket", provider: "github", key: "Octo/App.x#12" });
    expect(formatTicketRef(short)).toBe("Octo/App.x#12");
    expect(formatTicketRef(parseTicketRef(" https://github.com/Octo/App.x/issues/12/?x=1#c "))).toBe("Octo/App.x#12");
    expect(formatTicketRef(parseTicketRef("https://github.com/Octo/App.x/issues/12"))).toBe("Octo/App.x#12");
  });

  it("reads a change from the same text as a ticket, and no /pull/ link", () => {
    const change = parseChangeRef("Octo/App#30");
    expect(change).toEqual({ kind: "change", provider: "github", key: "Octo/App#30" });
    expect(formatChangeRef(change)).toBe("Octo/App#30");
    expect(formatChangeRef(parseChangeRef("https://github.com/Octo/App/issues/30"))).toBe("Octo/App#30");
    expect(() => parseChangeRef("https://github.com/Octo/App/pull/30")).toThrow(TicketRefError);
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
  ])("refuses %s, with TicketRefError's message", (text) => {
    expect(() => parseTicketRef(text)).toThrow(new TicketRefError(text));
    expect(() => parseChangeRef(text)).toThrow(message(text));
  });

  it("keeps TicketRefError's message and name, the same class from src/refs.ts and src/github/refs.ts", () => {
    let caught: unknown;
    try {
      parseTicketRef("nope");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubTicketRefError);
    expect((caught as Error).message).toBe(message("nope"));
    expect((caught as Error).name).toBe("TicketRefError");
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
    // One repo can have tickets in both trackers, which share no numbering.
    const mixed = ["linear:acme:o/r:APP-1", "o/r#9", "linear:acme:o/r:APP-3", "o/r#2"].map(parseTicketRef);
    expect(mixed.sort(compareTickets).map(formatTicketRef)).toEqual(["o/r#2", "o/r#9", "linear:acme:o/r:APP-1", "linear:acme:o/r:APP-3"]);
  });

  it("builds the links the page shows", () => {
    const ticket = parseTicketRef("Octo/App#12");
    expect(ticketUrl(ticket)).toBe("https://github.com/Octo/App/issues/12");
    expect(changeUrl(parseChangeRef("Octo/App#30"))).toBe("https://github.com/Octo/App/pull/30");
  });
});

describe("trackerName", () => {
  it("names the tracker from the text's prefix, also of a text that is no ticket", () => {
    expect(["o/r#5", "linear:example:o/r:APP-5", "friction", ""].map(trackerName)).toEqual(["GitHub", "Linear", "GitHub", "GitHub"]);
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

describe("parseRepoText", () => {
  it("reads a repo's name in the shape of the config's keys, trimmed, in the case typed", () => {
    for (const text of ["o/r", "O/R", " Klyro-SH/klyro.sh ", "-x/_r", "a_b/r", "o/.."]) {
      const repo = parseRepoText(text);
      expect(repo).toBe(text.trim());
      expect(repo.toLowerCase()).toMatch(REPO_KEY);
    }
  });

  it("refuses any other text, escaped", () => {
    // The Kelvin sign lowercases to a k, which must not let it through.
    for (const text of ["", "o", "o/", "/r", "o/r/x", "o/r#2", "o/r\nx", "o.x/r", "o/\u212a", "https://github.com/o/r"]) {
      expect(() => parseRepoText(text), JSON.stringify(text)).toThrow("is not a repository: use owner/repo");
    }
    expect(() => parseRepoText("o/\u001b[31m")).toThrow(new Error('"o/\\u001b[31m" is not a repository: use owner/repo'));
  });
});

describe("addressedId", () => {
  const github = { provider: "github", key: "Octo/App.x#978" };
  it.each(["", "/", "/files", "?x=1", "#issuecomment-1", "/files?w=1#diff-1"])("reads the address of an issue and of a pull request followed by %j", (rest) => {
    expect(addressedId(`https://github.com/Octo/App.x/issues/978${rest}`)).toEqual(github);
    expect(addressedId(`https://github.com/Octo/App.x/pull/978${rest}`)).toEqual(github);
  });

  it.each(["https://linear.app/acme/issue/APP-123", "https://linear.app/Acme/issue/app-123/move-the-menu", "https://linear.app/acme/issue/APP-123?x=1", "https://linear.app/acme/issue/APP-123/title#comment-1"])("reads %s", (text) => {
    expect(addressedId(text)).toEqual({ provider: "linear", workspace: "acme", id: "APP-123" });
  });

  it.each([
    "",
    "o/r#978",
    "https://gitlab.com/o/r/issues/978",
    "http://github.com/o/r/issues/978",
    "https://github.com.evil.example/o/r/issues/978",
    "https://githubxcom/o/r/issues/978",
    "https://github.com@evil.example/o/r/issues/978",
    "https://me@github.com/o/r/issues/978",
    "https://evil.example/https://github.com/o/r/issues/978",
    " https://github.com/o/r/issues/978",
    "https://github.com/o/r/issues/0",
    "https://github.com/o/r/pull/0",
    "https://github.com/o/r/issues/978x",
    "https://github.com/o/r/issues/99999999999999999",
    "https://github.com/../r/issues/978",
    "https://github.com/-o/r/issues/978",
    "https://github.com/o/r/commit/0123456789abcdef",
    "http://linear.app/acme/issue/APP-123",
    "https://linear.app.evil.example/acme/issue/APP-123",
    "https://me@linear.app/acme/issue/APP-123",
    "https://linear.app/123/issue/APP-123",
    "https://linear.app/acme/issue/APP-0",
    "https://linear.app/acme/project/APP-123",
  ])("gives nothing for %j", (text) => {
    expect(addressedId(text)).toBeUndefined();
  });
});

describe("linearIssue", () => {
  it("gives a Linear ticket's workspace and id as its address does, and nothing for a GitHub ticket", () => {
    const ticket = parseTicketRef("linear:acme:o/r:app-123");
    expect(linearIssue(ticket)).toEqual({ workspace: "acme", id: "APP-123" });
    expect(addressedId(ticketUrl(ticket))).toEqual({ provider: "linear", ...linearIssue(ticket) });
    expect(linearIssue(parseTicketRef("o/r#123"))).toBeUndefined();
  });
});

describe("shortRef", () => {
  it("leaves the owner out, and is what needs.ts exports too", () => {
    expect([shortRef("klyro-sh/klyro#221"), shortRef("linear:acme:o/r:APP-123")]).toEqual(["klyro#221", "r:APP-123"]);
    expect(shortRefOfNeeds).toBe(shortRef);
  });
});
