import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatQuestionsLine, recordSentBack } from "../src/chat-questions.js";
import { buildProgram } from "../src/cli.js";
import { parseTicketRef } from "../src/refs.js";
import { closeFixed, type CloseFixedDeps } from "../src/tracks/close-fixed.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const REF = parseTicketRef("o/r#2");

/** A ticket every limit allows, and what was written, in order; each test breaks one thing. */
function world(over: { ticket?: object; tracks?: string[]; author?: string; session?: object; change?: string; decision?: string; failOn?: "comment" | "close" } = {}) {
  const writes: string[] = [];
  const fail = (step: string) => {
    if (over.failOn === step) throw new Error(`${step} failed`);
    writes.push(step);
  };
  const deps = {
    tracker: {
      owner: async () => "me",
      readTicket: async () => ({ ticket: { ref: REF, closed: false, status: "ready", ...over.ticket } }),
      listOpenBy: async (_repo: unknown, creator: string) => (creator === (over.author ?? "me") ? [{ ref: REF }] : []),
      setStatus: async (_ref: unknown, status: string, options?: { from?: string[] }) => void writes.push(`${status}${options?.from ? ` from ${options.from.join(",")}` : ""}`),
      comment: async () => fail("comment"),
      closeTicket: async () => fail("close"),
    },
    host: { changesClosing: async () => (over.change !== undefined ? [{ ref: parseTicketRef("o/r#7"), state: over.change }] : []) },
    tracks: { list: async () => (over.tracks ?? ["O/R#1"]).map((t) => ({ ref: parseTicketRef(t) })) },
    decisions: { list: async () => (over.decision !== undefined ? [{ posted: { id: "d-1", ticket: over.decision } }] : []) },
    sessions: { list: async () => (over.session !== undefined ? [over.session] : []) },
  } as unknown as CloseFixedDeps;
  return { writes, run: () => closeFixed(REF, "Fixed by #1; read src/a.ts.", deps), deps };
}

describe("klyro ticket close", () => {
  it("moves the ticket to done before it comments and closes", async () => {
    const w = world({ change: "closed", decision: "o/r#3", session: { role: "worker", ref: "o/r#3" } });
    await w.run();
    expect(w.writes).toEqual(["done from new,ready", "comment", "close"]);
  });

  const refused: Array<[string, Parameters<typeof world>[0], RegExp]> = [
    ["a closed ticket", { ticket: { closed: true, status: "done" } }, /is closed already/],
    ["a ticket in work", { ticket: { status: "working" } }, /is working, not new or ready/],
    ["a result waiting for acceptance", { ticket: { status: "review" } }, /is review, not/],
    ["unclear labels", { ticket: { statusProblem: "two labels" } }, /no clear status/],
    ["someone else's issue", { author: "stranger" }, /was not opened by the owner/],
    ["a repo with no track", { tracks: ["o/other#1"] }, /no track here/],
    ["a track", { tracks: ["o/r#2"] }, /is a track/],
    ["a worker", { session: { role: "worker", ref: "O/R#2" } }, /has a worker session/],
    ["an open PR", { change: "open" }, /has the open change o\/r#7/],
    ["an open decision", { decision: "O/R#2" }, /has the open decision d-1/],
  ];
  for (const [what, over, message] of refused) {
    it(`refuses ${what}, and writes nothing`, async () => {
      const w = world(over);
      await expect(w.run()).rejects.toThrow(message);
      expect(w.writes).toEqual([]);
    });
  }

  it("puts the status back when the comment or the close fails, and refuses an empty note", async () => {
    for (const failOn of ["comment", "close"] as const) {
      const w = world({ failOn });
      await expect(w.run()).rejects.toThrow(`${failOn} failed`);
      expect(w.writes.at(-1)).toBe("ready");
    }
    await expect(closeFixed(REF, " \n", world().deps)).rejects.toThrow(/note is empty/);
  });

  it("closes the issue on GitHub with the file as its comment", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("octo/app#1", { title: "Epic", subIssues: ["octo/app#2"] });
    gh.addIssue("octo/app#2", { title: "Flaky", labels: ["klyro:new"] });
    const cwd = await tempDir();
    const file = join(cwd, "note.md");
    await writeFile(file, "Fixed in src/a.ts.\n");
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    let out = "";
    const klyro = (...argv: string[]) =>
      buildProgram({
        env: { GITHUB_TOKEN: "t" }, paths, cwd, clock: new FakeClock(), run: fakeRunner(() => undefined).run,
        out: (t) => void (out += t), fail: () => {}, interactive: async () => 0, github: { fetch: gh.fetch, throttle: false },
      }).parseAsync(["node", "klyro", ...argv]);
    await klyro("track", "add", "octo/app#1");
    await klyro("ticket", "close", "octo/app#2", "--body-file", file);
    expect(out).toContain("octo/app#2 is closed as already fixed.");
    expect(gh.issue("octo/app#2")).toMatchObject({ state: "CLOSED", labels: ["klyro:done"] });
  });
});

describe("the scorecard's line on questions in chat", () => {
  it("counts the turns sent back and those a posted decision followed", async () => {
    const dir = await tempDir();
    const min = 60_000;
    expect(await chatQuestionsLine(dir, [], 0, 0, 1)).toContain("chat: 0 (before: 0)");
    for (const [at, session] of [[5 * min, "m"], [100 * min, "m"], [200 * min, "m"], [300 * min, "n"]] as const) await recordSentBack(dir, { at, session });
    const posted = (at: number, session: string) => ({ postedAt: new Date(at).toISOString(), posted: { session } }) as never;
    const decisions = [posted(110 * min, "m"), posted(216 * min, "m"), posted(301 * min, "m")];
    expect(await chatQuestionsLine(dir, decisions, 50 * min, 0, 400 * min)).toBe(
      "- Managers' turns sent back for a question in chat: 3 (before: 1); followed by a posted decision within 15 min: 1.",
    );
  });
});
