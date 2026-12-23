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
function world(over: { ticket?: object; tracks?: string[]; author?: string; session?: object; parent?: string; manager?: object | null; change?: string; decision?: string; failOn?: "comment" | "close" } = {}) {
  const writes: string[] = [];
  const fail = (step: string) => {
    if (over.failOn === step) throw new Error(`${step} failed`);
    writes.push(step);
  };
  const deps = {
    tracker: {
      readTicket: async () => ({ ticket: { ref: REF, closed: false, status: "ready", ...over.ticket }, ...(over.parent !== undefined ? { parent: parseTicketRef(over.parent) } : {}) }),
      readBrief: async () => ({ author: over.author ?? "Me", viewer: "me" }),
      setStatus: async (_ref: unknown, status: string, options?: { from?: string[] }) => void writes.push(`${status}${options?.from ? ` from ${options.from.join(",")}` : ""}`),
      comment: async () => fail("comment"),
      closeTicket: async () => fail("close"),
    },
    host: { changesClosing: async () => (over.change !== undefined ? [{ ref: parseTicketRef("o/r#7"), state: over.change }] : []) },
    tracks: { list: async () => (over.tracks ?? ["O/R#1"]).map((t) => ({ ref: parseTicketRef(t) })) },
    decisions: { list: async () => (over.decision !== undefined ? [{ posted: { id: "d-1", ticket: over.decision } }] : []) },
    sessions: { list: async () => [...(over.manager === null ? [] : [{ name: "m1", role: "manager", ref: "o/r#1", cwd: process.cwd(), ...over.manager }]), ...(over.session !== undefined ? [over.session] : [])] },
    events: { append: async (track: TicketRef, events: Array<{ type: string; detail: string }>) => void writes.push(`${formatTicketRef(track)} ${events[0]?.type}: ${events[0]?.detail}`) },
    session: "m1",
    cwd: join(process.cwd(), "test"),
  } as unknown as CloseFixedDeps;
  return { writes, run: () => closeFixed(REF, "Fixed by #1; read src/a.ts.", deps), deps };
}

describe("klyro ticket close", () => {
  it("moves the ticket to done, closes it, then comments", async () => {
    const w = world({ change: "closed", decision: "o/r#3", session: { role: "worker", ref: "o/r#3" } });
    await w.run();
    expect(w.writes).toEqual(["done from new,ready", "close", "comment", "O/R#1 ticket-closed: closed as already fixed by m1: Fixed by #1; read src/a.ts."]);
  });

  const refused: Array<[string, Parameters<typeof world>[0], RegExp]> = [
    ["a closed ticket", { ticket: { closed: true, status: "done" } }, /is closed already/],
    ["a ticket in work", { ticket: { status: "working" } }, /is working, not new or ready/],
    ["a result waiting for acceptance", { ticket: { status: "review" } }, /is review, not/],
    ["unclear labels", { ticket: { statusProblem: "two labels" } }, /no clear status/],
    ["someone else's issue", { author: "stranger" }, /was not opened by the owner/],
    ["a repo with no track", { tracks: ["o/other#1"] }, /no track here/],
    ["a track", { tracks: ["o/r#2"] }, /is a track/],
    ["another track's ticket", { tracks: ["o/r#1", "o/r#8"], parent: "o/r#8" }, /is not on your track/],
    ["a ticket in a repo its track is not in", { manager: { ref: "o/other#1" } }, /is not on your track/],
    ["a session Klyro does not know", { manager: null }, /only by the owner or a manager in Klyro's session list/],
    ["a caller outside that manager's folder", { manager: { cwd: join(process.cwd(), "src") } }, /does not run in the folder of the session m1/],
    ["a manager whose folder is gone", { manager: { cwd: "/no/such/folder" } }, /does not run in the folder of the session m1/],
    ["a session that is no manager", { manager: { role: "worker", ref: "o/r#9" } }, /only by the owner or a manager in Klyro's session list/],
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

  it("takes a ticket of the manager's own track in another repo, and any track's from the owner", async () => {
    const elsewhere = world({ tracks: ["o/r#8", "o/plan#1"], parent: "o/plan#1", manager: { ref: "o/plan#1" } });
    await elsewhere.run();
    expect(elsewhere.writes.at(-1)).toContain("o/plan#1 ticket-closed");
    const { deps, writes } = world({ tracks: ["o/r#1", "o/r#8"], parent: "o/r#8", manager: null });
    const { session: _none, ...owner } = deps;
    await closeFixed(REF, "Gone.", owner);
    expect(writes.at(-1)).toBe("o/r#8 ticket-closed: closed as already fixed by the owner: Gone.");
  });

  it("puts the status back and posts no comment when the close fails, and refuses an empty note", async () => {
    const w = world({ failOn: "close" });
    await expect(w.run()).rejects.toThrow("close failed");
    await expect(w.run()).rejects.toThrow("close failed");
    expect(w.writes).toEqual(["done from new,ready", "ready", "done from new,ready", "ready"]);
    await expect(closeFixed(REF, " \n", world().deps)).rejects.toThrow(/note is empty/);
  });

  it("keeps the ticket closed and shows it to the owner when only the comment fails", async () => {
    const w = world({ failOn: "comment" });
    await expect(w.run()).rejects.toThrow(/o\/r#2 is closed, but its closing comment was not posted \(comment failed\)\. Do not close it again/i);
    expect(w.writes).toEqual(["done from new,ready", "close", expect.stringContaining("O/R#1 ticket-closed")]);
  });

  it("says so when the ticket is closed but the owner's event was not written", async () => {
    const w = world();
    const events = { append: async () => Promise.reject(new Error("disk full")) } as unknown as CloseFixedDeps["events"];
    await expect(closeFixed(REF, "x", { ...w.deps, events })).rejects.toThrow(/is closed, but the event .* was not written \(disk full\)/);
    expect(w.writes).toEqual(["done from new,ready", "close", "comment"]);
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
    // A manager Klyro has no record of, and one with no name, are refused too.
    await expect(klyro("ticket", "close", "octo/app#2", "--body-file", file)).rejects.toThrow(/manager in Klyro's session list/);
    delete env.KLYRO_SESSION;
    await expect(klyro("ticket", "close", "octo/app#2", "--body-file", file)).rejects.toThrow(/manager in Klyro's session list/);
    expect(gh.issue("octo/app#2").state).toBe("OPEN");
    delete env.KLYRO_ROLE;
    await klyro("ticket", "close", "octo/app#2", "--body-file", file);
    expect(out).toContain("octo/app#2 is closed as already fixed.");
    expect(gh.issue("octo/app#2")).toMatchObject({ state: "CLOSED", labels: ["klyro:done"] });
  });
});
