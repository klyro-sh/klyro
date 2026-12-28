import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { readApp } from "../src/github/app.js";
import {
  appendBudget,
  BUDGET_DIR,
  budgetCommand,
  budgetFileName,
  CLIENT_FILE_CAP,
  HOOK_FILE_CAP,
  READ_FILE_CAP,
  pruneBudget,
  readBudget,
  setBudgetCommand,
} from "../src/github/budget.js";
import { createGitHubClient } from "../src/github/client.js";
import { fakeRunner, tempDir, tempPaths } from "./helpers.js";

const TOKEN = "ghp_secretTokenValue0123456789";
const BODY_MARK = "response-body-marker-7f3a";
const NOW = Date.UTC(2026, 11, 16, 10, 30, 0);
const RESET = Math.floor(NOW / 1000) + 1800;

const limitHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  "x-ratelimit-used": "10",
  "x-ratelimit-remaining": "4990",
  "x-ratelimit-limit": "5000",
  "x-ratelimit-reset": String(RESET),
  "x-ratelimit-resource": "graphql",
  ...extra,
});

/** A fake GitHub that answers every request with `status`, a body holding BODY_MARK, and `headers`. */
function fakeFetch(headers: Record<string, string>, status = 200): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ data: { viewer: { login: BODY_MARK } }, message: BODY_MARK }), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, urls };
}

function hourFile(stateDir: string, now = NOW): string {
  return join(stateDir, BUDGET_DIR, budgetFileName(now));
}

function lines(stateDir: string, now = NOW): Record<string, unknown>[] {
  try {
    return readFileSync(hourFile(stateDir, now), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function allRecordText(stateDir: string): string {
  try {
    const dir = join(stateDir, BUDGET_DIR);
    return readdirSync(dir)
      .map((name) => readFileSync(join(dir, name), "utf8"))
      .join("");
  } catch {
    return "";
  }
}

afterEach(() => setBudgetCommand("klyro"));

describe("the client's budget recording", () => {
  it("writes exactly the five rate-limit values, the command and the session, and no other key", async () => {
    const stateDir = await tempDir();
    const fake = fakeFetch(limitHeaders());
    setBudgetCommand("clerk");
    const client = createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: fake.fetch, throttle: false, budget: { stateDir, session: "klyro-worker-a-1", now: () => NOW } });
    await client.graphql("query { viewer { login } }");
    const written = lines(stateDir);
    expect(written).toHaveLength(1);
    const [line] = written;
    expect(Object.keys(line ?? {}).sort()).toEqual(["at", "cmd", "limit", "remaining", "reset", "resource", "session", "src", "used", "v"]);
    expect(line).toMatchObject({ v: 1, at: NOW, src: "client", cmd: "clerk", session: "klyro-worker-a-1", used: 10, remaining: 4990, limit: 5000, reset: RESET, resource: "graphql" });
    expect(typeof line?.at).toBe("number");
    const text = allRecordText(stateDir);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(BODY_MARK);
    expect(fake.urls.length).toBeGreaterThan(0);
    for (const url of fake.urls) expect(text).not.toContain(url);
    expect(text).not.toContain("api.github.com");
  });

  it("writes nothing for a client without budget", async () => {
    const stateDir = await tempDir();
    const client = createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: fakeFetch(limitHeaders()).fetch, throttle: false });
    await client.graphql("query { viewer { login } }");
    expect(allRecordText(stateDir)).toBe("");
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("writes nothing from an App client, even when its options carry a budget", async () => {
    const stateDir = await tempDir();
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const fake = fakeFetch(limitHeaders({ "x-ratelimit-resource": "core" }));
    const github = { fetch: fake.fetch, throttle: false, budget: { stateDir } } as unknown as { fetch: typeof fetch; throttle: boolean };
    await readApp({ appId: 1, key: privateKey, now: Math.floor(NOW / 1000), github });
    expect(fake.urls.length).toBeGreaterThan(0);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("writes nothing for a response without x-ratelimit-remaining", async () => {
    const stateDir = await tempDir();
    const headers = limitHeaders();
    delete headers["x-ratelimit-remaining"];
    const client = createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: fakeFetch(headers).fetch, throttle: false, budget: { stateDir, now: () => NOW } });
    await client.graphql("query { viewer { login } }");
    expect(lines(stateDir)).toEqual([]);
  });

  it("records a 403 answer with remaining 0", async () => {
    const stateDir = await tempDir();
    const client = createGitHubClient({
      outgoing: undefined,
      token: TOKEN,
      fetch: fakeFetch(limitHeaders({ "x-ratelimit-remaining": "0", "x-ratelimit-used": "5000", "x-ratelimit-resource": "core" }), 403).fetch,
      throttle: false,
      budget: { stateDir, now: () => NOW },
    });
    await expect(client.request("GET /user")).rejects.toMatchObject({ status: 403 });
    const written = lines(stateDir);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ src: "client", resource: "core", remaining: 0, used: 5000 });
  });

  it("leaves the response unchanged when the append fails", async () => {
    const stateDir = await tempDir();
    chmodSync(stateDir, 0o500);
    try {
      const client = createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: fakeFetch(limitHeaders()).fetch, throttle: false, budget: { stateDir, now: () => NOW } });
      const data = await client.graphql<{ viewer: { login: string } }>("query { viewer { login } }");
      expect(data.viewer.login).toBe(BODY_MARK);
    } finally {
      chmodSync(stateDir, 0o700);
    }
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("writes a command path that fails the pattern as klyro", async () => {
    const stateDir = await tempDir();
    setBudgetCommand("Bad/Command; rm -rf");
    const client = createGitHubClient({ outgoing: undefined, token: TOKEN, fetch: fakeFetch(limitHeaders()).fetch, throttle: false, budget: { stateDir, now: () => NOW } });
    await client.graphql("query { viewer { login } }");
    expect(lines(stateDir)[0]).toMatchObject({ cmd: "klyro" });
  });
});

const clientEntry = { src: "client", cmd: "clerk", resource: "graphql", used: 1, remaining: 4999, limit: 5000, reset: RESET } as const;

describe("appendBudget", () => {
  it("stops hook lines at 2 MiB but still writes a client line", async () => {
    const stateDir = await tempDir();
    appendBudget(stateDir, clientEntry, NOW);
    truncateSync(hourFile(stateDir, NOW), HOOK_FILE_CAP);
    appendBudget(stateDir, { src: "hook", cmd: "gh pr", calls: 1 }, NOW);
    expect(statSync(hourFile(stateDir, NOW)).size).toBe(HOOK_FILE_CAP);
    appendBudget(stateDir, clientEntry, NOW);
    const size = statSync(hourFile(stateDir, NOW)).size;
    expect(size).toBeGreaterThan(HOOK_FILE_CAP);
    const tail = readFileSync(hourFile(stateDir, NOW), "utf8").slice(HOOK_FILE_CAP);
    expect(tail.split("\n").filter((l) => l !== "")).toHaveLength(1);
    expect(JSON.parse(tail)).toMatchObject({ src: "client" });
  });

  it("writes nothing once the hour file is 4 MiB", async () => {
    const stateDir = await tempDir();
    appendBudget(stateDir, clientEntry, NOW);
    truncateSync(hourFile(stateDir, NOW), CLIENT_FILE_CAP);
    appendBudget(stateDir, clientEntry, NOW);
    appendBudget(stateDir, { src: "hook", cmd: "gh api", calls: 3 }, NOW);
    expect(statSync(hourFile(stateDir, NOW)).size).toBe(CLIENT_FILE_CAP);
  });

  it("never takes a file past its cap with a line, and a reader still reads a file at the cap", async () => {
    const stateDir = await tempDir();
    appendBudget(stateDir, clientEntry, NOW);
    const file = hourFile(stateDir, NOW);
    truncateSync(file, CLIENT_FILE_CAP - 10);
    appendBudget(stateDir, clientEntry, NOW);
    expect(statSync(file).size).toBe(CLIENT_FILE_CAP - 10);
    truncateSync(file, CLIENT_FILE_CAP - 400);
    appendBudget(stateDir, clientEntry, NOW);
    expect(statSync(file).size).toBeGreaterThan(CLIENT_FILE_CAP - 400);
    expect(statSync(file).size).toBeLessThanOrEqual(CLIENT_FILE_CAP);
    truncateSync(file, HOOK_FILE_CAP - 10);
    appendBudget(stateDir, { src: "hook", cmd: "gh pr", calls: 1 }, NOW);
    expect(statSync(file).size).toBe(HOOK_FILE_CAP - 10);
    // Writers that checked the size at once may pass the cap by a few lines; readers still read it.
    writeFileSync(file, `${" ".repeat(CLIENT_FILE_CAP + 2000)}\n${JSON.stringify({ v: 1, at: NOW - 1000, src: "hook", cmd: "gh pr", calls: 1 })}\n`);
    expect(await readBudget(stateDir, NOW)).toMatchObject({ calls: 1 });
    truncateSync(file, READ_FILE_CAP + 1);
    expect((await readBudget(stateDir, NOW)).problem).toMatch(/larger than its 4 MiB cap/);
  });

  it("creates the folder 700 and the hour file 600, and tightens a 755 folder", async () => {
    const stateDir = await tempDir();
    appendBudget(stateDir, clientEntry, NOW);
    expect(statSync(join(stateDir, BUDGET_DIR)).mode & 0o777).toBe(0o700);
    expect(statSync(hourFile(stateDir, NOW)).mode & 0o777).toBe(0o600);
    const other = await tempDir();
    mkdirSync(join(other, BUDGET_DIR), { mode: 0o755 });
    chmodSync(join(other, BUDGET_DIR), 0o755);
    appendBudget(other, clientEntry, NOW);
    expect(statSync(join(other, BUDGET_DIR)).mode & 0o777).toBe(0o700);
  });

  it("does not follow a symlink at the hour file's path", async () => {
    const stateDir = await tempDir();
    mkdirSync(join(stateDir, BUDGET_DIR), { mode: 0o700 });
    const target = join(stateDir, "target.txt");
    writeFileSync(target, "untouched\n");
    symlinkSync(target, hourFile(stateDir, NOW));
    expect(() => appendBudget(stateDir, clientEntry, NOW)).not.toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
  });

  it("drops a session that fails its pattern", async () => {
    const stateDir = await tempDir();
    appendBudget(stateDir, { ...clientEntry, session: "bad session/../x" }, NOW);
    appendBudget(stateDir, { src: "hook", cmd: "gh pr", calls: 1, session: "s".repeat(101) }, NOW);
    const written = lines(stateDir, NOW);
    expect(written).toHaveLength(2);
    for (const line of written) expect(line).not.toHaveProperty("session");
  });

  it("never throws, on an unwritable state folder too", async () => {
    const stateDir = await tempDir();
    chmodSync(stateDir, 0o500);
    try {
      expect(() => appendBudget(stateDir, clientEntry, NOW)).not.toThrow();
      expect(() => appendBudget(stateDir, { src: "hook", cmd: "gh pr", calls: 2 }, NOW)).not.toThrow();
    } finally {
      chmodSync(stateDir, 0o700);
    }
    expect(() => appendBudget("/dev/null/nope", clientEntry, NOW)).not.toThrow();
    expect(() => appendBudget(stateDir, { ...clientEntry, remaining: -1 }, NOW)).not.toThrow();
    expect(lines(stateDir, NOW)).toEqual([]);
  });

  it("leaves 10,000 lines that all parse after 20 processes append 500 lines each at once", async () => {
    const stateDir = await tempDir();
    const module = resolve("src/github/budget.ts");
    const script = `const { appendBudget } = await import(${JSON.stringify(module)});
for (let i = 0; i < 500; i++) appendBudget(process.argv[1], { src: "client", cmd: "clerk", session: "p" + process.argv[2], resource: "core", used: i, remaining: 5000 - i, limit: 5000, reset: ${RESET} }, ${NOW});`;
    await Promise.all(
      Array.from(
        { length: 20 },
        (_, n) =>
          new Promise<void>((done, fail) => {
            const child = spawn(process.execPath, ["--input-type=module", "-e", script, stateDir, String(n)], { stdio: ["ignore", "ignore", "pipe"] });
            let err = "";
            child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
            child.on("error", fail);
            child.on("exit", (code) => (code === 0 ? done() : fail(new Error(`child ${n} exited ${code}: ${err}`))));
          }),
      ),
    );
    const raw = readFileSync(hourFile(stateDir, NOW), "utf8").split("\n").filter((l) => l !== "");
    expect(raw).toHaveLength(10_000);
    for (const l of raw) expect(() => JSON.parse(l)).not.toThrow();
    const view = await readBudget(stateDir, NOW + 1000);
    expect(view.calls).toBe(10_000);
  }, 60_000);
});

describe("pruneBudget", () => {
  it("deletes hour files more than 2 hours old and keeps the current and previous hour", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const hour = 3_600_000;
    for (const back of [0, 1, 2, 3, 5]) writeFileSync(join(dir, budgetFileName(NOW - back * hour)), "");
    writeFileSync(join(dir, "notes.txt"), "");
    pruneBudget(stateDir, NOW);
    // NOW is 10:30: the 07:00 hour ended at 08:00, 2.5 hours ago; the 08:00 hour ended 1.5 hours ago.
    expect(readdirSync(dir).sort()).toEqual([budgetFileName(NOW - 2 * hour), budgetFileName(NOW - hour), budgetFileName(NOW), "notes.txt"].sort());
    expect(() => pruneBudget(join(stateDir, "missing"), NOW)).not.toThrow();
  });
});

describe("readBudget", () => {
  const minute = 60_000;

  function writeLines(stateDir: string, at: number, text: string[]): void {
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, budgetFileName(at)), text.map((l) => `${l}\n`).join(""), { mode: 0o600, flag: "a" });
  }

  it("skips lines that do not parse, have extra keys, are older than 60 minutes or longer than 512 bytes", async () => {
    const stateDir = await tempDir();
    const good = { v: 1, at: NOW - minute, src: "hook", cmd: "gh pr", calls: 2 };
    writeLines(stateDir, NOW, [
      JSON.stringify(good),
      "{not json",
      JSON.stringify({ ...good, url: "https://api.github.com/x" }),
      JSON.stringify({ ...good, at: NOW - 61 * minute }),
      JSON.stringify({ ...good, cmd: "gh api", session: "s".repeat(100), pad: undefined }) + " ".repeat(400),
      JSON.stringify({ ...good, cmd: "rm -rf" }),
      JSON.stringify({ ...good, calls: 1001 }),
    ]);
    const view = await readBudget(stateDir, NOW);
    expect(view.problem).toBeUndefined();
    expect(view.calls).toBe(2);
    expect(view.callers).toEqual([{ cmd: "gh pr", calls: 2 }]);
  });

  it("returns the newest budget per resource and the top five callers with ties ordered", async () => {
    const stateDir = await tempDir();
    const client = (at: number, resource: string, remaining: number, cmd: string, session?: string) =>
      JSON.stringify({ v: 1, at, src: "client", cmd, ...(session !== undefined ? { session } : {}), resource, used: 5000 - remaining, remaining, limit: 5000, reset: RESET });
    const hook = (at: number, cmd: string, calls: number, session?: string) => JSON.stringify({ v: 1, at, src: "hook", cmd, ...(session !== undefined ? { session } : {}), calls });
    // The previous hour's file holds lines still in the window.
    writeLines(stateDir, NOW - 50 * minute, [client(NOW - 50 * minute, "graphql", 4000, "runner")]);
    writeLines(stateDir, NOW, [
      client(NOW - 10 * minute, "graphql", 3000, "clerk"),
      client(NOW - 20 * minute, "graphql", 3500, "clerk"),
      client(NOW - 5 * minute, "core", 4800, "clerk"),
      hook(NOW - minute, "gh pr", 5, "w-b"),
      hook(NOW - minute, "gh api", 5, "w-a"),
      hook(NOW - minute, "gh pr", 5, "w-a"),
      hook(NOW - minute, "gh issue", 2),
      hook(NOW - minute, "gh run", 1),
    ]);
    const view = await readBudget(stateDir, NOW);
    expect(view.resources.get("graphql")).toEqual({ remaining: 3000, limit: 5000, reset: RESET });
    expect(view.resources.get("core")).toEqual({ remaining: 4800, limit: 5000, reset: RESET });
    expect(view.calls).toBe(4 + 18);
    expect(view.callers).toEqual([
      { cmd: "gh api", session: "w-a", calls: 5 },
      { cmd: "gh pr", session: "w-a", calls: 5 },
      { cmd: "gh pr", session: "w-b", calls: 5 },
      { cmd: "clerk", calls: 3 },
      { cmd: "gh issue", calls: 2 },
    ]);
  });

  it("is an empty view with no folder", async () => {
    const view = await readBudget(await tempDir(), NOW);
    expect(view).toEqual({ resources: new Map(), callers: [], calls: 0 });
  });

  it("refuses a symlinked hour file with a problem", async () => {
    const stateDir = await tempDir();
    const dir = join(stateDir, BUDGET_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const target = join(stateDir, "elsewhere.jsonl");
    writeFileSync(target, `${JSON.stringify({ v: 1, at: NOW - 1000, src: "hook", cmd: "gh pr", calls: 1 })}\n`);
    symlinkSync(target, join(dir, budgetFileName(NOW)));
    const view = await readBudget(stateDir, NOW);
    expect(view.calls).toBe(0);
    expect(view.problem).toMatch(/not a plain file/);
  });
});

describe("buildProgram", () => {
  it("names the action command's path for the budget record before the action runs", async () => {
    const paths = await tempPaths();
    const program = buildProgram({ env: {}, paths, run: fakeRunner(() => ({ code: 1 })).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    program.exitOverride();
    // --timeout 0 is refused inside the action, before any GitHub call.
    await expect(program.parseAsync(["node", "klyro", "worker", "wait-review", "--timeout", "0"])).rejects.toThrow(/--timeout/);
    expect(budgetCommand()).toBe("worker wait-review");
  });
});
