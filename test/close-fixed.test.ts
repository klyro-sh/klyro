import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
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
    events: { append: async (track: TicketRef, events: Array<{ type: string; detail: string }>) => void writes.push(`${formatTicketRef(track)} ${events[0]?.type}: ${events[0]?.detail}`) },
    session: "m1",
  } as unknown as CloseFixedDeps;
  return { writes, run: () => closeFixed(REF, "Fixed by #1; read src/a.ts.", deps), deps };
}

describe("klyro ticket close", () => {
  it("moves the ticket to done before it comments and closes", async () => {
    const w = world({ change: "closed", decision: "o/r#3", session: { role: "worker", ref: "o/r#3" } });
    await w.run();
    expect(w.writes).toEqual(["done from new,ready", "comment", "close", "O/R#1 ticket-closed: closed as already fixed by m1: Fixed by #1; read src/a.ts."]);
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

  it("says so when the ticket is closed but the owner's event was not written", async () => {
    const w = world();
    const events = { append: async () => Promise.reject(new Error("disk full")) } as unknown as CloseFixedDeps["events"];
    await expect(closeFixed(REF, "x", { ...w.deps, events })).rejects.toThrow(/is closed, but the event .* disk full/);
    expect(w.writes).toEqual(["done from new,ready", "comment", "close"]);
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
    const env: Record<string, string> = { GITHUB_TOKEN: "t" };
    const klyro = (...argv: string[]) =>
      buildProgram({
        env, paths, cwd, clock: new FakeClock(), run: fakeRunner(() => undefined).run,
        out: (t) => void (out += t), fail: () => {}, interactive: async () => 0, github: { fetch: gh.fetch, throttle: false },
      }).parseAsync(["node", "klyro", ...argv]);
    await klyro("track", "add", "octo/app#1");
    for (const role of ["worker", "triage"]) {
      Object.assign(env, { KLYRO_ROLE: role, KLYRO_SESSION: "s1" });
      await expect(klyro("ticket", "close", "octo/app#2", "--body-file", file)).rejects.toThrow(/Only the owner or a track's manager/);
    }
    expect(gh.issue("octo/app#2").state).toBe("OPEN");
    env.KLYRO_ROLE = "manager";
    await klyro("ticket", "close", "octo/app#2", "--body-file", file);
    expect(out).toContain("octo/app#2 is closed as already fixed.");
    expect(gh.issue("octo/app#2")).toMatchObject({ state: "CLOSED", labels: ["klyro:done"] });
  });
});
