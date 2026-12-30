import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { RESULT_MARKER } from "../src/tickets/brief.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { marksFor } from "../src/tracker/marks.js";
import { createTrackers } from "../src/tracker/registry.js";
import type { BodyHistory, ResultComment, SetStatusOptions, TicketBrief, TicketConversation } from "../src/tracker/tracker.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeTracker } from "./fake-tracker.js";
import { TRACKER_CASES, trackerContract, type SeedTicket, type TrackerWorld } from "./tracker-contract.js";

/** GitHubTracker over FakeGitHub, through the real Octokit client. */
function githubWorld(): TrackerWorld {
  const gh = new FakeGitHub();
  const tracker = createTrackers(createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} })).github;
  const owner = gh.viewer;
  const marks = marksFor("github");
  return {
    tracker,
    owner,
    seed(key: string, t: SeedTicket = {}): TicketRef {
      const labels = (t.statuses ?? []).map((status) => marks.status(status));
      if (t.track === true) labels.push(marks.track);
      if (t.askBeforeMerge === true) labels.push(marks.askBeforeMerge);
      gh.addIssue(key, {
        author: t.author ?? owner,
        state: t.closed === true ? "CLOSED" : "OPEN",
        labels,
        blockedBy: [...(t.blockedBy ?? [])],
        hiddenBlockers: t.hiddenBlockers ?? 0,
        lastEditedBy: t.editedBy ?? null,
        ...(t.title !== undefined ? { title: t.title } : {}),
        ...(t.body !== undefined ? { body: t.body } : {}),
      });
      return parseTicketRef(key);
    },
    hasBodyHistory: true,
    editBodyAs: (ref, login, body) => gh.editBody(formatTicketRef(ref), login, body),
    commentAs(ref, login, body) {
      return { id: gh.addComment(formatTicketRef(ref), body, login).id };
    },
    shownName: (login) => login,
    editCommentAs(ref, id, login, body) {
      const comment = gh.issue(formatTicketRef(ref)).comments.find((c) => c.id === id);
      if (comment === undefined) throw new Error(`no comment ${id} on ${formatTicketRef(ref)}`);
      comment.body = body;
      comment.editedBy = login;
    },
  };
}

/** A world over a FakeTracker, or a subclass of it. */
function fakeWorld(tracker: FakeTracker = new FakeTracker()): TrackerWorld {
  return {
    tracker,
    owner: tracker.ownerLogin,
    seed: (key, t) => tracker.seed(key, t),
    hasBodyHistory: true,
    editBodyAs: (ref, login, body) => tracker.editBodyAs(ref, login, body),
    commentAs: (ref, login, body) => tracker.commentAs(ref, login, body),
    shownName: (login) => login,
    editCommentAs: (ref, id, login, body) => tracker.editCommentAs(ref, id, login, body),
  };
}

/** The newest comment `keep` accepts whose first line is the result marker. */
function newestResult(comments: readonly { id: number; author: string; url: string; body: string; editedBy?: string }[], keep: (c: { author: string; editedBy?: string }) => boolean): ResultComment | undefined {
  const found = [...comments].reverse().find((c) => c.body.split(/\r?\n/)[0] === RESULT_MARKER && keep(c));
  return found === undefined ? undefined : { id: found.id, url: found.url, body: found.body };
}

/** Takes any author's result. */
class AnyAuthorResult extends FakeTracker {
  override async readResult(ref: TicketRef): Promise<ResultComment | undefined> {
    return newestResult(this.get(ref).comments, () => true);
  }
}

/** Ignores `from`. */
class IgnoresFrom extends FakeTracker {
  override setStatus(ref: TicketRef, status: TicketStatus, _options?: SetStatusOptions): Promise<void> {
    return super.setStatus(ref, status);
  }
}

/** Always names the owner as the brief's editor. */
class OwnerAlwaysEditor extends FakeTracker {
  override async readBrief(ref: TicketRef): Promise<TicketBrief> {
    return { ...(await super.readBrief(ref)), editor: this.ownerLogin };
  }
}

/** Takes the owner's result whoever last edited it. */
class IgnoresResultEditor extends FakeTracker {
  override async readResult(ref: TicketRef): Promise<ResultComment | undefined> {
    return newestResult(this.get(ref).comments, (c) => c.author === this.ownerLogin);
  }
}

/** Gives the newest comment first. */
class NewestCommentFirst extends FakeTracker {
  override async readConversation(ref: TicketRef): Promise<TicketConversation> {
    const read = await super.readConversation(ref);
    return { ...read, comments: [...read.comments].reverse() };
  }
}

/** Gives the oldest edit of a body first. */
class OldestEditFirst extends FakeTracker {
  override async readBodyHistory(ref: TicketRef): Promise<BodyHistory> {
    const read = await super.readBodyHistory(ref);
    return { ...read, edits: [...read.edits].reverse() };
  }
}

describe("the tracker contract", () => {
  it("has 24 cases with distinct names", () => {
    expect(TRACKER_CASES).toHaveLength(24);
    expect(new Set(TRACKER_CASES.map((c) => c.name)).size).toBe(24);
  });
});

trackerContract("GitHubTracker", githubWorld);

describe("with the network off", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("FakeTracker reached the network");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  trackerContract("FakeTracker", () => fakeWorld());

  describe("a broken FakeTracker fails its case", () => {
    const mutations: Array<{ broken: string; make: () => FakeTracker; fails: string }> = [
      { broken: "readResult takes any author's result", make: () => new AnyAuthorResult(), fails: "result comment" },
      { broken: "setStatus ignores from", make: () => new IgnoresFrom(), fails: "status from guard" },
      { broken: "readConversation gives the newest first", make: () => new NewestCommentFirst(), fails: "conversation" },
      { broken: "readBodyHistory gives the oldest first", make: () => new OldestEditFirst(), fails: "body history" },
      { broken: "readBrief always names the owner", make: () => new OwnerAlwaysEditor(), fails: "body and editor" },
      { broken: "readResult ignores the last editor", make: () => new IgnoresResultEditor(), fails: "result comment" },
    ];
    for (const { broken, make, fails } of mutations) {
      it(`${broken}: "${fails}" fails`, async () => {
        const c = TRACKER_CASES.find((x) => x.name === fails);
        if (c === undefined) throw new Error(`no case ${fails}`);
        await expect(c.run(fakeWorld(make()))).rejects.toMatchObject({ name: "AssertionError" });
        await expect(c.run(fakeWorld(new FakeTracker()))).resolves.toBeUndefined();
      });
    }
  });
});
