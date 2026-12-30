// Who may start a worker by hand from a Klyro session: a track's manager, for its own track's tickets only.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { EventBus } from "../src/events/bus.js";
import { parseTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { AUTHOR_COMMAND_REASON } from "../src/sessions/author-commands.js";
import { SessionService, type StartedWorker } from "../src/sessions/service.js";
import { TrackService } from "../src/tracks/service.js";
import { portalActions } from "../src/web/actions.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const TICKETS = ["o/r#2", "o/r#9", "o/r#4", "o/r#6"];
const NOT_A_MANAGER = "only the owner or a track's manager starts a worker, the manager from its own folder; no worker was started";

/** Tracks A (o/r#1, ticket #2) and B (o/r#8, ticket #9), #4 with no parent, #6 under an issue that is no track, each ready; one session per role. */
async function world() {
  const gh = new FakeGitHub();
  gh.addIssue("o/r#1", { title: "A", subIssues: ["o/r#2"] });
  gh.addIssue("o/r#8", { title: "B", subIssues: ["o/r#9"] });
  gh.addIssue("o/r#5", { title: "No track here", subIssues: ["o/r#6"] });
  for (const ticket of TICKETS) gh.addIssue(ticket, { title: "Ticket", labels: ["klyro:ready"] });
  const paths = await tempPaths();
  const folder = await tempDir();
  const inside = join(folder, "docs");
  await mkdir(inside);
  await mkdir(paths.stateDir, { recursive: true });
  const record = (name: string, role: string, ref: string) => ({ name, role, ref, cwd: folder, startedAt: "2026-12-29T00:00:00.000Z" });
  const sessionsFile = join(paths.stateDir, "sessions.json");
  await writeFile(
    sessionsFile,
    JSON.stringify({ version: 1, sessions: [record("m-a", "manager", "o/r#1"), record("w", "worker", "o/r#3"), record("t", "triage", "friction")] }),
  );
  const runner = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running on /tmp/tmux-501/default" } : undefined));
  const deps = { env: { GITHUB_TOKEN: "t" } as Record<string, string>, paths, run: runner.run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } };
  const actions = portalActions(deps);
  await actions.addTrack("o/r#1");
  await actions.addTrack("o/r#8");
  const start = vi.spyOn(SessionService.prototype, "startWorker").mockImplementation(async (ref) => ({ record: { name: `worker-${ref.key}`, cwd: "/w" }, notes: ["a note on its secrets"] }) as unknown as StartedWorker);
  const bus = new EventBus({ dir: join(paths.stateDir, "events"), clock: deps.clock });
  const events = async () => (await Promise.all(["o/r#1", "o/r#8"].map((track) => bus.read(parseTicketRef(track))))).flat().map((e) => [e.type, e.ticket]);
  const klyro = async (env: Record<string, string>, cwd: string, ...argv: string[]) => {
    let out = "";
    await buildProgram({ ...deps, env: { ...deps.env, ...env }, cwd, out: (text) => void (out += text), fail: () => {}, interactive: async () => 0 })
      .exitOverride()
      .parseAsync(["node", "klyro", "session", "start", "worker", ...argv]);
    return out;
  };
  const started = () => start.mock.calls.map(([ref, options]) => [ref.key, options?.track?.key]);
  const labels = () => TICKETS.map((ticket) => gh.issue(ticket).labels.join());
  const before = await readFile(sessionsFile, "utf8");
  /** Nothing moved and nothing started. */
  const untouched = async () => {
    expect(start).not.toHaveBeenCalled();
    expect(labels()).toEqual(TICKETS.map(() => "klyro:ready"));
    expect(await events()).toEqual([]);
    expect(await readFile(sessionsFile, "utf8")).toBe(before);
    await expect(readFile(join(paths.stateDir, "worktrees"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(runner.calls.filter((call) => JSON.stringify(call).includes("new-session"))).toEqual([]);
  };
  return { gh, deps, folder, inside, klyro, started, events, untouched };
}

const MANAGER = { KLYRO_ROLE: "manager", KLYRO_SESSION: "m-a" };

describe("a worker started from a session", () => {
  for (const track of [[], ["--track", "o/r#1"]]) {
    it(`starts for the manager of the ticket's track ${track.length > 0 ? "with" : "without"} --track`, async () => {
      const w = await world();
      const out = await w.klyro(MANAGER, w.inside, "o/r#2", ...track, "--prompt", "Go on.");
      expect(out).toContain("Moved o/r#2 from ready to working");
      expect(out).toContain("\n  a note on its secrets\n");
      expect(w.started()).toEqual([["o/r#2", "o/r#1"]]);
      expect(w.gh.issue("o/r#2").labels).toEqual(["klyro:working"]);
      expect(await w.events()).toEqual([["claimed", "o/r#2"]]);
    });
  }

  const others: Array<[string, string[], string]> = [
    ["another track's ticket", ["o/r#9"], "o/r#9 is not on your track o/r#1; no worker was started"],
    ["another track's ticket on that track", ["o/r#9", "--track", "o/r#8"], "o/r#9 is not on your track o/r#1; no worker was started"],
    ["another track's ticket on its own track", ["o/r#9", "--track", "o/r#1"], "o/r#9 is not on your track o/r#1; no worker was started"],
    ["another track's ticket with a first message", ["o/r#9", "--prompt", "Do this."], "o/r#9 is not on your track o/r#1; no worker was started"],
    ["its own ticket on another track", ["o/r#2", "--track", "o/r#8"], "o/r#8 is not your track o/r#1; no worker was started"],
    ["a ticket with no parent", ["o/r#4", "--track", "o/r#1"], "o/r#4 is not on your track o/r#1; no worker was started"],
    ["a ticket whose parent is no track here", ["o/r#6"], "o/r#6 is not on your track o/r#1; no worker was started"],
  ];
  for (const [what, argv, message] of others) {
    it(`refuses a manager ${what}`, async () => {
      const w = await world();
      await expect(w.klyro(MANAGER, w.folder, ...argv)).rejects.toThrow(new Refusal(message));
      await w.untouched();
    });
  }

  it("refuses a manager a ticket that cannot be read", async () => {
    const w = await world();
    vi.spyOn(TrackService.prototype, "readTicket").mockRejectedValue(new Error("GitHub is down"));
    await expect(w.klyro(MANAGER, w.folder, "o/r#2", "--track", "o/r#1")).rejects.toThrow(
      new Refusal("o/r#2 could not be read (GitHub is down), so its track is not known; no worker was started"),
    );
    await w.untouched();
  });

  it("refuses a manager outside its own folder", async () => {
    const w = await world();
    await expect(w.klyro(MANAGER, await tempDir(), "o/r#2")).rejects.toThrow(new Refusal(NOT_A_MANAGER));
    await w.untouched();
  });

  // A track author is refused every command but its own few before the caller is looked at.
  const callers: Array<[string, Record<string, string>, string?]> = [
    ["a worker", { KLYRO_ROLE: "worker", KLYRO_SESSION: "w" }],
    ["the triage", { KLYRO_ROLE: "triage", KLYRO_SESSION: "t" }],
    ["a track author, which has no record yet", { KLYRO_ROLE: "track-author", KLYRO_SESSION: "a" }, AUTHOR_COMMAND_REASON],
    ["an empty session name", { KLYRO_SESSION: "" }],
    ["an empty session name beside a role", { KLYRO_ROLE: "manager", KLYRO_SESSION: "" }],
    ["a session name with no record", { KLYRO_ROLE: "manager", KLYRO_SESSION: "m-x" }],
    ["a role with no session name", { KLYRO_ROLE: "manager" }],
  ];
  for (const [what, env, message = NOT_A_MANAGER] of callers) {
    it(`refuses ${what}`, async () => {
      const w = await world();
      await expect(w.klyro(env, w.folder, "o/r#2")).rejects.toThrow(new Refusal(message));
      await w.untouched();
    });
  }
});

describe("a worker the owner starts", () => {
  /** What each start above does outside a session: every one starts, on the named track or the ticket's own. */
  const starts: Array<[string[], string | undefined]> = [
    [["o/r#2"], "o/r#1"],
    [["o/r#9"], "o/r#8"],
    [["o/r#9", "--track", "o/r#1"], "o/r#1"],
    [["o/r#2", "--track", "o/r#8"], "o/r#8"],
    [["o/r#4"], undefined],
    [["o/r#6"], undefined],
  ];
  it("starts in a terminal for any ticket on any track, from any folder", async () => {
    for (const [argv, track] of starts) {
      const w = await world();
      await w.klyro({}, w.folder, ...argv);
      expect(w.started()).toEqual([[argv[0], track]]);
      vi.restoreAllMocks();
    }
    const w = await world();
    vi.spyOn(TrackService.prototype, "readTicket").mockRejectedValue(new Error("GitHub is down"));
    expect(await w.klyro({}, w.folder, "o/r#2")).toContain("o/r#2 could not be read (GitHub is down); its status is left as it is");
    expect(w.started()).toEqual([["o/r#2", undefined]]);
  });

  it("starts on the page, also when the server's environment is a session's", async () => {
    const w = await world();
    const actions = portalActions({ ...w.deps, env: { ...w.deps.env, KLYRO_ROLE: "worker", KLYRO_SESSION: "w" } });
    await actions.startSession("worker", "o/r#9", "o/r#1");
    await actions.startSession("worker", "o/r#2");
    expect(w.started()).toEqual([["o/r#9", "o/r#1"], ["o/r#2", "o/r#1"]]);
  });
});
