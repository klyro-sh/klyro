import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CI_RUNS_KEPT, ciRunHref, ciRunLinks, ciRunsFile, CiRunStore, type CiRunFound, type CiRunRecord } from "../src/pipeline/ci-runs.js";
import { type ClerkState, emptyState, SENT_RETENTION_MS } from "../src/pipeline/state.js";
import { tempDir } from "./helpers.js";

const HEAD = "a".repeat(40);
const RUN = "https://github.com/o/r/actions/runs/7";
const good: CiRunRecord = { pr: "o/r#10", head: HEAD, url: RUN, at: 1000 };

const HOSTILE = [
  "https://github.com/evil/r/actions/runs/7",
  "https://github.com/o/r2/actions/runs/7",
  "http://github.com/o/r/actions/runs/7",
  "javascript:alert(1)//https://github.com/o/r/actions/runs/7",
  "https://github.com.evil.example/o/r/actions/runs/7",
  "https://evil.example/o/r/actions/runs/7",
  "https://user@github.com/o/r/actions/runs/7",
  "https://github.com:8443/o/r/actions/runs/7",
  "https://github.com/o/r/actions/runs/7/../../../../evil/r",
  "https://github.com/o/r/actions/runs/../../pulls",
  "https://github.com/../r/actions/runs/7",
  "https://github.com/o/r/actions/runs/7?x=1",
  "https://github.com/o/r/actions/runs/7#x",
  "https://github.com/o/r/actions/runs/7/job/2",
  "https://github.com/o/r/actions/runs/0",
  "https://github.com/o/r/actions/runs/12345678901234567",
  "https://github.com/o/r/actions/runs/7\n",
  " https://github.com/o/r/actions/runs/7",
  "/Users/someone/.local/state/klyro/ci-runs.json",
  "",
];

async function writeRuns(dir: string, runs: Record<string, unknown>): Promise<void> {
  await writeFile(ciRunsFile(dir), JSON.stringify({ version: 1, runs }));
}

describe("ciRunHref", () => {
  it("keeps an Actions run URL of the PR's own repo, names in any case", () => {
    expect(ciRunHref("https://github.com/o/r/actions/runs/7", "o/r#10")).toBe("https://github.com/o/r/actions/runs/7");
    expect(ciRunHref("https://github.com/O/R/actions/runs/7", "o/r#10")).toBe("https://github.com/O/R/actions/runs/7");
    expect(ciRunHref("https://github.com/o/r/actions/runs/7", "O/R#10")).toBe("https://github.com/o/r/actions/runs/7");
  });

  it("refuses any other URL, and a PR ref that does not parse", () => {
    for (const url of HOSTILE) expect(ciRunHref(url, "o/r#10"), JSON.stringify(url)).toBeUndefined();
    for (const pr of ["not a ref", "../r#10", "https://evil.example/o/r/pull/10"]) expect(ciRunHref(RUN, pr), pr).toBeUndefined();
  });
});

describe("CiRunStore", () => {
  it("records a run under the lowercased ticket, owner-only", async () => {
    const dir = await tempDir();
    const store = new CiRunStore({ stateDir: dir });
    await store.record([{ ticket: "O/R#2", run: good }], 1000);
    expect([...(await store.read())]).toEqual([["o/r#2", good]]);
    expect(JSON.parse(await readFile(ciRunsFile(dir), "utf8"))).toEqual({ version: 1, runs: { "o/r#2": good } });
    expect((await stat(ciRunsFile(dir))).mode & 0o777).toBe(0o600);
  });

  it("reads a missing, unparsable or invalid file as no runs", async () => {
    const dir = await tempDir();
    const store = new CiRunStore({ stateDir: dir });
    expect((await store.read()).size).toBe(0);
    for (const text of ["not json", "[]", JSON.stringify({ version: 2, runs: {} })]) {
      await writeFile(ciRunsFile(dir), text);
      expect((await store.read()).size, text).toBe(0);
    }
    const other = await tempDir();
    await mkdir(ciRunsFile(other));
    expect((await new CiRunStore({ stateDir: other }).read()).size).toBe(0);
  });

  it("drops each bad record or key on its own", async () => {
    const dir = await tempDir();
    await writeFile(
      ciRunsFile(dir),
      JSON.stringify({
        version: 1,
        runs: Object.fromEntries([
          ["o/r#2", good],
          ["o/r#3", { pr: 1 }],
          ["__proto__", good],
          ["../../etc", good],
          ["o/r#4", { ...good, extra: 1 }],
        ]),
      }),
    );
    expect([...(await new CiRunStore({ stateDir: dir }).read())]).toEqual([["o/r#2", good]]);
  });

  it("drops records older than the retention on write", async () => {
    for (const [at, kept] of [
      [0, false],
      [1, true],
    ] as const) {
      const dir = await tempDir();
      await writeRuns(dir, { "o/r#3": { ...good, at } });
      const store = new CiRunStore({ stateDir: dir });
      await store.record([{ ticket: "o/r#2", run: { ...good, at: SENT_RETENTION_MS + 1 } }], SENT_RETENTION_MS + 1);
      const runs = await store.read();
      expect(runs.has("o/r#2")).toBe(true);
      expect(runs.has("o/r#3"), String(at)).toBe(kept);
    }
  });

  it("keeps at most CI_RUNS_KEPT records, the newest", async () => {
    const dir = await tempDir();
    const store = new CiRunStore({ stateDir: dir });
    const found: CiRunFound[] = Array.from({ length: 205 }, (_, i) => ({ ticket: `o/r#${i + 1}`, run: { ...good, at: i + 1 } }));
    await store.record(found, 205);
    const runs = await store.read();
    expect(CI_RUNS_KEPT).toBe(200);
    expect(runs.size).toBe(CI_RUNS_KEPT);
    for (const key of ["o/r#205", "o/r#6"]) expect(runs.has(key), key).toBe(true);
    for (const key of ["o/r#5", "o/r#1"]) expect(runs.has(key), key).toBe(false);
  });
});

describe("ciRunLinks", () => {
  type Tickets = ClerkState["tickets"];
  const pulled: Tickets = {
    "o/r#2": { track: "o/r#1", status: "review", closed: false, ciPending: false, pull: { pr: "o/r#10", head: HEAD, approved: false, changesRequested: false } },
  };
  const clerk = (tickets: Tickets) => ({ read: async (): Promise<ClerkState> => ({ ...emptyState(), tickets }) });

  it("links a run while clerk.json records that PR at that head", async () => {
    for (const pr of ["o/r#10", "O/R#10"]) {
      const dir = await tempDir();
      await writeRuns(dir, { "o/r#2": { ...good, pr } });
      expect([...(await ciRunLinks(dir, clerk(pulled)))], pr).toEqual([["o/r#2", RUN]]);
    }
  });

  it("links nothing for another head or PR, a ticket with no PR or no entry, or a hostile URL", async () => {
    const cases: Array<[string, Record<string, unknown>, Tickets]> = [
      ["head", { "o/r#2": { ...good, head: "b".repeat(40) } }, pulled],
      ["pr", { "o/r#2": { ...good, pr: "o/r#11" } }, pulled],
      ["done", { "o/r#2": good }, { "o/r#2": { track: "o/r#1", status: "done", closed: true, ciPending: false } }],
      ["none", { "o/r#2": good }, {}],
      ...HOSTILE.map((url): [string, Record<string, unknown>, Tickets] => [JSON.stringify(url), { "o/r#2": { ...good, url } }, pulled]),
    ];
    for (const [name, runs, tickets] of cases) {
      const dir = await tempDir();
      await writeRuns(dir, runs);
      expect((await ciRunLinks(dir, clerk(tickets))).size, name).toBe(0);
    }
  });
});
