import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readByProvider } from "../src/batch.js";
import { buildProgram } from "../src/cli.js";
import { createGitHubClient, type GitHubClient } from "../src/github/client.js";
import { fetchIssueBrief, fetchIssueBriefs } from "../src/github/issues.js";
import { fetchLinkedChanges, fetchLinkedPulls, fetchPullFiles, type LinkedPull } from "../src/github/pulls.js";
import { guardBash } from "../src/plugin/hooks.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import type { PullFile } from "../src/pipeline/dependencies.js";
import { briefFiles, isSharedFile, type OverlapReport, OverlapChecker, type OverlapDeps, overlapsFile } from "../src/pipeline/overlaps.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { formatGitHubRef, githubParts } from "../src/github/refs.js";
import { type ChangeRef, parseChangeRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { TicketNotFoundError } from "../src/tracker/tracker.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { BriefRead } from "../src/tracks/service.js";
import type { TrackEntry } from "../src/tracks/registry.js";
import { DEFAULT_SWITCHES } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** A brief whose Goal is `goal`, with the other sections filled in. */
function briefText(goal: string, extra: { acceptance?: string; outOfScope?: string } = {}): string {
  return [
    "## Goal",
    "",
    goal,
    "",
    "## Acceptance",
    "",
    extra.acceptance ?? "- a test passes",
    "",
    "## Out of scope",
    "",
    extra.outOfScope ?? "None.",
    "",
    "## Accepted edge cases",
    "",
    "None.",
  ].join("\n");
}

/** A brief naming `files` in its Goal. */
function naming(...files: string[]): string {
  return briefText(`Change ${files.map((f) => `\`${f}\``).join(", ")}.`);
}

function filesOf(goal: string, extra: { acceptance?: string; outOfScope?: string } = {}): string[] {
  return briefFiles(parseBrief(briefText(goal, extra)));
}

describe("the files a brief names", () => {
  it("reads repo paths from code spans, dropping ./ and a line reference", () => {
    expect(filesOf("Edit `src/a.ts`.")).toEqual(["src/a.ts"]);
    expect(filesOf("Edit `./src/a.ts`.")).toEqual(["src/a.ts"]);
    expect(filesOf("Edit `src/a.ts:12-30` and `src/a.ts:4`.")).toEqual(["src/a.ts"]);
    expect(filesOf("Edit `app/(shop)/[id]/page.tsx`.")).toEqual(["app/(shop)/[id]/page.tsx"]);
    expect(filesOf("G", { acceptance: "- `src/b.ts` exports x" })).toEqual(["src/b.ts"]);
  });

  it("reads repo paths among the words of a span, such as a command's arguments", () => {
    expect(filesOf("G", { acceptance: "- `rg -n 'x|y' web/src/views/A.tsx \"src/b.ts\", src/c.ts;` prints nothing" })).toEqual(["web/src/views/A.tsx", "src/b.ts", "src/c.ts"]);
    expect(filesOf("G", { acceptance: "- `git diff --name-only origin/main...HEAD` lists only src/a.ts" })).toEqual([]);
    expect(filesOf("G", { acceptance: "- `git diff --name-only origin/main..HEAD` lists only src/a.ts" })).toEqual([]);
    expect(filesOf("Edit `app/[...slug]/page.tsx`.")).toEqual(["app/[...slug]/page.tsx"]);
  });

  it.each([
    ["a bare file name", "`x.ts`"],
    ["a folder", "`src/`"],
    ["a glob", "`src/*.ts`"],
    ["an absolute path", "`/etc/hosts.conf`"],
    ["a parent segment", "`../a/b.ts`"],
    ["a home path", "`~/.ssh/id.pub`"],
    ["a command", "`npm run a/b`"],
    ["a file without an extension", "`docker/Dockerfile`"],
    ["a path without backticks", "src/a.ts"],
    ["a path inside a code fence", "```\nsrc/a.ts `src/b.ts`\n```"],
  ])("finds nothing in %s", (_what, goal) => {
    expect(filesOf(goal)).toEqual([]);
  });

  it("never lets a stray backtick pair across a blank line", () => {
    expect(filesOf("Press the ` key.\n\nEdit `src/a.ts`.")).toEqual(["src/a.ts"]);
  });

  it("ignores a path named only under Out of scope", () => {
    expect(filesOf("G", { outOfScope: "- `src/a.ts`" })).toEqual([]);
  });

  it("treats root markdown, changes/ and lockfiles as shared", () => {
    for (const f of ["SPEC.md", "README.md", "changes/x.md", "web/package-lock.json", "go.sum", "a/b/Cargo.lock", "bun.lock"]) expect(isSharedFile(f)).toBe(true);
    for (const f of ["docs/guide.md", "package.json", "src/a.ts", "bun.lockb"]) expect(isSharedFile(f)).toBe(false);
  });
});

describe("fetchPullFiles", () => {
  it("keeps a renamed file's old name", async () => {
    const client = {
      rest: { pulls: { listFiles: {} } },
      paginate: async () => [
        { filename: "src/new.ts", status: "renamed", previous_filename: "src/old.ts" },
        { filename: "src/b.ts", status: "modified", patch: "@@" },
      ],
    } as unknown as GitHubClient;
    const files = await fetchPullFiles(client, parseChangeRef("o/r#3"));
    expect(files[0]).toEqual({ filename: "src/new.ts", status: "renamed", previousFilename: "src/old.ts" });
    expect(files[1]).toEqual({ filename: "src/b.ts", status: "modified", patch: "@@" });
    expect(Object.hasOwn(files[1] ?? {}, "previousFilename")).toBe(false);
  });
});

describe("batched reads", () => {
  const refs = (...numbers: number[]) => numbers.map((n) => parseTicketRef(`o/r#${n}`));
  const clientOf = (gh: FakeGitHub) => createGitHubClient({ token: "t", fetch: gh.fetch, throttle: false });

  it("gives each ticket what the single reads give it, in the order asked", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#10", { body: "ten", labels: ["klyro:ready"] });
    gh.addIssue("o/r#11", { body: "eleven", labels: ["klyro:working"] });
    gh.issue("o/r#11").lastEditedBy = "mallory";
    gh.addPull("o/r#30", { closes: ["o/r#11"], state: "CLOSED" });
    gh.addPull("o/r#31", { closes: ["o/r#11"], state: "MERGED" });
    gh.addPull("o/r#32", { closes: ["o/r#11"], isDraft: true });
    gh.addPull("o/r#33", { closes: ["o/r#11"], author: "stranger" });
    const client = clientOf(gh);
    const [eleven, missing, ten] = refs(11, 99, 10) as [TicketRef, TicketRef, TicketRef];

    const briefs = await fetchIssueBriefs(client, [eleven, missing, ten]);
    expect(briefs[0]).toEqual({ status: "fulfilled", value: await fetchIssueBrief(client, eleven) });
    expect(briefs[0]).toMatchObject({ value: { editor: "mallory" } });
    expect(briefs[1]).toMatchObject({ status: "rejected", reason: expect.any(TicketNotFoundError) as unknown });
    expect(briefs[2]).toEqual({ status: "fulfilled", value: await fetchIssueBrief(client, ten) });

    const linked = await fetchLinkedChanges(client, [eleven, missing, ten]);
    const single = (await fetchLinkedPulls(client, eleven)).map(({ ref, url, state, draft, headSha, headRef, mergedAt, author, baseRef, defaultBranch }) => ({ ref, url, state, draft, headSha, headRef, ...(mergedAt !== undefined ? { mergedAt } : {}), author, baseRef, defaultBranch }));
    expect(single.map((p) => p.state)).toEqual(["open", "open", "merged", "closed"]);
    expect(linked[0]).toEqual({ status: "fulfilled", value: single });
    expect(linked[1]?.status).toBe("rejected");
    expect(linked[2]).toEqual({ status: "fulfilled", value: [] });
  });

  it("reads each provider's tickets together, keeps the order asked, and never rejects", async () => {
    const [a, b, c] = refs(1, 2, 3) as [TicketRef, TicketRef, TicketRef];
    const other = { ...b, provider: "elsewhere" } as unknown as TicketRef;
    const groups: string[][] = [];
    const read = await readByProvider([a, other, c], async (group, first) => {
      groups.push(group.map((r) => r.key));
      if (first === other) throw new Error("no such provider");
      return group.map((r) => ({ status: "fulfilled" as const, value: r.key }));
    });
    expect(groups).toEqual([[a.key, c.key], [b.key]]);
    expect(read).toEqual([{ status: "fulfilled", value: a.key }, { status: "rejected", reason: new Error("no such provider") }, { status: "fulfilled", value: c.key }]);
  });

  it("fails every ticket of a request GitHub refuses, and asks nothing for no tickets", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("o/r#10");
    gh.addIssue("o/r#11");
    const client = clientOf(gh);
    expect(await fetchIssueBriefs(client, [])).toEqual([]);
    expect(gh.requests).toEqual([]);
    gh.failIssueBrief = true;
    const read = await fetchIssueBriefs(client, refs(10, 11));
    expect(read.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(String((read[0] as PromiseRejectedResult).reason)).toContain("Resource not accessible");
  });
});

// ---------------------------------------------------------------------------
// The checker, over in-memory GitHub

function ticket(ref: string, status: TicketStatus, blockedBy: Array<{ ref: string; closed?: boolean }> = []): Ticket {
  const r = parseTicketRef(ref);
  return {
    ref: r,
    title: ref,
    url: "",
    closed: status === "done",
    status,
    labels: [],
    blockedBy: blockedBy.map((b) => ({ ref: parseTicketRef(b.ref), closed: b.closed ?? false })),
    blockersUnread: 0,
    askBeforeMerge: false,
  };
}

interface FakePullSpec {
  ref: string;
  draft?: boolean;
  author?: string;
  state?: LinkedPull["state"];
  files?: PullFile[] | Error;
}

class World {
  readonly tracks: Array<{ ref: TicketRef; tickets: Ticket[]; fresh?: boolean; fail?: boolean; paused?: boolean; closed?: boolean }> = [];
  readonly briefs = new Map<string, { text: string; untrusted?: boolean } | Error | "none">();
  readonly pulls = new Map<string, FakePullSpec[] | Error>();
  viewer: string | Error = "owner";
  accepted: Awaited<ReturnType<OverlapDeps["accepted"]["read"]>> = { accepted: [] };
  readonly briefReads: string[] = [];
  readonly linkedReads: string[] = [];

  track(ref: string, tickets: Ticket[], extra: { fresh?: boolean; fail?: boolean; paused?: boolean; closed?: boolean } = {}): this {
    this.tracks.push({ ref: parseTicketRef(ref), tickets, ...extra });
    return this;
  }
  brief(ref: string, text: string, untrusted = false): this {
    this.briefs.set(ref.toLowerCase(), { text, untrusted });
    return this;
  }
  pull(ticketRef: string, spec: FakePullSpec): this {
    const list = this.pulls.get(ticketRef.toLowerCase());
    this.pulls.set(ticketRef.toLowerCase(), [...(Array.isArray(list) ? list : []), spec]);
    return this;
  }

  checker(): OverlapChecker {
    const key = (ref: TicketRef | ChangeRef) => formatGitHubRef(githubParts(ref)).toLowerCase();
    const findPull = (ref: TicketRef | ChangeRef) => [...this.pulls.values()].flatMap((l) => (Array.isArray(l) ? l : [])).find((p) => p.ref.toLowerCase() === key(ref));
    const deps: OverlapDeps = {
      registry: { list: async () => this.tracks.map((t): TrackEntry => ({ ref: t.ref, addedAt: "2026-12-01T00:00:00.000Z", switches: { ...DEFAULT_SWITCHES, paused: t.paused ?? false }, gateSources: { autoMerge: "default", holdNewDependencies: "default", requireSignature: "default" } })) },
      tracks: {
        read: async (ref) => {
          const t = this.tracks.find((x) => key(x.ref) === key(ref));
          if (t === undefined || t.fail === true) throw new Error("Could not resolve to an Issue");
          const track: Track = { ref, title: "", url: "", closed: t.closed ?? false, labelled: true, tickets: t.tickets, ticketsTruncated: false, fetchedAt: "2026-12-10T10:00:00.000Z" };
          return { track, fresh: t.fresh ?? true };
        },
        readBriefs: (refs) =>
          Promise.allSettled(
            refs.map(async (ref): Promise<BriefRead> => {
              this.briefReads.push(key(ref));
              const b = this.briefs.get(key(ref));
              if (b instanceof Error) throw b;
              if (b === undefined || b === "none") return { status: "working" };
              return { text: b.text, brief: parseBrief(b.text), review: b.untrusted === true ? "untrusted" : "current", status: "working" };
            }),
          ),
      },
      pulls: {
        viewer: async () => {
          if (this.viewer instanceof Error) throw this.viewer;
          return this.viewer;
        },
        linked: (refs) =>
          Promise.allSettled(
            refs.map(async (ref) => {
              this.linkedReads.push(key(ref));
              const list = this.pulls.get(key(ref));
              if (list instanceof Error) throw list;
              return (list ?? []).map((p) => ({ ref: parseChangeRef(p.ref), state: p.state ?? "open", draft: p.draft ?? false, author: p.author ?? "owner" }));
            }),
          ),
        files: async (ref) => {
          const files = findPull(ref)?.files ?? [];
          if (files instanceof Error) throw files;
          return files;
        },
      },
      accepted: { read: async () => this.accepted },
    };
    return new OverlapChecker(deps);
  }

  check(options: Parameters<OverlapChecker["check"]>[0] = {}): Promise<OverlapReport> {
    return this.checker().check(options);
  }
}

const modified = (...names: string[]): PullFile[] => names.map((filename) => ({ filename, status: "modified" }));
const pairs = (report: OverlapReport) => report.overlaps.map((o) => `${o.a.ref} ${o.b.ref}`);

describe("OverlapChecker", () => {
  it("ignores shared files on both sides", async () => {
    for (const shared of ["SPEC.md", "changes/x.md", "web/package-lock.json"]) {
      const w = new World()
        .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "working")])
        .pull("o/r#10", { ref: "o/r#30", files: modified(shared, "src/a.ts") })
        .pull("o/r#11", { ref: "o/r#31", files: modified(shared, "src/b.ts") });
      expect(pairs(await w.check())).toEqual([]);
    }
    for (const real of ["docs/guide.md", "package.json"]) {
      const w = new World()
        .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "working")])
        .pull("o/r#10", { ref: "o/r#30", files: modified(real) })
        .pull("o/r#11", { ref: "o/r#31", files: modified(real) });
      expect((await w.check()).overlaps.map((o) => o.files)).toEqual([[real]]);
    }
    for (const shared of ["changes/x.md", "web/package-lock.json"]) {
      const w = new World()
        .track("o/r#1", [ticket("o/r#10", "ready"), ticket("o/r#11", "ready")])
        .brief("o/r#10", naming(shared))
        .brief("o/r#11", naming(shared));
      expect(pairs(await w.check())).toEqual([]);
    }
  });

  it("counts only the owner's open PR in the ticket's own repo, the first one listed", async () => {
    const base = () =>
      new World()
        .track("o/r#1", [ticket("o/r#10", "review"), ticket("o/r#11", "working")])
        .brief("o/r#11", naming("src/a.ts"));
    // Another repo, closed and merged: none counts, so the review ticket is in no pair.
    for (const spec of [{ ref: "x/y#30" }, { ref: "o/r#30", state: "closed" as const }, { ref: "o/r#30", state: "merged" as const }]) {
      const w = base().pull("o/r#10", { ...spec, files: modified("src/a.ts") });
      expect(pairs(await w.check())).toEqual([]);
    }
    const w = base()
      .pull("o/r#10", { ref: "o/r#30", files: modified("src/a.ts") })
      .pull("o/r#10", { ref: "o/r#29", files: modified("src/z.ts") });
    const report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.overlaps[0]?.a.pull).toBe("o/r#30");
  });

  it("makes no pair of two tickets that one PR closes", async () => {
    const w = new World()
      .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "working")])
      .pull("o/r#10", { ref: "o/r#30", files: modified("src/a.ts") })
      .pull("o/r#11", { ref: "o/r#30", files: modified("src/a.ts") });
    expect(pairs(await w.check())).toEqual([]);
  });

  it("compares a renamed file under both names", async () => {
    for (const name of ["src/old.ts", "src/new.ts"]) {
      const w = new World()
        .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "ready")])
        .pull("o/r#10", { ref: "o/r#30", files: [{ filename: "src/new.ts", status: "renamed", previousFilename: "src/old.ts" }] })
        .brief("o/r#11", naming(name));
      expect((await w.check()).overlaps.map((o) => o.files)).toEqual([[name]]);
    }
  });

  it("uses a non-draft PR's files only, and adds the brief's for a draft PR or a ready ticket", async () => {
    const world = (status: TicketStatus, draft: boolean) =>
      new World()
        .track("o/r#1", [ticket("o/r#10", status), ticket("o/r#11", "ready"), ticket("o/r#12", "ready")])
        .brief("o/r#10", naming("src/a.ts"))
        .pull("o/r#10", { ref: "o/r#30", draft, files: modified("src/b.ts") })
        .brief("o/r#11", naming("src/b.ts"))
        .brief("o/r#12", naming("src/a.ts"));
    expect(pairs(await world("review", false).check())).toEqual(["o/r#10 o/r#11"]);
    expect(pairs(await world("review", true).check())).toEqual(["o/r#10 o/r#11", "o/r#10 o/r#12"]);
    expect(pairs(await world("ready", false).check())).toEqual(["o/r#10 o/r#11", "o/r#10 o/r#12"]);
  });

  it("counts a working ticket by its brief when its only PR is someone else's, and drops review and held ones", async () => {
    const w = new World()
      .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "ready")])
      .brief("o/r#10", naming("src/a.ts"))
      .pull("o/r#10", { ref: "o/r#30", author: "stranger", files: modified("src/z.ts") })
      .brief("o/r#11", naming("src/a.ts"));
    expect((await w.check()).overlaps.map((o) => [o.a.pull, o.files])).toEqual([[undefined, ["src/a.ts"]]]);
    for (const status of ["review", "held"] as const) {
      for (const by of ["stranger", undefined]) {
        const v = new World()
          .track("o/r#1", [ticket("o/r#10", status), ticket("o/r#11", "ready")])
          .brief("o/r#10", naming("src/a.ts"))
          .brief("o/r#11", naming("src/a.ts"));
        if (by !== undefined) v.pull("o/r#10", { ref: "o/r#30", author: by, files: modified("src/a.ts") });
        expect(pairs(await v.check())).toEqual([]);
      }
    }
    const fresh = new World()
      .track("o/r#1", [ticket("o/r#10", "new"), ticket("o/r#11", "ready")])
      .brief("o/r#10", naming("src/a.ts"))
      .brief("o/r#11", naming("src/a.ts"));
    expect(pairs(await fresh.check())).toEqual([]);
  });

  it("never uses a brief someone else edited", async () => {
    const UNTRUSTED = "o/r#10: its brief was last edited by someone other than the owner; its files are not compared";
    const world = () =>
      new World()
        .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "ready"), ticket("o/r#12", "ready")])
        .brief("o/r#10", naming("src/a.ts"), true)
        .brief("o/r#11", naming("src/a.ts"))
        .brief("o/r#12", naming("src/b.ts"));
    // A draft PR: its files only.
    let report = await world().pull("o/r#10", { ref: "o/r#30", draft: true, files: modified("src/b.ts") }).check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#12"]);
    expect(report.notes).toContain(UNTRUSTED);
    // No PR, or PR files that cannot be read: in no pair.
    report = await world().check();
    expect(pairs(report)).toEqual([]);
    expect(report.notes).toContain(UNTRUSTED);
    report = await world().pull("o/r#10", { ref: "o/r#30", draft: true, files: new Error("boom") }).check();
    expect(pairs(report)).toEqual([]);
    expect(report.notes).toContain(UNTRUSTED);
    // A readable non-draft PR: the brief is not read and no note is printed.
    const w = world().pull("o/r#10", { ref: "o/r#30", files: modified("src/b.ts") });
    report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#12"]);
    expect(report.notes).toEqual([]);
    expect(w.briefReads).not.toContain("o/r#10");
  });

  it("compares tickets across tracks of one repo, by repo without case and files with case", async () => {
    for (const extra of [{}, { fresh: false }, { paused: true }, { closed: true }]) {
      const w = new World()
        .track("o/r#1", [ticket("O/R#10", "ready")])
        .track("o/r#2", [ticket("o/r#11", "ready")], extra)
        .brief("o/r#10", naming("src/a.ts", "src/A.ts"))
        .brief("o/r#11", naming("src/a.ts"));
      expect((await w.check()).overlaps.map((o) => o.files)).toEqual([["src/a.ts"]]);
    }
    const other = new World()
      .track("o/r#1", [ticket("o/r#10", "ready")])
      .track("x/y#1", [ticket("x/y#11", "ready")])
      .brief("o/r#10", naming("src/a.ts"))
      .brief("x/y#11", naming("src/a.ts"));
    expect(pairs(await other.check())).toEqual([]);
  });

  it("turns what cannot be read into notes", async () => {
    const two = (first: TicketStatus = "working") =>
      new World()
        .track("o/r#1", [ticket("o/r#10", first), ticket("o/r#11", "ready")])
        .brief("o/r#10", naming("src/a.ts"))
        .brief("o/r#11", naming("src/a.ts"));

    // The login: compared by briefs, whatever the status.
    let w = two("review");
    w.viewer = new Error("bad credentials");
    let report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.notes).toEqual(["the GitHub login could not be read (bad credentials); tickets are compared by their briefs' files"]);

    // The PR list.
    w = two("review");
    w.pulls.set("o/r#10", new Error("timeout"));
    report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.notes).toEqual(["o/r#10: its pull requests could not be read (timeout); its brief's files are compared"]);

    // The PR files.
    w = two("review").pull("o/r#10", { ref: "o/r#30", files: new Error("502") });
    report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.notes).toEqual(["o/r#10: the files of o/r#30 could not be read (502); its brief's files are compared"]);

    // A brief, with a draft PR: the PR's files.
    w = two().pull("o/r#10", { ref: "o/r#30", draft: true, files: modified("src/a.ts") });
    w.briefs.set("o/r#10", new Error("forbidden"));
    report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.notes).toEqual(["o/r#10: its brief could not be read (forbidden)"]);

    // A brief, without a PR: left out.
    w = two();
    w.briefs.set("o/r#10", new Error("forbidden"));
    report = await w.check();
    expect(pairs(report)).toEqual([]);
    expect(report.notes).toEqual(["o/r#10: its brief could not be read (forbidden)", "o/r#10: neither its brief nor a pull request gives files to compare; it is left out"]);

    // A missing brief.
    w = two();
    w.briefs.set("o/r#10", "none");
    report = await w.check();
    expect(pairs(report)).toEqual([]);
    expect(report.notes[0]).toBe("o/r#10: it has no brief");

    // A track.
    w = new World()
      .track("o/r#1", [ticket("o/r#10", "ready")])
      .track("o/r#2", [ticket("o/r#11", "ready")], { fail: true })
      .brief("o/r#10", naming("src/a.ts"))
      .brief("o/r#11", naming("src/a.ts"));
    report = await w.check();
    expect(pairs(report)).toEqual([]);
    expect(report.notes).toEqual(["o/r#2: the track could not be read (Could not resolve to an Issue); its tickets are not compared"]);

    // A cached track is used.
    w = new World()
      .track("o/r#1", [ticket("o/r#10", "ready"), ticket("o/r#11", "ready")], { fresh: false })
      .brief("o/r#10", naming("src/a.ts"))
      .brief("o/r#11", naming("src/a.ts"));
    report = await w.check();
    expect(pairs(report)).toEqual(["o/r#10 o/r#11"]);
    expect(report.notes).toEqual(["o/r#1: GitHub is rate limited; its tickets are from the copy read at 2026-12-10T10:00:00.000Z"]);
  });

  it("checks a draft brief for any status, without reading the ticket's own PR", async () => {
    const w = new World()
      .track("o/r#1", [ticket("o/r#10", "new"), ticket("o/r#11", "ready"), ticket("o/r#12", "ready")])
      .pull("o/r#10", { ref: "o/r#30", files: modified("src/b.ts") })
      .brief("o/r#11", naming("src/a.ts"))
      .brief("o/r#12", naming("src/a.ts"));
    const report = await w.check({ draft: { ticket: ticket("o/r#10", "new"), files: ["src/a.ts"] } });
    expect(pairs(report)).toEqual(["o/r#10 o/r#11", "o/r#10 o/r#12"]);
    expect(report.overlaps[0]?.a).toEqual({ ref: "o/r#10", status: "new" });
  });

  it("reads only the draft's own repo for a draft brief", async () => {
    const w = new World()
      .track("o/r#1", [ticket("o/r#10", "new"), ticket("O/R#11", "ready")])
      .track("x/y#1", [ticket("x/y#11", "ready")])
      .brief("o/r#11", naming("src/a.ts"))
      .brief("x/y#11", naming("src/a.ts"));
    expect(pairs(await w.check({ draft: { ticket: ticket("o/r#10", "new"), files: ["src/a.ts"] } }))).toEqual(["o/r#10 O/R#11"]);
    expect(w.linkedReads).toEqual(["o/r#11"]);
    expect(w.briefReads).toEqual(["o/r#11"]);
  });

  it("falls back to the brief of a PR whose files cannot be read, reading it once", async () => {
    const w = new World()
      .track("o/r#1", [ticket("o/r#10", "working"), ticket("o/r#11", "ready")])
      .pull("o/r#10", { ref: "o/r#30", files: new Error("502") })
      .brief("o/r#10", naming("src/a.ts"))
      .brief("o/r#11", naming("src/a.ts"));
    expect(pairs(await w.check())).toEqual(["o/r#10 o/r#11"]);
    expect(w.briefReads).toEqual(["o/r#11", "o/r#10"]);
  });
});

// ---------------------------------------------------------------------------
// The command, over the fake GitHub

describe("klyro overlaps", () => {
  async function setup() {
    const gh = new FakeGitHub();
    const paths = await tempPaths();
    const clock = new FakeClock();
    const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
    let output = "";
    let failed = false;
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t" },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock,
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    const lastOutput = () => output;
    /** A track with tickets: [ref, status, brief text]. */
    const track = async (ref: string, tickets: Array<[string, TicketStatus, string?]>) => {
      gh.addIssue(ref, { subIssues: tickets.map(([t]) => t), labels: ["klyro:track"] });
      for (const [t, status, text] of tickets) {
        gh.addIssue(t, { labels: [`klyro:${status}`], body: text !== undefined ? withBrief("", parseBrief(text)) : "" });
      }
      await registry.add(parseTicketRef(ref), new Date(clock.now()));
    };
    return { gh, paths, klyro, track, lastOutput };
  }

  const many = (n: number) => Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);

  it("prints each pair with its PR, at most 10 files, and the accepted and blocked endings", async () => {
    const { gh, klyro, track } = await setup();
    await track("o/r#1", [
      ["o/r#10", "ready", naming("src/a.ts", "src/b.ts")],
      ["o/r#11", "working", naming("src/x.ts")],
      ["o/r#12", "ready", naming(...many(12))],
      ["o/r#13", "ready", naming(...many(12))],
    ]);
    gh.addPull("o/r#30", { closes: ["o/r#11"], files: [{ filename: "src/a.ts", status: "modified" }, { filename: "src/b.ts", status: "modified" }] });
    expect(await klyro("overlaps")).toBe(
      "o/r#10 (ready) and o/r#11 (working, o/r#30): src/a.ts, src/b.ts\n" +
        `o/r#12 (ready) and o/r#13 (ready): ${many(10).join(", ")} and 2 more\n`,
    );

    expect(await klyro("overlaps", "accept", "o/r#13", "O/R#12", "--reason", "one only adds tests")).toBe("Accepted: o/r#12 and o/r#13 may run together.\n");
    gh.issue("o/r#11").blockedBy = ["o/r#10"];
    let out = await klyro("overlaps");
    expect(out).toContain("o/r#10 (ready) and o/r#11 (working, o/r#30): src/a.ts, src/b.ts [o/r#11 is blocked by o/r#10]\n");
    expect(out).toContain(" and 2 more [accepted: one only adds tests]\n");
    // A closed blocker blocks nothing.
    gh.issue("o/r#10").state = "CLOSED";
    gh.addIssue("o/r#14", { labels: ["klyro:ready"], body: withBrief("", parseBrief(naming("src/a.ts"))) });
    gh.issue("o/r#1").subIssues.push("o/r#14");
    gh.issue("o/r#11").blockedBy = ["o/r#10"];
    gh.issue("o/r#14").blockedBy = ["o/r#10"];
    out = await klyro("overlaps");
    expect(out).toContain("o/r#11 (working, o/r#30) and o/r#14 (ready): src/a.ts\n");
  });

  it("reads 60 tickets in a few requests, and leaves out only the ones GitHub cannot read", async () => {
    const { gh, klyro, track } = await setup();
    const refs = Array.from({ length: 60 }, (_, i) => `o/r#${100 + i}`);
    await track("o/r#1", refs.map((ref, i) => [ref, "ready", naming(`src/f${i}.ts`)]));
    gh.issue("o/r#159").body = withBrief("", parseBrief(naming("src/f0.ts", "src/f1.ts")));
    gh.failBatched.set("o/r#101", "Resource not accessible");
    gh.requests.length = 0;
    expect(await klyro("overlaps")).toBe(
      "o/r#100 (ready) and o/r#159 (ready): src/f0.ts\n" +
        "  o/r#101: its pull requests could not be read (Resource not accessible); its brief's files are compared\n" +
        "  o/r#101: its brief could not be read (Resource not accessible)\n" +
        "  o/r#101: neither its brief nor a pull request gives files to compare; it is left out\n",
    );
    const count = (operation: string) => gh.requests.filter((r) => r.operation === operation).length;
    expect([count("KlyroLinkedChanges"), count("KlyroIssueBriefs")]).toEqual([3, 3]);
    expect([count("KlyroPullDetails"), count("KlyroIssueBrief")]).toEqual([0, 0]);
  });

  it("prints JSON with every file", async () => {
    const { gh, klyro, track } = await setup();
    await track("o/r#1", [
      ["o/r#10", "ready", naming(...many(12))],
      ["o/r#11", "working", naming("src/x.ts")],
    ]);
    gh.addPull("o/r#30", { closes: ["o/r#11"], files: many(12).map((filename) => ({ filename, status: "modified" })) });
    gh.issue("o/r#10").blockedBy = ["o/r#11"];
    await klyro("overlaps", "accept", "o/r#10", "o/r#11", "--reason", "fine");
    const json = JSON.parse(await klyro("overlaps", "--json")) as OverlapReport;
    expect(json).toEqual({
      overlaps: [
        {
          a: { ref: "o/r#10", status: "ready" },
          b: { ref: "o/r#11", status: "working", pull: "o/r#30" },
          files: many(12),
          accepted: { reason: "fine", at: "2026-12-10T12:00:00.000Z" },
          blocked: { ticket: "o/r#10", by: "o/r#11" },
        },
      ],
      notes: [],
    });
  });

  it("filters by track and says when there is no pair", async () => {
    const { klyro, track } = await setup();
    await track("o/r#1", [["o/r#10", "ready", naming("src/a.ts")], ["o/r#11", "ready", naming("src/a.ts")]]);
    await track("o/r#2", [["o/r#20", "ready", naming("src/c.ts")], ["o/r#21", "ready", naming("src/c.ts")]]);
    expect(await klyro("overlaps", "o/r#1")).toBe("o/r#10 (ready) and o/r#11 (ready): src/a.ts\n");
    expect(await klyro("overlaps", "o/r#2")).toBe("o/r#20 (ready) and o/r#21 (ready): src/c.ts\n");
    expect(await klyro("overlaps", "x/y#1").catch((e: Error) => e.message)).toBe("x/y#1 is not a registered track; see `klyro track list`");
  });

  it("prints No overlaps. when nothing overlaps", async () => {
    const { klyro, track } = await setup();
    await track("o/r#1", [["o/r#10", "ready", naming("src/a.ts")], ["o/r#11", "ready", naming("src/b.ts")]]);
    expect(await klyro("overlaps")).toBe("No overlaps.\n");
  });

  it("says when a draft brief names no file, instead of only No overlaps.", async () => {
    const { paths, klyro, track } = await setup();
    await track("o/r#1", [["o/r#10", "new"], ["o/r#11", "ready", naming("src/a.ts")]]);
    const draft = join(paths.stateDir, "..", "plain.md");
    await writeFile(draft, briefText("In src/a.ts, rename x."));
    const out = await klyro("overlaps", "--ticket", "o/r#10", "--file", draft);
    expect(out).toContain("No overlaps.");
    expect(out).toContain("o/r#10: the brief names no file to compare");
  });

  it("checks a draft brief from a file", async () => {
    const { paths, klyro, track, gh, lastOutput } = await setup();
    await track("o/r#1", [["o/r#10", "new"], ["o/r#11", "ready", naming("src/a.ts")], ["o/r#12", "ready", naming("src/a.ts")]]);
    const draft = join(paths.stateDir, "..", "draft.md");
    await writeFile(draft, naming("src/a.ts"));
    expect(await klyro("overlaps", "--ticket", "o/r#10", "--file", draft)).toBe(
      "o/r#10 (new) and o/r#11 (ready): src/a.ts\no/r#10 (new) and o/r#12 (ready): src/a.ts\n",
    );

    for (const argv of [["--ticket", "o/r#10"], ["--file", draft], ["o/r#1", "--ticket", "o/r#10", "--file", draft], ["o/r#1", "--file", draft]]) {
      const error = await klyro("overlaps", ...argv).catch((e: Error) => e.message);
      expect(error).toContain("--ticket <issue> and --file <brief.md>");
    }

    const broken = join(paths.stateDir, "..", "broken.md");
    await writeFile(broken, "## Goal\n\nonly a goal");
    for (const argv of [
      ["--ticket", "o/r#10", "--file", broken],
      ["x/y#9"],
      ["--ticket", "o/r#99", "--file", draft],
    ]) {
      await expect(klyro("overlaps", ...argv)).rejects.toThrow();
      expect(lastOutput()).not.toContain("No overlaps.");
    }
    gh.issue("o/r#10").state = "CLOSED";
    await expect(klyro("overlaps", "--ticket", "o/r#10", "--file", draft)).rejects.toThrow("o/r#10 is closed");
    expect(lastOutput()).not.toContain("No overlaps.");
    await expect(klyro("overlaps", "--ticket", "o/r#10", "--file", broken)).rejects.toThrow(/"## Acceptance" is missing/);
  });

  it("escapes control characters in file names and reasons", async () => {
    const { gh, klyro, track } = await setup();
    await track("o/r#1", [["o/r#10", "working"], ["o/r#11", "working"]]);
    const evil = "src/a\u001b[2J.ts";
    gh.addPull("o/r#30", { closes: ["o/r#10"], files: [{ filename: evil, status: "modified" }] });
    gh.addPull("o/r#31", { closes: ["o/r#11"], files: [{ filename: evil, status: "modified" }] });
    await klyro("overlaps", "accept", "o/r#10", "o/r#11", "--reason", "ok\u202eevil");
    const out = await klyro("overlaps");
    expect(out).toBe("o/r#10 (working, o/r#30) and o/r#11 (working, o/r#31): src/a\\u001b[2J.ts [accepted: ok\\u202eevil]\n");
    expect(out).not.toContain("\u001b");
    const json = JSON.parse(await klyro("overlaps", "--json")) as OverlapReport;
    expect(json.overlaps[0]?.files).toEqual([evil]);
    expect(json.overlaps[0]?.accepted?.reason).toBe("ok\u202eevil");
  });

  it("accepts a pair owner-only, replaces it in either order, and refuses bad input", async () => {
    const { paths, klyro, track } = await setup();
    await track("o/r#1", [["o/r#10", "ready", naming("src/a.ts")], ["o/r#11", "ready", naming("src/a.ts")]]);
    const file = overlapsFile(paths.stateDir);
    await klyro("overlaps", "accept", "o/r#10", "o/r#11", "--reason", "first");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await klyro("overlaps", "accept", "o/r#11", "o/r#10", "--reason", "second");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      accepted: [{ pair: ["o/r#10", "o/r#11"], at: "2026-12-10T12:00:00.000Z", reason: "second" }],
    });

    const before = await readFile(file, "utf8");
    for (const argv of [
      ["o/r#10", "o/r#11", "--reason", "  "],
      ["o/r#10", "O/R#10", "--reason", "x"],
      ["o/r#10", "x/y#11", "--reason", "x"],
    ]) {
      await expect(klyro("overlaps", "accept", ...argv)).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(before);
    }

    await writeFile(file, "{ not json");
    await expect(klyro("overlaps", "accept", "o/r#10", "o/r#11", "--reason", "x")).rejects.toThrow(/cannot be read as Klyro's accepted overlaps/);
    expect(await readFile(file, "utf8")).toBe("{ not json");
    const out = await klyro("overlaps");
    expect(out).toContain("o/r#10 (ready) and o/r#11 (ready): src/a.ts\n");
    expect(out).not.toContain("[accepted");
    expect(out).toContain(`  ${file} cannot be read as Klyro's accepted overlaps`);
  });
});

describe("who may run klyro overlaps", () => {
  it("denies the whole command to a worker, in its settings and its guard", () => {
    expect(WORKER_DENY).toContain("klyro overlaps*");
    for (const command of ["klyro overlaps", "klyro overlaps accept o/r#1 o/r#2 --reason x", "klyro overlaps --json accept o/r#1 o/r#2 --reason x"]) {
      expect(guardBash(command, "worker")).toBeDefined();
    }
  });

  it("lets the manager run it", () => {
    for (const command of ["klyro overlaps --ticket o/r#2 --file brief.md", "klyro overlaps accept o/r#1 o/r#2 --reason x"]) {
      expect(guardBash(command, "manager")).toBeUndefined();
    }
  });
});
