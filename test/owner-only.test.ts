import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { APPROVE_MERGE_OWNER_ONLY, DECISION_ANSWER_OWNER_ONLY, GATE_OWNER_ONLY, TRACK_REMOVE_OWNER_ONLY, TRACK_SET_OWNER_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { API_ROUTES } from "../src/web/api.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { type LimitsFlag, withoutLimits } from "./lifted-limits.js";

const limits: LimitsFlag = vi.hoisted(() => ({ lifted: false }));
vi.mock("../src/plugin/command-limits.js", async (importOriginal) => (await import("./lifted-limits.js")).liftableLimits(limits, importOriginal));

type Env = Record<string, string>;

/** Each of the owner's commands as a session would type it, with the text it is refused with. */
const COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["track set o/r#1 autoMerge true", TRACK_SET_OWNER_ONLY],
  ["track remove o/r#1", TRACK_REMOVE_OWNER_ONLY],
  ["decision answer d1 merge", DECISION_ANSWER_OWNER_ONLY],
  ["ticket approve-merge o/r#1", APPROVE_MERGE_OWNER_ONLY],
  ["config set gates.autoMerge true", GATE_OWNER_ONLY],
  ["config set gates.acceptResults auto", GATE_OWNER_ONLY],
  ["config set gates.messagePeople decide", GATE_OWNER_ONLY],
  ["config set gates.breakingChanges decide", GATE_OWNER_ONLY],
];

/**
 * Track o/r#1 with ticket o/r#2 in review (PR #12), signatures off, and the
 * open decision d1. The owner's own commands set it up, so tracks.json, the
 * decision file, clerk.json and settings.log are all there.
 */
async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ janitor: { enabled: false } }));
  const gh = new FakeGitHub();
  gh.addIssue("o/r#1", { title: "Track", labels: ["klyro:track"], subIssues: ["o/r#2"] });
  gh.addIssue("o/r#2", { title: "Two", labels: ["klyro:review"] });
  gh.addPull("o/r#12", { closes: ["o/r#2"], headRefName: "klyro/2" });
  const clock = new FakeClock();
  const klyro = async (env: Env, ...argv: string[]): Promise<string> => {
    let output = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: "t", ...env },
      paths,
      run: fakeRunner((name) => (name === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock,
      stdin: async () => JSON.stringify(sampleDecision({ id: "d1" })),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  await klyro({}, "track", "add", "o/r#1");
  await klyro({}, "track", "set", "o/r#1", "requireSignature", "false");
  await klyro({}, "decision", "post", "--file", "-");
  const files = {
    config: paths.configFile,
    tracks: join(paths.configDir, "tracks.json"),
    decision: join(paths.stateDir, "decisions", "d1.json"),
    clerk: join(paths.stateDir, "clerk.json"),
    settings: join(paths.stateDir, "settings.log"),
  };
  return { gh, klyro, files };
}

describe("the owner's commands", () => {
  it.each<[string, Env]>([
    ["KLYRO_ROLE=manager", { KLYRO_ROLE: "manager" }],
    ["KLYRO_ROLE=triage", { KLYRO_ROLE: "triage" }],
    ['KLYRO_SESSION=""', { KLYRO_SESSION: "" }],
  ])("refuse with only %s set, and change nothing", async (_, env) => {
    const { gh, klyro, files } = await world();
    await klyro({}, "ticket", "approve-merge", "o/r#2");
    const read = () => Promise.all(Object.values(files).map((file) => readFile(file)));
    const before = await read();
    const requests = gh.requests.length;
    for (const [command, reason] of COMMANDS) {
      const error = await klyro(env, ...command.split(" ")).catch((e: unknown) => e);
      expect(error, command).toBeInstanceOf(Refusal);
      expect((error as Refusal).message, command).toBe(reason);
    }
    const after = await read();
    for (const [i, bytes] of before.entries()) expect(after[i]?.equals(bytes), Object.keys(files)[i]).toBe(true);
    expect(gh.requests.length).toBe(requests);
  });

  it("refuse the whole gates section too, and no other config key", async () => {
    const { klyro, files } = await world();
    const before = await readFile(files.config);
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "triage" }, { KLYRO_SESSION: "" }] as Env[]) {
      await expect(klyro(env, "config", "set", "gates", '{"autoMerge":true}')).rejects.toThrow(GATE_OWNER_ONLY);
    }
    expect((await readFile(files.config)).equals(before)).toBe(true);
    await klyro({ KLYRO_ROLE: "manager" }, "config", "set", "maxWorkingSessions", "4");
    expect(JSON.parse(await readFile(files.config, "utf8"))).toMatchObject({ maxWorkingSessions: 4 });
  });

  it("refuse before an argument is parsed", async () => {
    const { klyro } = await world();
    await expect(klyro({ KLYRO_ROLE: "manager" }, "track", "set", "not-a-ref", "autoMerge", "true")).rejects.toThrow(TRACK_SET_OWNER_ONLY);
  });

  it("work in the owner's own terminal", async () => {
    const { klyro, files } = await world();
    const json = async (file: string) => JSON.parse(await readFile(file, "utf8"));

    await klyro({}, "ticket", "approve-merge", "o/r#2");
    expect(Object.keys((await json(files.clerk)).approvals)).toHaveLength(1);

    await klyro({}, "decision", "answer", "d1", "disk");
    expect(await json(files.decision)).toMatchObject({ status: "answered", answer: { chosen: "disk", by: "cli" } });

    await klyro({}, "track", "set", "o/r#1", "autoMerge", "true");
    expect((await json(files.tracks)).tracks).toMatchObject([{ ref: "o/r#1", switches: { autoMerge: true } }]);

    await klyro({}, "config", "set", "gates.autoMerge", "true");
    expect((await json(files.config)).gates).toEqual({ autoMerge: true });
    await klyro({}, "config", "set", "gates.messagePeople", "decide");
    expect((await json(files.config)).gates).toEqual({ autoMerge: true, messagePeople: "decide" });
    await klyro({}, "config", "set", "gates", '{"requireSignature":false}');
    expect((await json(files.config)).gates).toEqual({ requireSignature: false });

    await klyro({}, "track", "remove", "o/r#1");
    expect((await json(files.tracks)).tracks).toEqual([]);
  });
});

describe("guard", () => {
  const roles = ["manager", "triage", "worker", undefined] as const;

  it.each(COMMANDS)("refuses klyro %s in every form, for every role", (command, reason) => {
    const forms = [
      `klyro ${command}`,
      `npx klyro ${command}`,
      `env -u KLYRO_SESSION klyro ${command}`,
      `env -u KLYRO_ROLE klyro ${command}`,
      `node dist/bin.js ${command}`,
      `bash -c 'klyro ${command}'`,
      `timeout 5 klyro ${command}`,
      `true && klyro ${command}`,
      `(klyro ${command})`,
      `echo $(klyro ${command})`,
      `script -q /dev/null klyro ${command}`,
    ];
    for (const form of forms) {
      for (const role of roles) expect(guardBash(form, role), `${role} ${form}`).toBeDefined();
      expect(guardBash(form, "manager"), form).toBe(reason);
    }
  });

  it("refuses them, and klyro identity, with an option between any two words and in another letter case", () => {
    const calls = [
      ["klyro", "track", "set"],
      ["klyro", "track", "remove"],
      ["klyro", "decision", "answer"],
      ["klyro", "ticket", "approve-merge"],
      ["klyro", "identity", "code"],
      ["klyro", "config", "set", "gates.autoMerge"],
    ];
    for (const words of calls) {
      const forms = [words.join(" ").toUpperCase()];
      // `klyro identity` is the whole call: `code` is only its argument.
      for (let gap = 1; gap < words.length; gap += 1) {
        forms.push([...words.slice(0, gap), "--quiet", ...words.slice(gap)].join(" "));
        forms.push([...words.slice(0, gap), "--", "-x=1", ...words.slice(gap)].join(" "));
      }
      for (const form of forms) for (const role of roles) expect(guardBash(`${form} x`, role), `${role} ${form}`).toBeDefined();
    }
  });

  it("refuses a gate's key quoted or after --, for every role, and leaves other config calls alone", () => {
    for (const key of ["gates.autoMerge", "gates"]) {
      for (const form of [`"${key}"`, `'${key}'`, `-- ${key}`]) {
        const call = `klyro config set ${form} true`;
        for (const role of roles) expect(guardBash(call, role), `${role} ${call}`).toBe(GATE_OWNER_ONLY);
      }
    }
    for (const call of ["klyro config set maxWorkingSessions 4", "klyro config set gatesx 1", "klyro config get gates"]) expect(guardBash(call, "manager"), call).toBeUndefined();
  });

  it("refuses every POST route of the page but the update check, for every role", () => {
    const calls = API_ROUTES.filter((r) => r.method === "POST").map((r) => [r.path, `curl -X POST http://localhost:6767/api/v1${r.path.replace(/\{\w+\}/g, "d1")}`] as const);
    expect(calls.length).toBeGreaterThan(30);
    for (const [path, call] of calls) {
      if (path === "/updates/check") continue;
      for (const role of roles) expect(guardBash(call, role), `${role} ${call}`).toMatch(/^Only the owner answers decisions, changes settings/);
    }
    for (const read of ["/decisions", "/sessions", "/updates"]) expect(guardBash(`curl http://localhost:6767/api/v1${read}`, "manager"), read).toBeUndefined();
    expect(guardBash("curl -X POST http://localhost:6767/api/v1/updates/check", "manager")).toBeUndefined();
  });

  it("refuses the page's owner routes through every HTTP client and wrapper, for every role", () => {
    const routes = ["/api/v1/decisions/d1/answer", "/api/tickets/approve-merge", "/api/v1/settings", "/api/settings"];
    for (const client of ["curl", "wget", "http", "xh"]) {
      for (const route of routes) {
        const call = `${client} localhost:6767${route}`;
        const forms = [
          call,
          `env -u KLYRO_SESSION ${call}`,
          `bash -c '${call}'`,
          `timeout 5 ${call}`,
          `true && ${call}`,
          `(${call})`,
          `echo $(${call})`,
          `script -q /dev/null ${call}`,
          `${client.toUpperCase()} localhost:6767${route}`,
          `${client}\tlocalhost:6767${route}`,
          `${client}>out localhost:6767${route}`,
        ];
        for (const form of forms) {
          for (const role of roles) expect(guardBash(form, role), `${role} ${form}`).toMatch(/^Only the owner answers decisions, changes settings/);
        }
      }
    }
  });

  it.each([
    "klyro track list",
    "klyro track show o/r#1",
    "klyro track add o/r#1",
    "klyro decision show d1",
    "klyro decision verify d1",
    "klyro decision acted d1 merge",
    "klyro ticket status o/r#1 ready",
    "gh pr comment 3 --body 'see http://localhost:6767/api/settings'",
    "curl -s https://api.github.com/repos/o/r",
  ])("allows a manager %s", (command) => {
    expect(guardBash(command, "manager")).toBeUndefined();
  });

  it("refuses a message that names a call or an owner route, and allows it from a file", () => {
    // Accepted: the rules also read quoted text, where a wrapper such as sh -c hides a call.
    expect(guardBash("gh issue comment 5 --body 'run klyro track set o/r#1 paused true yourself'", "manager")).toBe(TRACK_SET_OWNER_ONLY);
    expect(guardBash("gh pr comment 3 --body 'HTTP calls to /api/settings'", "manager")).toMatch(/^Only the owner answers decisions, changes settings/);
    expect(guardBash("gh issue comment 5 --body-file message.md", "manager")).toBeUndefined();
  });

  it.each<[string, string]>([
    ["separators after klyro", `klyro${" ".repeat(20_000)}`],
    ["quoted separators after klyro", `klyro '${" ".repeat(20_000)}'`],
    ["repeats of klyro", "klyro ".repeat(20_000)],
    ["options after klyro track", `klyro track${" -x".repeat(20_000)}`],
    ["options after klyro config set", `klyro config set${" -x".repeat(20_000)}`],
    ["separators after klyro change", `klyro change${" ".repeat(20_000)}`],
    ["repeats of klyro change", "klyro change ".repeat(20_000)],
    ["separators around klyro worker", `klyro${" ".repeat(20_000)}worker${" ".repeat(20_000)}`],
    ["assignment signs in one word", "a=".repeat(20_000)],
    ["characters of bracketed paths (17,500)", "(/curl".repeat(2_917)],
    ["characters of bracketed paths (35,000)", "(/curl".repeat(5_834)],
    ["options that end in klyro", `klyro${" -/klyro".repeat(20_000)}`],
    ...["curl", "wget", "http", "xh"].map((client): [string, string] => [`repeats of ${client}`, `${client} `.repeat(20_000)]),
  ])("reads a long run in linear time: %s", (_, command) => {
    for (const role of ["manager", "worker"]) {
      const started = performance.now();
      withoutLimits(limits, () => guardBash(command, role));
      expect(performance.now() - started, role).toBeLessThan(1000);
    }
  });
});
