// The log of used secrets (klyro-sh/klyro#333): its lines, how it is kept small, and `klyro secret audit`. What `klyro worker run` writes to it is in broker.test.ts.
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCommand } from "../src/environments/store.js";
import { type AuditCut, type AuditOutcome, KEPT_AUDIT_BYTES, MAX_AUDIT_BYTES, readSecretAudit, SecretAudit, secretAuditFile } from "../src/egress/audit.js";
import { FakeClock, tempDir } from "./helpers.js";
import { world } from "./secret-store-world.js";

afterEach(() => vi.unstubAllEnvs());

const SESSION = "klyro-worker-klyro-sh-klyro-329-aa0f07";
const OTHER = "klyro-worker-klyro-sh-klyro-330-bb1f18";
const AT = "2027-01-02T12:05:00.000Z";
const NOW = Date.parse(AT);
const LINE = `${AT}  db-url, db-ca  klyro-sh/klyro#329  ${SESSION}  ran migrate`;
const KEY = "sk-FAKEKEY0123456789abcdef";

const run = (id: string = randomUUID(), over: Record<string, unknown> = {}) => ({ kind: "run", at: AT, run: id, session: SESSION, ticket: "klyro-sh/klyro#329", command: "migrate", secrets: ["db-url", "db-ca"], ...over });
const end = (id: string, outcome: AuditOutcome = 0, session = SESSION) => ({ kind: "end", at: AT, run: id, session, outcome });
const cut = (lines: number, sessions: AuditCut["sessions"]) => ({ kind: "cut", lines, sessions });
const text = (...lines: readonly (object | string)[]) => lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join("");

async function setup(write?: (file: string, content: string) => Promise<void>) {
  const stateDir = await tempDir();
  const clock = new FakeClock(NOW);
  const audit = new SecretAudit({ stateDir, clock, ...(write !== undefined ? { write } : {}) });
  const file = secretAuditFile(stateDir);
  const lines = async () => (await readFile(file, "utf8")).split("\n").slice(0, -1);
  const add = (session = SESSION, id: string = randomUUID()) => audit.run({ run: id, session, ticket: "klyro-sh/klyro#329", command: "migrate", secrets: ["db-url"] });
  return { stateDir, clock, audit, file, lines, add, read: () => readSecretAudit(stateDir) };
}

/** Lines of runs with their ends, `bytes` or a little more of them. */
function runsOf(session: string, bytes: number): string[] {
  const lines: string[] = [];
  for (let size = 0; size < bytes; ) {
    const id = randomUUID();
    const pair = [run(id, { session }), end(id, 0, session)].map((line) => JSON.stringify(line));
    lines.push(...pair);
    size += pair.join("").length + 2;
  }
  return lines;
}

describe("the log", () => {
  it("is owner-only, with one line for a run and one for its end, which a read joins", async () => {
    const { audit, file, lines, read, stateDir } = await setup();
    expect(await read()).toEqual({ runs: [], unreadable: 0 });
    const id = randomUUID();
    await audit.run({ run: id, session: SESSION, ticket: "linear:acme:acme/app:APP-123", command: "migrate", secrets: ["db-url", "db-ca"] });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await audit.end({ run: id, session: SESSION, outcome: 3 });
    const written = run(id, { ticket: "linear:acme:acme/app:APP-123" });
    expect((await lines()).map((line) => JSON.parse(line) as unknown)).toEqual([written, end(id, 3)]);
    const { kind: _, ...entry } = written;
    expect(await read()).toEqual({ runs: [{ ...entry, end: { at: AT, outcome: 3 } }], unreadable: 0 });
    expect(await readdir(stateDir)).toEqual(["secrets-audit.jsonl"]);
  });

  it("loses no line of writers that append at the same time", async () => {
    const { stateDir, clock, read } = await setup();
    clock.standStill();
    const ids = Array.from({ length: 20 }, () => randomUUID());
    // One writer each, as processes have: they meet at the lock file alone.
    await Promise.all(ids.map((id) => new SecretAudit({ stateDir, clock }).run({ run: id, session: SESSION, ticket: "a/b#1", command: "migrate", secrets: ["db-url"] })));
    const { runs, unreadable } = await read();
    expect(runs.map((one) => one.run).sort()).toEqual([...ids].sort());
    expect(unreadable).toBe(0);
  });

  it("gives up at a lock that stays held for 2 seconds, and writes nothing", async () => {
    const { add, file, clock, read } = await setup();
    // A live process that is not this one.
    await writeFile(`${file}.lock`, "1\n");
    await expect(add()).rejects.toThrow(/still holds/);
    expect(clock.now() - NOW).toBe(2_000);
    expect((await read()).runs).toEqual([]);
  });

  it("loses a torn line alone, in the middle too", async () => {
    const { add, file, read } = await setup();
    await add();
    await appendFile(file, '{"kind":"run","at":"2027-');
    await add();
    await add();
    expect(await read()).toMatchObject({ runs: [{}, {}, {}], unreadable: 1 });
  });

  it("writes and reads back the longest and shortest run an environment's command allows", async () => {
    const { audit, read } = await setup();
    const long = `a${"b".repeat(62)}`;
    const secrets = ["a", ...Array.from({ length: 9 }, (_, i) => `${"s".repeat(62)}${i}`)];
    const runs = [
      { run: randomUUID(), session: SESSION, ticket: "klyro-sh/klyro#329", command: "a", secrets: ["a"] },
      { run: randomUUID(), session: SESSION, ticket: "Klyro-SH/Some.Repo_x#1", command: long, secrets },
      { run: randomUUID(), session: "s".repeat(200), ticket: "linear:acme:acme/app:APP-123", command: long, secrets },
    ];
    for (const one of runs) {
      const variables = one.secrets.map((secret, i) => ({ variable: `VALUE_${i}`, secret }));
      expect(() => checkCommand({ environment: "staging", command: one.command, program: "/usr/bin/psql", args: [], variables, at: AT })).not.toThrow();
      await audit.run(one);
    }
    expect(await read()).toEqual({ runs: runs.map((one) => ({ at: AT, ...one })), unreadable: 0 });
  });

  it.each([
    ["a command's name of another form", { command: "Run It" }],
    ["no secret", { secrets: [] }],
    ["a secret's name of another form", { secrets: ["db-url", "DB_URL"] }],
    ["a ticket that is none", { ticket: "klyro" }],
    ["a session's name of another form", { session: "../other" }],
  ])("writes no run that a read would not take: %s", async (_, over) => {
    const { audit, add, lines } = await setup();
    await add();
    await expect(audit.run({ run: randomUUID(), session: SESSION, ticket: "klyro-sh/klyro#329", command: "migrate", secrets: ["db-url"], ...over })).rejects.toThrow();
    expect(await lines()).toHaveLength(1);
  });

  it("takes no line of another form", async () => {
    const { file, read } = await setup();
    const id = randomUUID();
    const bad = [
      run(id, { note: "x" }),
      run(id, { secrets: [] }),
      run(id, { secrets: ["NOT A NAME"] }),
      run(id, { ticket: "\u001b[2J" }),
      run(id, { session: "a\u202eb" }),
      run(id, { kind: "use" }),
      end(id, "gone" as AuditOutcome),
      end(id, -1),
      // Its numbers do not add up, and it is not the first line.
      cut(1, [{ session: SESSION, lines: 2 }]),
      cut(3, []),
      "null",
      "[]",
    ];
    await writeFile(file, text(run(id), ...bad));
    expect(await read()).toMatchObject({ runs: [{ run: id }], unreadable: bad.length });
  });
});

describe("a cut", () => {
  it("takes the oldest runs of the session with the most bytes, and no line of another", async () => {
    const { add, file, lines, read, stateDir } = await setup();
    const flood = runsOf(SESSION, MAX_AUDIT_BYTES * 0.9);
    const others = Array.from({ length: 8 }, (_, i) => runsOf(`klyro-worker-o-r-${i}-0a1b2c`, MAX_AUDIT_BYTES * 0.0125));
    // The others' lines are the oldest ones, and some are among the flood's.
    await writeFile(file, [...others.slice(0, 4).flat(), ...flood.slice(0, 1_000), ...others.slice(4).flat(), ...flood.slice(1_000)].map((line) => `${line}\n`).join(""));
    const before = await lines();
    expect((await stat(file)).size).toBeGreaterThan(MAX_AUDIT_BYTES);
    await add();

    const after = await lines();
    expect((await stat(file)).size).toBeLessThanOrEqual(KEPT_AUDIT_BYTES);
    expect((await stat(file)).size).toBeGreaterThan(KEPT_AUDIT_BYTES * 0.99);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(stateDir)).toEqual(["secrets-audit.jsonl"]);
    const gone = before.length + 1 - (after.length - 1);
    expect(JSON.parse(after[0] ?? "")).toEqual(cut(gone, [{ session: SESSION, lines: gone }]));
    // Exactly the oldest lines of the flood went; all others are there, in their order.
    const went = new Set(flood.slice(0, gone));
    expect(after.slice(1, -1)).toEqual(before.filter((line) => !went.has(line)));
    const { runs, unreadable } = await read();
    expect(unreadable).toBe(0);
    expect(runs.filter((one) => one.end === undefined)).toHaveLength(1);

    // A second cut adds to both numbers, and takes the end whose run went in the first one.
    const orphan = JSON.stringify(end(randomUUID()));
    await appendFile(file, [orphan, ...runsOf(SESSION, MAX_AUDIT_BYTES * 0.6)].map((line) => `${line}\n`).join(""));
    const middle = (await lines()).length;
    await add();
    const last = await lines();
    const all = gone + middle + 1 - last.length;
    expect(JSON.parse(last[0] ?? "")).toEqual(cut(all, [{ session: SESSION, lines: all }]));
    expect((await stat(file)).size).toBeLessThanOrEqual(KEPT_AUDIT_BYTES);
    expect(last).not.toContain(orphan);
    expect(last.filter((line) => line.includes('"kind":"cut"'))).toHaveLength(1);
  });

  it("takes lines that cannot be read first, and counts them for no session", async () => {
    const { add, file, lines, read } = await setup();
    const good = runsOf(OTHER, 2_000);
    await writeFile(file, text(...good, ...Array.from({ length: 9 }, () => "x".repeat(MAX_AUDIT_BYTES / 9))));
    await add();
    expect((await lines()).slice(0, -1)).toEqual([JSON.stringify(cut(9, [])), ...good]);
    expect(await read()).toMatchObject({ cut: { lines: 9, sessions: [] }, unreadable: 0 });
  });

  it("names the 50 sessions that lost the most", async () => {
    const { add, file, read } = await setup();
    const names = Array.from({ length: 50 }, (_, i) => `klyro-worker-o-r-${i}-0a1b2c`);
    const known = names.map((session, i) => ({ session, lines: 100 - i }));
    await writeFile(file, text(cut(10_000, known), ...runsOf(SESSION, MAX_AUDIT_BYTES)));
    await add();
    const { cut: now } = await read();
    const lost = now?.sessions[0]?.lines ?? 0;
    expect(now).toEqual({ lines: 10_000 + lost, sessions: [{ session: SESSION, lines: lost }, ...known.slice(0, 49)] });
  });

  it("is tried again after the next append when it fails, which loses no line", async () => {
    const full = async () => {
      throw new Error("ENOSPC");
    };
    const { add, file, lines, stateDir, clock } = await setup(full);
    const flood = runsOf(SESSION, MAX_AUDIT_BYTES);
    await writeFile(file, text(...flood));
    const id = randomUUID();
    await add(OTHER, id);
    expect(await lines()).toHaveLength(flood.length + 1);
    expect((await lines()).at(-1)).toContain(id);
    await new SecretAudit({ stateDir, clock }).end({ run: id, session: OTHER, outcome: 0 });
    expect((await stat(file)).size).toBeLessThanOrEqual(KEPT_AUDIT_BYTES);
    expect((await lines()).filter((line) => line.includes(id))).toHaveLength(2);
  });
});

describe("klyro secret audit", () => {
  async function log(...lines: readonly (object | string)[]) {
    const w = await world();
    const file = secretAuditFile(w.paths.stateDir);
    await mkdir(w.paths.stateDir, { recursive: true });
    if (lines.length > 0) await writeFile(file, text(...lines));
    return { ...w, file, audit: (...words: string[]) => w.klyro(["audit", ...words], "", { clock: new FakeClock(NOW) }) };
  }

  it("prints each run with how it ended, in the file's order, and no end without its run", async () => {
    const ids = [1, 2, 3, 4].map(() => randomUUID());
    const [a = "", b = "", c = "", d = ""] = ids;
    const w = await log(run(a), run(b), end(a, 0), end(randomUUID(), 7), end(b, "ended"), run(c), end(c, "not-started"), run(d), end(d, 0, OTHER));
    expect(await w.audit()).toEqual({ out: [`${LINE}  exit 0`, `${LINE}  ended by Klyro`, `${LINE}  did not start`, `${LINE}  no end recorded`, ""].join("\n"), error: undefined });
    expect(await w.activity()).toEqual([]);
  });

  it("says when there is nothing to print", async () => {
    const w = await log();
    expect((await w.audit()).out).toBe("No use of a secret is recorded.\n");
    expect((await w.audit("--secret", "db-url")).out).toBe("No use of a secret matches.\n");
    await writeFile(w.file, text(run()));
    expect((await w.audit("--secret", "openai")).out).toBe("No use of a secret matches.\n");
  });

  it("says what was removed and what cannot be read, with an option too", async () => {
    const w = await log(cut(12, [{ session: OTHER, lines: 3 }, { session: SESSION, lines: 7 }]), "torn", run());
    const notes = `12 lines were removed to keep the log small: ${SESSION} 7, ${OTHER} 3, others 2\n1 line could not be read.\n`;
    expect((await w.audit()).out).toBe(`${LINE}  no end recorded\n${notes}`);
    expect((await w.audit("--secret", "openai")).out).toBe(`No use of a secret matches.\n${notes}`);
    await writeFile(w.file, text(cut(7, [{ session: SESSION, lines: 7 }])));
    expect((await w.audit()).out).toBe(`No use of a secret is recorded.\n7 lines were removed to keep the log small: ${SESSION} 7\n`);
    await writeFile(w.file, text(cut(9, [])));
    expect((await w.audit()).out).toBe("No use of a secret is recorded.\n9 lines were removed to keep the log small: others 9\n");
    await writeFile(w.file, text(cut(1, []), "torn", "torn"));
    expect((await w.audit()).out).toBe("No use of a secret is recorded.\n1 line was removed to keep the log small: others 1\n2 lines could not be read.\n");
  });

  it("names 50 sessions and the others after cuts from 51, with numbers that add up", async () => {
    const w = await log();
    const audit = new SecretAudit({ stateDir: w.paths.stateDir, clock: new FakeClock(NOW) });
    // Each of 51 sessions has the same share, so a cut takes from all of them.
    const shares = Array.from({ length: 51 }, (_, i) => runsOf(`klyro-worker-o-r-${i + 10}-0a1b2c`, MAX_AUDIT_BYTES / 51));
    await writeFile(w.file, text(...shares.flat()));
    await audit.run({ run: randomUUID(), session: SESSION, ticket: "a/b#1", command: "migrate", secrets: ["db-url"] });
    const last = (await w.audit()).out.trimEnd().split("\n").at(-1) ?? "";
    const [, all, list = ""] = /^(\d+) lines were removed to keep the log small: (.*)$/.exec(last) ?? [];
    const parts = list.split(", ").map((part) => part.split(" "));
    expect(parts).toHaveLength(51);
    expect(parts.at(-1)?.[0]).toBe("others");
    expect(parts.reduce((sum, [, n]) => sum + Number(n), 0)).toBe(Number(all));
  });

  it("filters by secret and by time, in each form of both options", async () => {
    const at = (time: string, secret: string) => run(randomUUID(), { at: time, secrets: [secret, "shared"] });
    const w = await log(at("2026-12-30T00:00:00.000Z", "one"), at("2027-01-01T12:05:00.000Z", "two"), at("2027-01-02T11:05:00.250Z", "three"));
    const found = async (...words: string[]) => [...(await w.audit(...words)).out.matchAll(/ {2}(\w+), shared/g)].map((m) => m[1]);
    for (const [when, names] of [
      ["99999d", ["one", "two", "three"]],
      ["7d", ["one", "two", "three"]],
      ["1d", ["two", "three"]],
      ["24h", ["two", "three"]],
      ["23h", ["three"]],
      ["2026-12-30", ["one", "two", "three"]],
      ["2026-12-31", ["two", "three"]],
      ["2027-01-01T12:05:00Z", ["two", "three"]],
      ["2027-01-01T12:05:01Z", ["three"]],
      // As the command prints it.
      ["2027-01-02T11:05:00.250Z", ["three"]],
      ["2027-01-02T11:05:00.251Z", []],
    ] as const) {
      expect(await found("--since", when), when).toEqual(names);
      expect(await found(`--since=${when}`), when).toEqual(names);
      expect(await found("--secret", "shared", `--since=${when}`), when).toEqual(names);
    }
    expect(await found("--secret", "two")).toEqual(["two"]);
    expect(await found("--secret=two")).toEqual(["two"]);
    expect(await found("--since=1d", "--secret", "one")).toEqual([]);
  });

  it("refuses what it does not know, and repeats nothing of it", async () => {
    const w = await log(run());
    const bad = [
      ["--values"], [`--${KEY}`], [KEY], ["--secret", "db-url", KEY], [`--secret=${KEY}`], ["--secret", KEY], ["--secret"], ["--secret="], ["--since"], ["--since="],
      ["--secret", "db-url", "--secret", "db-ca"], ["--since=1d", "--since", "2d"], ["--secret", "--since", "1d"],
      ...["0h", "1.5d", "99999999999d", "100000h", "-1d", "7", "d", "7w", "yesterday", KEY, "2026-02-30", "2026-13-01", "2026-12-30T25:00:00Z", "2026-12-30T24:00:00Z", "2026-02-30T10:00:00Z", "2026-12-30T10:00:00", "2026-12-30T10:00:00+01:00", "2026-12-30T10:00Z", "7d\n"].map((when) => ["--since", when]),
    ];
    for (const words of bad) {
      const { out, error } = await w.audit(...words);
      expect(error, words.join(" ")).toMatch(/^use `klyro secret audit \[--secret <name>\] \[--since <when>\]`/);
      expect(out).toBe(`klyro: ${error}\n`);
      // The same text for each, so none holds what was typed.
      expect(error).toBe((await w.audit("--unknown")).error);
      expect(out).not.toContain(KEY);
    }
    expect(await w.everything()).not.toContain(KEY);
  });

  it("refuses a log that is a folder, a link or not readable, and quotes nothing of it", async () => {
    const w = await log("MARKER");
    const refused = async () => {
      const { out, error } = await w.audit();
      expect(error).toContain("secrets-audit.jsonl");
      expect(out).not.toMatch(/MARKER|No use of a secret/);
      expect(out).not.toContain(w.root);
    };
    // Root can read a file whatever its mode is.
    if (process.getuid?.() !== 0) {
      await chmod(w.file, 0);
      await refused();
      await chmod(w.file, 0o600);
    }
    await rename(w.file, `${w.file}.real`);
    await symlink(`${w.file}.real`, w.file);
    await refused();
    await rm(w.file);
    await mkdir(w.file);
    await refused();
  });
});
