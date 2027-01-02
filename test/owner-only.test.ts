import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { unwrap } from "../src/markdown-lines.js";
import { APPROVE_MERGE_OWNER_ONLY, DECISION_ANSWER_OWNER_ONLY, DRAFT_OWNER_ONLY, ENV_OWNER_ONLY, GATE_OWNER_ONLY, LINEAR_CONNECT_OWNER_ONLY, LINEAR_KEY_OWNER_ONLY, MERGE_RULE_OWNER_ONLY, PREVIEW_RUNTIME_KEYS, PREVIEW_RUNTIME_OWNER_ONLY, PRIORITY_OWNER_ONLY, PUSH_OWNER_ONLY, RUNTIME_SIGN_IN_OWNER_ONLY, TRACK_REMOVE_OWNER_ONLY, TRACK_SET_OWNER_ONLY } from "../src/owner-only.js";
import { DECISION_POST_ALONE_REASON, guardBash, LENGTH_REASON, MENTION_HINT, TEXT_COMMAND_HINT, TEXT_COMMANDS } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { STARTED_ROLES } from "../src/runtimes/choices.js";
import { AUTHOR_COMMAND_REASON } from "../src/sessions/author-commands.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { API_ROUTES } from "../src/web/api.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { expectFast, FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { type LimitsFlag, withoutLimits } from "./lifted-limits.js";

const limits: LimitsFlag = vi.hoisted(() => ({ lifted: false }));
vi.mock("../src/plugin/command-limits.js", async (importOriginal) => (await import("./lifted-limits.js")).liftableLimits(limits, importOriginal));

type Env = Record<string, string>;

/** Owner commands that the guard refuses before any Klyro has them, so the real CLI cannot run them. */
const PLANNED: ReadonlyArray<readonly [string, string]> = ["edit", "abandon"].map((verb) => [`draft ${verb} dr-0a1b2c3d`, DRAFT_OWNER_ONLY]);
/** Each of the owner's commands as a session would type it, with the text it is refused with. */
const COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["track set o/r#1 autoMerge true", TRACK_SET_OWNER_ONLY],
  ["track remove o/r#1", TRACK_REMOVE_OWNER_ONLY],
  ["decision answer d1 merge", DECISION_ANSWER_OWNER_ONLY],
  ["ticket approve-merge o/r#1", APPROVE_MERGE_OWNER_ONLY],
  ["ticket priority o/r#1 on", PRIORITY_OWNER_ONLY],
  ["runtime sign-in claude-code", RUNTIME_SIGN_IN_OWNER_ONLY],
  ["config set gates.autoMerge true", GATE_OWNER_ONLY],
  ["config set gates.acceptResults auto", GATE_OWNER_ONLY],
  ["config set gates.sensitiveExcept build.ts", GATE_OWNER_ONLY],
  ["config set gates.upheldFindings ask", GATE_OWNER_ONLY],
  ["config set gates.messagePeople decide", GATE_OWNER_ONLY],
  ["config set gates.breakingChanges decide", GATE_OWNER_ONLY],
  ['config set gates.folderTrust ["o/r"]', GATE_OWNER_ONLY],
  ["config set selfImprovement.autoMerge true", MERGE_RULE_OWNER_ONLY],
  ["config set selfImprovement.requireSignature false", MERGE_RULE_OWNER_ONLY],
  ["config set selfImprovement.qualityGate false", MERGE_RULE_OWNER_ONLY],
  ["config set selfImprovement.repo o/k", MERGE_RULE_OWNER_ONLY],
  ['config set selfImprovement {"autoMerge":true}', MERGE_RULE_OWNER_ONLY],
  ["config set sensitivePaths []", MERGE_RULE_OWNER_ONLY],
  ["config set github.checksApp.id 1", MERGE_RULE_OWNER_ONLY],
  ['config set github.checksApp {"id":1}', MERGE_RULE_OWNER_ONLY],
  ['config set github {"checksApp":{"id":1}}', MERGE_RULE_OWNER_ONLY],
  ["config set updates.auto false", MERGE_RULE_OWNER_ONLY],
  ["config set updates.channel release", MERGE_RULE_OWNER_ONLY],
  ['config set updates {"auto":false}', MERGE_RULE_OWNER_ONLY],
  ["config set sessions.worker.allowPreviewRuntime true", PREVIEW_RUNTIME_OWNER_ONLY],
  ['config set sessions.worker {"allowPreviewRuntime":true}', PREVIEW_RUNTIME_OWNER_ONLY],
  ['config set sessions {"worker":{"allowPreviewRuntime":true}}', PREVIEW_RUNTIME_OWNER_ONLY],
  ["linear key status", LINEAR_KEY_OWNER_ONLY],
  ["linear key set", LINEAR_KEY_OWNER_ONLY],
  ["linear key remove --yes", LINEAR_KEY_OWNER_ONLY],
  ["linear teams", LINEAR_CONNECT_OWNER_ONLY],
  ["linear connect app o/r --yes", LINEAR_CONNECT_OWNER_ONLY],
  ["linear disconnect --yes", LINEAR_CONNECT_OWNER_ONLY],
  ["push setup apple key.p8 --key-id ABCDE12345 --team-id ABCDE12345 --environment both", PUSH_OWNER_ONLY],
  ["push setup google account.json", PUSH_OWNER_ONLY],
  ["push status --json", PUSH_OWNER_ONLY],
  ["push remove apple", PUSH_OWNER_ONLY],
  ["push test", PUSH_OWNER_ONLY],
  ["draft approve dr-0a1b2c3d", DRAFT_OWNER_ONLY],
  ["draft return dr-0a1b2c3d --reason unclear", DRAFT_OWNER_ONLY],
  ["draft publish dr-0a1b2c3d", DRAFT_OWNER_ONLY],
  ["draft publish dr-0a1b2c3d --yes", DRAFT_OWNER_ONLY],
  ["draft changes", DRAFT_OWNER_ONLY],
  ["draft settle dr-0a1b2c3d 1", DRAFT_OWNER_ONLY],
  ["env list", ENV_OWNER_ONLY],
  ["env show prod", ENV_OWNER_ONLY],
  ["env create prod", ENV_OWNER_ONLY],
  ["env rm prod openai", ENV_OWNER_ONLY],
  ["env bind o/r#1 --none", ENV_OWNER_ONLY],
  ["env unbind o/r", ENV_OWNER_ONLY],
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

  it("refuse gates.folderTrust in every session role, and in the guard", async () => {
    const { klyro, files } = await world();
    const before = await readFile(files.config);
    for (const role of ["manager", "worker", "triage"] as const) {
      await expect(klyro({ KLYRO_ROLE: role }, "config", "set", "gates.folderTrust", '["o/r"]'), role).rejects.toThrow(GATE_OWNER_ONLY);
      expect(guardBash(`klyro config set gates.folderTrust '["o/r"]'`, role), role).toBeDefined();
    }
    expect(guardBash(`klyro config set gates.folderTrust '["o/r"]'`, "manager")).toBe(GATE_OWNER_ONLY);
    expect((await readFile(files.config)).equals(before)).toBe(true);
  });

  /** Each key that decides a merge that asks nobody, or a group with one, and a value for it. */
  const MERGE_RULES: ReadonlyArray<readonly [string, string]> = [["selfImprovement.autoMerge", "true"], ["selfImprovement.requireSignature", "false"], ["selfImprovement.qualityGate", "false"], ["selfImprovement.repo", "o/k"], ["selfImprovement", '{"autoMerge":true,"requireSignature":false,"qualityGate":false}'], ["sensitivePaths", "[]"], ["github.checksApp.id", "12"], ["github.checksApp", '{"id":12}'], ["github", '{"checksApp":{"id":12}}'], ["updates.auto", "true"], ["updates.channel", "release"], ["updates", '{"auto":false}']];

  it.each(STARTED_ROLES)("refuse what decides a merge that asks nobody in a session of the %s, and leave the other keys of its groups alone", async (role) => {
    const { klyro, files } = await world();
    const before = await readFile(files.config);
    for (const [key, value] of MERGE_RULES) {
      await expect(klyro({ KLYRO_ROLE: role }, "config", "set", key, value), key).rejects.toThrow(MERGE_RULE_OWNER_ONLY);
      expect(guardBash(`klyro config set ${key} '${value}'`, role), key).toBeDefined();
    }
    expect((await readFile(files.config)).equals(before)).toBe(true);
    await klyro({ KLYRO_ROLE: role }, "config", "set", "selfImprovement.enabled", "false");
    await klyro({ KLYRO_ROLE: role }, "config", "set", "updates.intervalMinutes", "60");
    for (const [key, value] of MERGE_RULES) await klyro({}, "config", "set", key, value);
    expect(JSON.parse(await readFile(files.config, "utf8"))).toMatchObject({ selfImprovement: { autoMerge: true, requireSignature: false, qualityGate: false }, sensitivePaths: [], github: { checksApp: { id: 12 } } });
  });

  it("refuse a track author the same keys, and the other keys of their groups, as every command it may not run", async () => {
    const { klyro, files } = await world();
    const before = await readFile(files.config);
    for (const [key, value] of [...MERGE_RULES, ["selfImprovement.enabled", "false"], ["updates.intervalMinutes", "60"]] as const) {
      await expect(klyro({ KLYRO_ROLE: "track-author" }, "config", "set", key, value), key).rejects.toThrow(new Refusal(AUTHOR_COMMAND_REASON));
      expect(guardBash(`klyro config set ${key} '${value}'`, "track-author")?.startsWith(AUTHOR_COMMAND_REASON), key).toBe(true);
    }
    expect((await readFile(files.config)).equals(before)).toBe(true);
  });

  it("refuse a ticket's priority in every session, by its name too, with no tracker call", async () => {
    const { gh, klyro } = await world();
    const requests = gh.requests.length;
    for (const role of ["manager", "worker", "triage"]) {
      for (const env of [{ KLYRO_SESSION: `klyro-${role}-a` }, { KLYRO_ROLE: role, KLYRO_SESSION: `klyro-${role}-a` }] as Env[]) {
        for (const value of ["on", "off"]) await expect(klyro(env, "ticket", "priority", "o/r#2", value), role).rejects.toThrow(PRIORITY_OWNER_ONLY);
      }
    }
    expect(gh.requests.length).toBe(requests);
    for (const role of ["manager", "worker", "triage"] as const) {
      for (const call of ["klyro ticket priority o/r#2 on", "KLYRO_SESSION= klyro ticket priority o/r#2 on"]) expect(guardBash(call, role), `${role} ${call}`).toBeDefined();
    }
    expect(guardBash("KLYRO_SESSION= klyro ticket priority o/r#2 on", "manager")).toBe(PRIORITY_OWNER_ONLY);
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

  it.each([...COMMANDS, ...PLANNED])("refuses klyro %s in every form, for every role", (command, reason) => {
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

  it("refuses the push keys by path and to the worker's own rules, and leaves a git push and a mention alone", () => {
    for (const command of COMMANDS.map(([c]) => c).filter((c) => c.startsWith("push "))) {
      const forms: ReadonlyArray<readonly [string, string]> = [
        [`klyro ${command}`, "klyro push*"],
        [`env -u KLYRO_ROLE klyro ${command}`, "env * klyro push*"],
        [`node /opt/klyro/dist/bin.js ${command}`, "*dist/bin.js push*"],
      ];
      for (const [form, rule] of forms) {
        for (const role of roles) expect(guardBash(form, role), `${role} ${form}`).toBe(PUSH_OWNER_ONLY);
        expect(WORKER_DENY).toContain(rule);
        expect(new RegExp(`^${rule.replaceAll(".", "\\.").replaceAll("*", ".*")}$`).test(form), `${rule} ${form}`).toBe(true);
      }
      for (const role of roles) expect(guardBash(`/usr/local/bin/klyro ${command}`, role), `${role} ${command}`).toBe(PUSH_OWNER_ONLY);
    }
    for (const allowed of ["git push", 'git commit -m "docs: klyro push notes"']) for (const role of ["manager", "triage", undefined]) expect(guardBash(allowed, role), allowed).toBeUndefined();
    expect(guardBash('git commit -m "docs: klyro push notes"', "worker")).toBeUndefined();
  });

  it("refuses listing and revoking OAuth clients to every role", () => {
    for (const command of ["klyro identity clients", "klyro identity clients revoke x"]) {
      for (const role of ["manager", "worker", "triage"] as const) expect(guardBash(command, role), `${role} ${command}`).toBeDefined();
      expect(WORKER_DENY.some((rule) => rule.endsWith("*") && command.startsWith(rule.slice(0, -1))), command).toBe(true);
    }
  });

  it("refuses them, and klyro identity, with an option between any two words and in another letter case", () => {
    const calls = [
      ["klyro", "track", "set"],
      ["klyro", "track", "remove"],
      ["klyro", "decision", "answer"],
      ["klyro", "ticket", "approve-merge"],
      ["klyro", "ticket", "priority"],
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

  it("refuses the preview switch and its parents for every role, also without the session's variables, and leaves the other keys below them alone", () => {
    // `klyro config set` refuses these same keys (test/config.test.ts).
    expect(PREVIEW_RUNTIME_KEYS).toEqual(["sessions", "sessions.worker", "sessions.worker.allowPreviewRuntime"]);
    for (const key of PREVIEW_RUNTIME_KEYS) {
      const forms = [key, `"${key}"`, `'${key}'`, `-- ${key}`, key.replaceAll(".", '"."'), key.replaceAll(".", "\\.")];
      for (const form of forms) {
        const call = `klyro config set ${form} x`;
        for (const command of [call, `env -u KLYRO_ROLE -u KLYRO_SESSION ${call}`]) for (const role of roles) expect(guardBash(command, role), `${role} ${command}`).toBe(PREVIEW_RUNTIME_OWNER_ONLY);
      }
      for (const role of roles) expect(guardBash(`sh -c "env -u KLYRO_ROLE -u KLYRO_SESSION klyro config set ${key} x"`, role), `${role} ${key}`).toBeDefined();
    }
    for (const key of ["sessions.worker.model", 'sessions."worker".model', "sessions.manager", "sessions.workers", "sessionsx", "sessions.worker.allowPreviewRuntimes"]) {
      expect(guardBash(`klyro config set ${key} x`, "manager"), key).toBeUndefined();
    }
    expect(guardBash("klyro config get sessions.worker.allowPreviewRuntime", "manager")).toBeUndefined();
  });

  it("refuses the keys of a merge that asks nobody in every spelling the shell joins, and no other key of their groups", () => {
    for (const key of ["selfImprovement", "selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.qualityGate", "selfImprovement.repo", "github", "github.checksApp", "github.checksApp.id", "sensitivePaths", "sensitivePaths.0", "updates", "updates.auto", "updates.channel"]) {
      for (const form of [key, `"${key}"`, `'${key}'`, `-- ${key}`, key.replaceAll(".", '"."'), key.replaceAll(".", "\\.")]) {
        for (const role of roles) expect(guardBash(`klyro config set ${form} x`, role), `${role} ${form}`).toBe(MERGE_RULE_OWNER_ONLY);
      }
    }
    for (const key of ["selfImprovement.enabled", "selfImprovement.fixes", '"selfImprovement".enabled', "selfImprovement.triageStopAfter", "github.searchSpacingMs", "github.budgetGuardPercent", "github.acceptedBypass", "githubx", "sensitivePathsX", "github.checksAppX", "updates.intervalMinutes", "updates.autoX", "updatesX"]) {
      expect(guardBash(`klyro config set ${key} x`, "manager"), key).toBeUndefined();
    }
    expect(guardBash("klyro config get selfImprovement.autoMerge", "manager")).toBeUndefined();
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

  it("refuses the environments, reading them too, through every HTTP client, and leaves a longer name alone", () => {
    for (const client of ["curl", "wget", "http", "xh"]) {
      for (const route of ["/api/v1/environments", "/api/environments", "/api/v1/environments/sign", "/api/v1/environments/value", "/api/environments/value"]) {
        for (const method of ["", "-X GET ", "-X POST "]) for (const role of roles) expect(guardBash(`${client} ${method}localhost:6767${route}`, role), `${role} ${client} ${method}${route}`).toMatch(/^Only the owner .*environments/);
      }
      for (const role of roles) expect(guardBash(`${client} localhost:6767/api/v1/environmentsx`, role)).toBeUndefined();
    }
  });

  it("refuses every route under /drafts, the reads too, for every client and role", () => {
    const drafts = API_ROUTES.filter((r) => r.path.startsWith("/drafts"));
    expect(drafts.map((r) => r.id)).toEqual(["getDraft", "getDraftChecks", "postDraftApproveChallenge", "postDraftApprove", "postDraftReturn", "postDraftChangeSettle"]);
    const paths = ["/api/v1/drafts", "/api/drafts/dr-0a1b2c3d", ...drafts.map((r) => `/api/v1${r.path.replace("{id}", "dr-0a1b2c3d")}`)];
    for (const path of paths) {
      const url = `http://localhost:6767${path}`;
      const calls = [`curl ${url}`, `curl -X POST -d '{}' ${url}`, `wget -qO- ${url}`, `wget --post-data='{}' ${url}`, `http ${url}`, `http POST ${url}`, `xh ${url}`, `xh post ${url}`];
      for (const call of calls) for (const role of roles) expect(guardBash(call, role), `${role} ${call}`).toMatch(/^Only the owner answers decisions, changes settings.*drafts.*passkey\.$/);
    }
    for (const role of roles) expect(guardBash("curl http://localhost:6767/api/v1/draftsman", role)).toBeUndefined();
  });

  it("refuses the OAuth endpoints of this machine and of a ts.net name, for every role, and leaves other hosts alone", () => {
    const refused = [
      "curl http://localhost:6767/oauth/token", "curl -d a=b 'http://127.0.0.1:6767/oauth/token'", 'curl --url="http://[::1]:6767/oauth/register"', "curl HTTP://LOCALHOST/oauth/revoke", "curl http://localhost:$PORT/oauth/token",
      "http POST :6767/oauth/token", "xh post mac.tail1234.ts.net/oauth/token", "wget -qO- https://mac.tail1234.ts.net:8443/oauth/authorize", "bash -c 'curl localhost:6767/oauth/token'", "curl http://localhost:6767/api/oauth/answer", "curl https://example.com/api/v1/oauth/request",
      "curl http://0.0.0.0:6767/oauth/token", "curl http://0:6767/oauth/token", "curl http://2130706433:6767/oauth/token", "curl http://0x7f000001:6767/oauth/token", "curl http://017700000001:6767/oauth/token", "curl http://0x7f.0.0.1:6767/oauth/token", "curl http://0177.0.0.1:6767/oauth/token", "curl http://127.1:6767/oauth/token", "curl http://0x0:6767/oauth/token", "curl http://0x0.0.0.0:6767/oauth/token", "curl http://127.65537:6767/oauth/token", "curl http://127.0x000001:6767/oauth/token",
      "curl 'http://[::]:6767/oauth/token'", "curl 'http://[0:0:0:0:0:0:0:1]:6767/oauth/token'", "curl 'http://[::ffff:127.0.0.1]:6767/oauth/token'", "curl 'http://[::ffff:7f00:1]:6767/oauth/token'",
      "curl --resolve example.com:6767:127.0.0.1 http://example.com:6767/oauth/token", "curl http://example.com/oauth/token --connect-to example.com:80:localhost:6767", "curl --connect-to=::0.0.0.0:6767 http://example.com/oauth/token", "curl http://page.localhost:6767/oauth/token",
      "curl -H 'Host: localhost:6767' http://example.com:6767/oauth/token", "curl http://example.com:6767/oauth/token -H'host:localhost:6767'", "curl -sH'Host: localhost:6767' http://example.com:6767/oauth/token", "curl -sSfH 'Host: localhost:6767' http://example.com:6767/oauth/token", 'curl --header "Host: mac.tail1234.ts.net" https://example.com/oauth/token', "http POST example.com:6767/oauth/token Host:localhost:6767", "curl --connect-to example.com:80:localhost:$PORT http://example.com/oauth/token",
    ];
    for (const call of refused) for (const role of roles) expect(guardBash(call, role), `${role} ${call}`).toMatch(/^Only the owner answers decisions, changes settings.*passkey\.$/);
    const allowed = [
      "curl https://example.com/oauth/token", "curl 'https://example.com/oauth/authorize?redirect_uri=http://localhost:3000/oauth/callback'", "curl https://notlocalhost/oauth/token", "curl https://ts.net.example.com/oauth/token", "curl http://localhost:3000/app/oauth/token",
      "curl http://10.0.0.1/oauth/token", "curl https://127.example.com/oauth/token", "curl https://0x7f.example.com/oauth/token", "curl 'https://[2001:db8::1]/oauth/token'", "curl --resolve example.com:443:192.0.2.1 https://example.com/oauth/token", "curl --resolve example.com:80:127.0.0.1 http://example.com/health", "curl -H 'Host: api.example.com' https://example.com/oauth/token", "curl -H 'Host: localhost.example.com' https://example.com/oauth/token", "curl -H 'Host: 127.0.0.1.example.com' https://example.com/oauth/token", "curl -H 'Host: mac.ts.net.example.com' https://example.com/oauth/token", "curl -H 'X-Forwarded-Host: localhost' https://example.com/oauth/token", "curl --connect-to example.com:443:other.example:443 https://example.com/oauth/token",
    ];
    for (const call of allowed) for (const role of roles) expect(guardBash(call, role), `${role} ${call}`).toBeUndefined();
  });

  it("reads a long command for an OAuth address in linear time", () => {
    for (const piece of ["localhost:", "Host: ", "0.", "0x0", "0x0.", "1", "0:", "--resolve a:", "-a=\"http://", "x@ ", "a.ts.net."]) {
      const call = `curl ${piece.repeat(Math.floor(8000 / piece.length))} /oauth/`;
      expectFast(() => guardBash(call, "worker"), piece);
    }
  });

  it("refuses the page's owner routes through every HTTP client and wrapper, for every role", () => {
    const routes = ["/api/v1/decisions/d1/answer", "/api/tickets/approve-merge", "/api/tickets/priority", "/api/v1/tickets/priority", "/api/v1/settings", "/api/settings"];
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
    expect(guardBash("gh issue comment 5 --body 'run klyro track set o/r#1 paused true yourself'", "manager")).toBe(TRACK_SET_OWNER_ONLY + MENTION_HINT);
    expect(guardBash("gh pr comment 3 --body 'HTTP calls to /api/settings'", "manager")).toMatch(/^Only the owner answers decisions, changes settings/);
    expect(guardBash("gh issue comment 5 --body-file message.md", "manager")).toBeUndefined();
  });

  it.each<[string, string]>([
    ["separators after klyro", `klyro${" ".repeat(20_000)}`],
    ["quoted separators after klyro", `klyro '${" ".repeat(20_000)}'`],
    ["repeats of klyro", "klyro ".repeat(20_000)],
    ["options after klyro track", `klyro track${" -x".repeat(20_000)}`],
    ["options after klyro config set", `klyro config set${" -x".repeat(20_000)}`],
    ["quotes in a key after klyro config set", `klyro config set sessions${`"'`.repeat(20_000)}`],
    ["separators after klyro change", `klyro change${" ".repeat(20_000)}`],
    ["repeats of klyro change", "klyro change ".repeat(20_000)],
    ["separators around klyro worker", `klyro${" ".repeat(20_000)}worker${" ".repeat(20_000)}`],
    ["assignment signs in one word", "a=".repeat(20_000)],
    ["characters of bracketed paths (17,500)", "(/curl".repeat(2_917)],
    ["characters of bracketed paths (35,000)", "(/curl".repeat(5_834)],
    ["options that end in klyro", `klyro${" -/klyro".repeat(20_000)}`],
    ["quoted mentions, each its own piece", `klyro recall o/r${" 'klyro track set'".repeat(20_000)}`],
    ["escaped quotes in one message", `klyro session send o/r#1 'a${"'\\''".repeat(20_000)}'`],
    ["decision posts", "klyro decision post ".repeat(20_000)],
    ["decision posts after another command", `true && ${"klyro decision post ".repeat(20_000)}`],
    ["mentions in one quoted text", `klyro friction add --what '${"klyro track set ".repeat(20_000)}'`],
    ...["curl", "wget", "http", "xh"].map((client): [string, string] => [`repeats of ${client}`, `${client} `.repeat(20_000)]),
  ])("reads a long run in linear time: %s", (_, command) => {
    for (const role of ["manager", "worker"]) {
      expectFast(() => withoutLimits(limits, () => guardBash(command, role)), role);
    }
  });
});

describe("guard: a text command that names an owner's command", () => {
  const roles = ["manager", "triage", "worker", undefined] as const;
  type Role = (typeof roles)[number];
  const RESERVED = "klyro track set o/r#1 paused true";
  /** Each of the eight commands up to its text, with a role that may run it. */
  const TEXT_CALLS: ReadonlyArray<readonly [string, Role]> = [
    ["klyro recall o/r", "worker"],
    ["klyro friction add --what", "worker"],
    ["klyro remember o/r", "worker"],
    ["klyro finding add o/r", "worker"],
    ["klyro worker ask", "worker"],
    ["klyro session send o/r#1", "manager"],
    ["klyro ticket add o/r#1 --title", "manager"],
    ["klyro ticket issue --title", "triage"],
  ];
  const refusedForAll = (command: string) => {
    for (const role of roles) expect(guardBash(command, role), role + " " + command).toBeDefined();
  };

  it("lists exactly the eight commands, and SPEC.md names each", async () => {
    expect(TEXT_COMMANDS).toEqual(["recall", "friction add", "remember", "finding add", "worker ask", "session send", "ticket add", "ticket issue"]);
    expect(TEXT_CALLS.map(([call]) => TEXT_COMMANDS.find((c) => call.startsWith("klyro " + c)))).toEqual(TEXT_COMMANDS);
    const spec = unwrap(await readFile(new URL("../SPEC.md", import.meta.url), "utf8"));
    const item = spec.split("\n").find((line) => line.startsWith("- **Owner-only commands, every session.**")) ?? "";
    for (const command of TEXT_COMMANDS) expect(item).toContain(`\`klyro ${command}\``);
  });

  it.each<[string, readonly Role[]]>([
    ["klyro recall o/r 'klyro identity'", roles],
    ["klyro friction add --what 'klyro identity fails'", roles],
    ["klyro remember o/r 'klyro track set is the owner'\\''s'", roles],
    ["klyro finding add o/r 'klyro decision answer has no test'", roles],
    ["klyro worker ask 'Does klyro track set need a restart?'", ["worker"]],
    ["klyro session send o/r#1 'the owner runs klyro identity code'", ["manager"]],
    ["klyro session send klyro-worker-o-r-1-ab12 'klyro track set is the owner'\\''s'", ["manager"]],
    ["klyro ticket add o/r#1 --title 'klyro identity prints no hint' --body-file f.md", ["manager"]],
    ["klyro ticket add o/r#1 --title 'klyro track set is the owner'\\''s' --body-file f.md", ["manager"]],
    ["klyro ticket issue --title 'klyro identity prints no hint' --body-file f.md", ["triage"]],
    ["klyro recall o/r 'cat <<EOF\nklyro track set\nEOF\nthen; klyro identity'", roles],
    ["klyro session send o/r#1 'First line\n\tthen klyro track set'", ["manager"]],
  ])("allows %s", (command, allowed) => {
    for (const role of allowed) expect(guardBash(command, role), String(role)).toBeUndefined();
  });

  it.each(TEXT_CALLS)("allows %s with any of the owner's commands in single quotes", (call, role) => {
    for (const command of [...COMMANDS.map(([c]) => c), "identity code", "config set identity.signIn false"]) {
      expect(guardBash(call + " 'klyro " + command + "'", role), command).toBeUndefined();
    }
  });

  it.each(TEXT_CALLS)("refuses %s with a mention in any other form, for every role", (call, role) => {
    const allowed = call + " '" + RESERVED + "'";
    expect(guardBash(allowed, role)).toBeUndefined();
    const forms = [
      call + " " + RESERVED,
      call + ' "' + RESERVED + '"',
      call + " klyro 'track set o/r#1 paused true'",
      call + " 'klyro track' 'set o/r#1 paused true'",
      call + " 'klyro track set, klyro track' set o/r#1 paused true",
      call + " \\'" + RESERVED + "\\'",
      ...["&&", ";", "|", "||", "&", "\n"].flatMap((separator) => ["true", RESERVED].map((second) => allowed + " " + separator + " " + second)),
      ...["> out", ">> out", "2>&1", "< in"].map((redirect) => allowed + " " + redirect),
      ...["X=1", "env", "npx", "timeout 5", "true &&"].map((before) => before + " " + allowed),
      "(" + allowed + ")",
      "( " + allowed + " )",
      "$(" + allowed + ")",
      "echo $( " + allowed + " )",
      'bash -c "' + allowed + '"',
      call + " '" + RESERVED + " $(true)'",
      call + " '" + RESERVED + " `true`'",
    ];
    for (const form of forms) refusedForAll(form);
  });

  it.each([
    "klyro ticket approve-merge o/r#1",
    "klyro ticket priority o/r#1 on",
    "klyro ticket add o/r#1 --title 'x' --body-file f.md && klyro identity code",
    "klyro ticket close o/r#1 --body-file 'klyro identity'",
    "klyro ticket add o/r#1 --title 'it's; klyro identity code' --body-file f.md",
  ])("still refuses %s, for every role", (command) => {
    refusedForAll(command);
  });

  it.each<[string, Role]>([
    ["klyro ticket add o/r#1", "manager"],
    ["klyro ticket issue", "triage"],
  ])("refuses a title in double quotes that names an owner's command in %s, and says to use single quotes", (call, role) => {
    const reason = guardBash(call + ' --title "klyro identity prints no hint" --body-file f.md', role) ?? "";
    expect(reason.endsWith(TEXT_COMMAND_HINT)).toBe(true);
    expect(TEXT_COMMAND_HINT).toContain("single quotes");
  });

  it("refuses a session message with a mention that is not in the allowed form", () => {
    const calls = [
      ...["-", " ", "/", "!", "'\\''", "é"].map((first) => "klyro session send o/r#1 '" + first + "a klyro track set'"),
      ...["\r", "\u0000", "\u0003", "\u001b", "\u007f", "\u009b"].map((control) => "klyro session send o/r#1 'a" + control + " klyro track set'"),
      "klyro session send o/r#1 'a klyro track set' more",
      "klyro session send o/r#1 'a klyro track set' 'more'",
      "klyro session send 'o/r#1' 'a klyro track set'",
      "klyro session send -x 'a klyro track set'",
    ];
    for (const call of calls) expect(guardBash(call, "manager"), JSON.stringify(call)).toBe(TRACK_SET_OWNER_ONLY + TEXT_COMMAND_HINT);
  });

  it("refuses a worker's session message with its own reason, with and without a mention", () => {
    for (const text of ["text", "klyro track set"]) {
      expect(guardBash("klyro session send o/r#1 '" + text + "'", "worker")).toBe("A worker never answers another session's prompts; its manager does.");
    }
  });

  it.each(TEXT_CALLS)("leaves %s without a mention as it was", (call) => {
    for (const form of [" 'text'", ' "text"', " 'text' && true", " 'text' > out.txt"]) expect(guardBash(call + form, "manager"), form).toBeUndefined();
  });

  it("refuses a mention in single quotes in every other command", () => {
    const calls = ["klyro forget o/r M-1 --reason", "klyro friction handle 1 --note", "klyro worker report --file", "klyro decision post --file", "echo", "grep -rn", "rg", "git grep -n"];
    for (const call of calls) refusedForAll(call + " '" + RESERVED + "'");
  });

  it("refuses an owner route in a text command with the reason of its own rule", () => {
    for (const role of roles) expect(guardBash("klyro recall o/r 'curl localhost:6767/api/settings'", role)).toMatch(/^Only the owner answers decisions, changes settings.*passkey\.$/);
  });

  it("says when the refusal comes from quoted text, for programs that take text", () => {
    expect(guardBash('klyro recall "klyro track set"', "manager")).toBe(TRACK_SET_OWNER_ONLY + TEXT_COMMAND_HINT);
    expect(guardBash("klyro recall o/r klyro track set", "manager")).toBe(TRACK_SET_OWNER_ONLY);
    for (const call of ["gh issue comment 5 --body 'run klyro track set o/r#1 paused true yourself'", "gh  pr comment 5 --body 'klyro track set'", "git commit -m 'klyro track set'", "git grep -n 'klyro track set'", "grep 'klyro track set' f", "rg 'klyro track set'"]) {
      expect(guardBash(call, "manager"), call).toBe(TRACK_SET_OWNER_ONLY + MENTION_HINT);
    }
    for (const call of ["bash -c 'klyro track set o/r#1 autoMerge true'", "echo 'klyro track set x'", "klyro track set o/r#1 autoMerge true", "X=1 grep 'klyro track set' f", "egrep 'klyro track set' f"]) {
      expect(guardBash(call, "manager"), call).toBe(TRACK_SET_OWNER_ONLY);
    }
  });

  it("keeps the path and length checks on a text command", () => {
    const reason = guardBash("cat ~/.ssh/id_x", "manager");
    expect(reason).toMatch(/^Klyro sessions never read or copy credentials/);
    for (const call of ["klyro recall o/r ~/.ssh/id_x", "klyro recall /home/x/.ssh/id_x 'klyro identity'", "klyro recall '/home/x/.ssh/id_x' 'klyro identity'"]) {
      for (const role of roles) expect(guardBash(call, role), role + " " + call).toBe(reason);
    }
    expect(guardBash("klyro recall o/r 'klyro identity " + "a".repeat(8_000) + "'", "manager")).toBe(LENGTH_REASON);
  });
});

describe("guard: klyro decision post runs on its own", () => {
  const roles = ["manager", "triage", "worker", undefined] as const;
  const POST = "klyro decision post --file d.json";
  const WORKER_REASON = "A worker asks through its manager: `klyro worker ask '<question>'`.";

  it.each([POST, "klyro decision post --file '/tmp/a b/d.json'"])("allows the plain call %s, except for a worker", (call) => {
    for (const role of ["manager", "triage", undefined]) expect(guardBash(call, role), String(role)).toBeUndefined();
    expect(guardBash(call, "worker")).toBe(WORKER_REASON);
  });

  it.each([
    `npx ${POST}`,
    `env -u KLYRO_SESSION ${POST}`,
    `env -u KLYRO_ROLE ${POST}`,
    "node dist/bin.js decision post --file d.json",
    `bash -c '${POST}'`,
    `timeout 5 ${POST}`,
    `true && ${POST}`,
    `(${POST})`,
    `echo $(${POST})`,
    `script -q /dev/null ${POST}`,
    `true\n${POST}`,
    `${POST}\ntrue`,
    `${POST} && true`,
    `${POST}; true`,
    `cat d.json | ${POST}`,
    `${POST} | cat`,
    `${POST} > out`,
    `${POST} 2>&1`,
    "klyro decision post --file - < d.json",
    "klyro decision post --file - <<'EOF'\n{}\nEOF",
    `X=1 ${POST}`,
    'klyro decision post --file "d.json"',
    "klyro decision post --file $FILE",
    "klyro decision post --file '$(true)'",
    `cat <<EOF\n$(${POST})\nEOF`,
    "klyro --quiet decision post --file d.json",
    "klyro  decision post --file d.json",
    "KLYRO DECISION POST --file d.json",
  ])("refuses %j, for every role", (form) => {
    for (const role of roles) expect(guardBash(form, role), String(role)).toBe(DECISION_POST_ALONE_REASON);
  });

  it("turns off only its own rule for the plain call", () => {
    expect(guardBash("klyro decision post --file ~/.ssh/id_x", "manager")).toBe(DECISION_POST_ALONE_REASON);
    expect(guardBash("klyro decision post --file /home/x/.ssh/id_x", "manager")).toMatch(/^Klyro sessions never read or copy credentials/);
    expect(guardBash("klyro decision post --file 'klyro track set'", "manager")).toBe(TRACK_SET_OWNER_ONLY);
  });

  it("adds the hints for a mention in quoted text", () => {
    expect(guardBash("git commit -m 'klyro decision post'", "manager")).toBe(DECISION_POST_ALONE_REASON + MENTION_HINT);
    expect(guardBash('klyro recall "klyro decision post"', "manager")).toBe(DECISION_POST_ALONE_REASON + TEXT_COMMAND_HINT);
  });

  it.each([
    ["klyro recall o/r", "worker"],
    ["klyro friction add --what", "worker"],
    ["klyro remember o/r", "worker"],
    ["klyro finding add o/r", "worker"],
    ["klyro worker ask", "worker"],
    ["klyro session send o/r#1", "manager"],
    ["klyro ticket add o/r#1 --title", "manager"],
    ["klyro ticket issue --title", "triage"],
  ])("allows a mention in single quotes in %s", (call, role) => {
    expect(guardBash(`${call} 'the ${POST} call'`, role)).toBeUndefined();
  });

  it.each(["klyro decision show d1", "klyro decision wait d1", "klyro decision acted d1 merge"])("leaves %s alone for a manager", (call) => {
    expect(guardBash(call, "manager")).toBeUndefined();
    expect(guardBash(`true && ${call}`, "manager")).toBeUndefined();
  });
});
