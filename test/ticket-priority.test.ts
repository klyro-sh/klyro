import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createTrackService, trackRegistry } from "../src/context.js";
import { parseTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { blockersText, priorityText } from "../src/tickets/priority-text.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** Track o/r#1 here with its tickets, a track o/r#20 that is not registered, and a loose issue o/r#30. */
async function world() {
  const gh = new FakeGitHub();
  gh.addIssue("o/r#1", { title: "Track", labels: ["klyro:track"], subIssues: ["o/r#2", "o/r#3", "o/r#4", "o/r#5"] });
  gh.addIssue("o/r#2", { title: "Two", labels: ["klyro:ready", "bug"] });
  gh.addIssue("o/r#3", { title: "Closed", state: "CLOSED", labels: ["klyro:urgent"] });
  gh.addIssue("o/r#4", { title: "Blocked", labels: ["klyro:ready"], blockedBy: ["o/r#8", "o/r#9"] });
  gh.addIssue("o/r#5", { title: "Other case", labels: ["klyro:working", "Klyro:Urgent"] });
  gh.addIssue("o/r#8", { title: "Open blocker" });
  gh.addIssue("o/r#9", { title: "Closed blocker", state: "CLOSED" });
  gh.addIssue("o/r#20", { title: "Not here", subIssues: ["o/r#21"] });
  gh.addIssue("o/r#21", { title: "Its ticket" });
  gh.addIssue("o/r#30", { title: "Loose" });
  const paths = await tempPaths();
  await trackRegistry(paths).add(parseTicketRef("o/r#1"), new Date(0));
  const klyro = async (...argv: string[]): Promise<string> => {
    let output = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: "t" },
      paths,
      run: fakeRunner(() => undefined).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock: new FakeClock(),
      stdin: async () => "",
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "ticket", ...argv]);
    return output.trimEnd();
  };
  const labels = (ref: string) => gh.issue(ref).labels;
  const repoLabels = () => [...(gh.repoLabels.get("o/r") ?? [])];
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, run: fakeRunner(() => undefined).run, github: { fetch: gh.fetch, throttle: false }, clock: new FakeClock() };
  return { gh, deps, klyro, labels, repoLabels };
}

describe("klyro ticket priority", () => {
  it("adds only the urgent label, creating it in a repo that lacks it, and takes it off again", async () => {
    const w = await world();
    expect(await w.klyro("priority", "o/r#2", "on")).toBe("o/r#2 is prioritized.");
    expect(w.labels("o/r#2")).toEqual(["klyro:ready", "bug", "klyro:urgent"]);
    expect(w.repoLabels()).toEqual(["klyro:urgent"]);
    expect(await w.klyro("show", "o/r#2")).toContain("  status: ready\n  priority: on\n");
    expect(await w.klyro("priority", "https://github.com/o/r/issues/2", "off")).toBe("o/r#2 is no longer prioritized.");
    expect(w.labels("o/r#2")).toEqual(["klyro:ready", "bug"]);
    expect(await w.klyro("show", "o/r#2")).not.toContain("priority");
  });

  it("uses a label written in another case, and creates no second one", async () => {
    const w = await world();
    w.gh.repoLabels.set("o/r", new Set(["Klyro:Urgent"]));
    await w.klyro("priority", "o/r#2", "on");
    expect(w.labels("o/r#2")).toEqual(["klyro:ready", "bug", "Klyro:Urgent"]);
    expect(w.repoLabels()).toEqual(["Klyro:Urgent"]);
    await w.klyro("priority", "o/r#5", "off");
    expect(w.labels("o/r#5")).toEqual(["klyro:working"]);
  });

  it("reads the ticket once, and lists the repo's labels once per service", async () => {
    const w = await world();
    const tracks = await createTrackService(w.deps);
    const calls = async (ref: string, on: boolean) => {
      const from = w.gh.requests.length;
      await tracks.setPriority(parseTicketRef(ref), on);
      return w.gh.requests.slice(from).filter((r) => r.method === "GET").map((r) => r.path);
    };
    expect(await calls("o/r#2", true)).toEqual(["/repos/o/r/labels"]);
    expect(await calls("o/r#4", true)).toEqual([]);
    expect(await calls("o/r#2", false)).toEqual([]);
    expect(w.labels("o/r#4")).toEqual(["klyro:ready", "klyro:urgent"]);
    expect(w.labels("o/r#2")).toEqual(["klyro:ready", "bug"]);
  });

  /** Runs a call and says whether any label changed anywhere. */
  async function unchanged(w: Awaited<ReturnType<typeof world>>, call: () => Promise<unknown>): Promise<unknown> {
    const all = () => ["o/r#2", "o/r#3", "o/r#5", "o/r#21", "o/r#30"].map((ref) => [...w.labels(ref)]);
    const before = [all(), w.repoLabels()];
    const answer = await call().catch((e: unknown) => e);
    expect([all(), w.repoLabels()]).toEqual(before);
    return answer;
  }

  it("writes nothing when the ticket already is as asked, and says so", async () => {
    const w = await world();
    expect(await unchanged(w, () => w.klyro("priority", "o/r#5", "on"))).toBe("o/r#5 was already prioritized.");
    expect(await unchanged(w, () => w.klyro("priority", "o/r#2", "off"))).toBe("o/r#2 was not prioritized.");
  });

  it("refuses a closed ticket, one on no registered track, and another word than on or off", async () => {
    const w = await world();
    for (const [ref, why] of [
      ["o/r#3", /o\/r#3 is closed/],
      ["o/r#21", /o\/r#21 is on o\/r#20, which is not a track here/],
      ["o/r#30", /o\/r#30 is on no track/],
    ] as const) {
      for (const value of ["on", "off"]) {
        const error = await unchanged(w, () => w.klyro("priority", ref, value));
        expect(error, ref).toBeInstanceOf(Refusal);
        expect((error as Error).message).toMatch(why);
      }
    }
    expect(await unchanged(w, () => w.klyro("priority", "o/r#2", "high"))).toMatchObject({ message: '"high" is not a priority; use on or off' });
    expect(await w.klyro("show", "o/r#3")).not.toContain("priority");
  });

  it("names the open blockers of a prioritized ticket, and not the closed ones", async () => {
    const w = await world();
    expect(await w.klyro("priority", "o/r#4", "on")).toBe("o/r#4 is prioritized. It cannot start before o/r#8 close.");
    expect(await w.klyro("priority", "o/r#4", "on")).toBe("o/r#4 was already prioritized. It cannot start before o/r#8 close.");
    expect(await w.klyro("priority", "o/r#4", "off")).toBe("o/r#4 is no longer prioritized.");
  });
});

describe("the text about blockers", () => {
  it("names every open one and counts those Klyro cannot read", () => {
    expect(blockersText([], 0)).toBeUndefined();
    expect(blockersText(["o/r#7", "o/r#8"], 0)).toBe("It cannot start before o/r#7, o/r#8 close.");
    expect(blockersText(["o/r#8"], 1)).toBe("It cannot start before o/r#8 close. It also has 1 blocker Klyro cannot read.");
    expect(blockersText([], 2)).toBe("It cannot start: it has 2 blockers Klyro cannot read.");
    expect(priorityText("o/r#2", true, { changed: true, openBlockers: [], blockersUnread: 1 })).toBe("o/r#2 is prioritized. It cannot start: it has 1 blocker Klyro cannot read.");
  });
});
