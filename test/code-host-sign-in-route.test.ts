import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import { activityLog, type ContextDeps, identityStore, runtimeSignIns } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import type { RunResult } from "../src/exec.js";
import { GITHUB_TOKEN_VARIABLES } from "../src/secrets.js";
import { API_PREFIX, type ServerSide } from "../src/web/api.js";
import { SIGN_IN_WAIT_MS } from "../src/web/runtime-sign-ins.js";
import { codeHostViewSchema, runtimeSignInResultSchema } from "../src/web/schemas-admin.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import type { SignInPage } from "../src/web/signin.js";
import type { WebViews } from "../src/web/views.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { FakeSignInTmux, ManualTimers, settle, until } from "./sign-in-rig.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ORIGIN = "http://localhost:6767";
const PATH = "/admin/code-host-sign-in";
const GITHUB = { provider: "github" };
const ACTION = { id: "code-host-sign-in", ...GITHUB };
const RUNTIME = { runtime: "github", sessions: false };
const HINT = "install the GitHub CLI: https://cli.github.com";
const FOR_BOTH = "This signs gh in to GitHub, for Klyro's sessions and for Klyro itself.";

type Gh = "signed in" | "signed out" | "not installed" | "no answer";
const GH: Readonly<Record<Gh, RunResult>> = {
  "signed in": { code: 0, stdout: "fixture-of-gh\n", stderr: "" },
  "signed out": { code: 1, stdout: "", stderr: "not logged in" },
  "not installed": { code: 127, stdout: "", stderr: "" },
  "no answer": { code: 124, stdout: "", stderr: "" },
};

/** The localhost page's handlers over a state of its own, with a runtime whose id is `github`; `gh`, GitHub and tmux are made up. */
async function world({ passkey = true, env = {}, gh = "signed out", github = 200, begin = true }: { passkey?: boolean; env?: Record<string, string>; gh?: Gh; github?: number; begin?: boolean } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ runtimes: { github: { kind: "codex", command: "cx-cli" } } }));
  const clock = new FakeClock();
  const tmux = new FakeSignInTmux();
  const timers = new ManualTimers();
  /** What the outside answers now, and what it was asked. */
  const outside = { gh, github, starts: [] as string[], requests: 0, gate: undefined as Promise<void> | undefined };
  const run: ContextDeps["run"] = async (program, args, options): Promise<RunResult> => {
    if (program === "tmux") return tmux.run(program, args, options);
    if (program === "cx-cli") return { code: 0, stdout: args[0] === "--version" ? "codex-cli 0.180.0" : "Logged in", stderr: "" };
    outside.starts.push([program, ...args].join(" "));
    await outside.gate;
    return GH[outside.gh];
  };
  const fetchImpl = (async () => {
    outside.requests += 1;
    const body = outside.github === 200 ? { data: { viewer: { login: "octo-owner" }, rateLimit: null } } : { message: "no" };
    return new Response(JSON.stringify(body), { status: outside.github, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const deps: ContextDeps = { env: { PATH: "/bin", ...env }, paths, run, clock, home: "/home/owner", github: { fetch: fetchImpl, throttle: false } };
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const signIns = runtimeSignIns(deps, { log, spawn: tmux.spawn, after: timers.after });
  if (begin) signIns.begin();
  const handling = {
    signer, passkeys, clock, page, port: 6767, admin: createAdminService(deps, {} as WebViews, passkeys), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log, signIns,
  } as unknown as Handling;
  const request = async (method: "GET" | "POST", path: string, body?: unknown, side: ServerSide = "local", over: Handling = handling) => {
    const headers = { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" };
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers }) as unknown as IncomingMessage;
    const answer = { status: 0, text: "" };
    const res = {
      writeHead: (code: number) => {
        answer.status = code;
        return res;
      },
      end: (chunk?: unknown) => void (answer.text += String(chunk ?? "")),
    };
    await dispatch(req, res as unknown as ServerResponse, new URL(`${API_PREFIX}${path}`, ORIGIN), localhostHandlers(over), side, recordingOf(over, page));
    return { status: answer.status, body: JSON.parse(answer.text) as Record<string, any> };
  };
  const key = new SoftAuthenticator(ORIGIN);
  if (passkey) await signer.register(key.register(await signer.registrationOptions()) as never);
  const sign = async (action: unknown = ACTION) => {
    const challenge = await request("POST", "/admin/sign", { action: { kind: "admin", action } });
    expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
    return key.sign(challenge.body as { challenge: string });
  };
  const post = (body: unknown, side?: ServerSide, over?: Handling) => request("POST", PATH, body, side, over);
  const start = async () => post({ ...GITHUB, assertion: await sign() });
  const startRuntime = async (action: unknown = { id: "runtime-sign-in", ...RUNTIME }) => request("POST", "/admin/runtime-sign-in", { ...RUNTIME, assertion: await sign(action) });
  /** Opens the terminal of a run, as the WebSocket does. */
  const open = async (run: string) => {
    const before = tmux.of("new-session").length;
    const taken = signIns.take(run) ?? expect.fail("no such run");
    const screen = taken({ cols: 90, rows: 30 }, { output: () => true, ended: () => {}, failed: () => {} });
    await until(() => tmux.of("new-session").length > before);
    await settle();
    return screen;
  };
  const waiting = () => timers.count(SIGN_IN_WAIT_MS);
  /** That no run is kept and no program was started. */
  const nothing = () => expect([waiting(), tmux.of("new-session")]).toEqual([0, []]);
  /** All that Klyro wrote: its log and every file of the state folder. */
  const written = async () => {
    const files = (await readdir(paths.stateDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return [...(await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))), ...logged].join("\n");
  };
  return { paths, passkeys, tmux, timers, outside, logged, handling, signIns, request, sign, post, start, startRuntime, open, waiting, nothing, written };
}

/** What `new-session` starts, and that it sets no variable. */
function started(tmux: FakeSignInTmux): readonly string[] {
  const [args = []] = tmux.of("new-session");
  expect(args).not.toContain("-e");
  return args.slice(args.indexOf("--") + 1);
}

describe("starting GitHub's sign-in from the page", () => {
  it.each([
    ["gh signed out", { gh: "signed out" }],
    ["GitHub refusing the sign-in of gh", { gh: "signed in", github: 401 }],
  ] as const)("answers a run with %s, and starts gh alone once its terminal opens", async (_name, state) => {
    const w = await world(state);
    const answer = await w.start();
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const { run, command, sentence } = runtimeSignInResultSchema.parse(answer.body);
    expect(run).toMatch(/^[0-9a-f]{64}$/);
    expect([command, sentence]).toEqual(["gh auth login", FOR_BOTH]);
    expect(w.tmux.of("new-session")).toEqual([]);
    await w.open(run);
    expect(started(w.tmux)).toEqual(["gh", "auth", "login"]);
  });

  it.each(["GITHUB_TOKEN", "GH_TOKEN"])("names %s, which Klyro keeps using, and starts the same three words", async (name) => {
    const w = await world({ env: { [name]: "fixture-marker" } });
    const { status, body } = await w.start();
    expect([status, body.command, body.sentence]).toEqual([200, "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login", `This signs gh in to GitHub for Klyro's sessions. Klyro itself keeps using ${name}.`]);
    await w.open(body.run);
    expect(started(w.tmux)).toEqual(["gh", "auth", "login"]);
  });

  it("gives gh none of the server's token variables, and shows their value nowhere", async () => {
    const kept = { GH_CONFIG_DIR: "/gh", GH_HOST: "example.com" };
    const w = await world({ env: { ...Object.fromEntries(GITHUB_TOKEN_VARIABLES.map((name) => [name, "fixture-marker"])), ...kept } });
    const answer = await w.start();
    expect(answer.status).toBe(200);
    const screen = await w.open(answer.body.run);
    w.tmux.answers["kill-session"] = () => ({ code: 1, stderr: "fixture-marker" });
    screen.end();
    await screen.done;
    expect(w.tmux.of("new-session")).toHaveLength(1);
    for (const call of w.tmux.calls) expect(call.env).toEqual({ PATH: "/bin", ...kept });
    expect(w.logged).toEqual(["sign-in of github (code host): the end of its tmux session failed"]);
    for (const text of [JSON.stringify(answer.body), JSON.stringify(w.tmux.calls.map((call) => call.args)), w.outside.starts.join("\n"), await w.written()]) expect(text).not.toContain("fixture-marker");
  });

  it.each<[string, Parameters<typeof world>[0], string]>([
    ["gh signed in and taken by GitHub", { gh: "signed in" }, "Klyro and its sessions use the sign-in of gh."],
    ["gh not installed", { gh: "not installed" }, `gh is not installed, so neither Klyro nor its sessions can use GitHub. To get it: ${HINT}`],
    ["no answer of gh in time", { gh: "no answer" }, "gh did not answer in time. Check again."],
    ["no clear answer of GitHub", { gh: "signed in", github: 500 }, "gh is signed in, but GitHub gave no clear answer. Check again."],
    ["a variable set and gh signed in", { gh: "signed in", env: { GH_TOKEN: "fixture" } }, "Klyro uses GH_TOKEN. Sessions use the sign-in of gh."],
  ])("refuses %s, and uses up no challenge", async (_name, state, text) => {
    const w = await world(state);
    const assertion = await w.sign();
    expect(await w.post({ ...GITHUB, assertion })).toEqual({ status: 409, body: { error: `there is no sign-in to run: ${text}` } });
    w.nothing();
    Object.assign(w.outside, { gh: "signed out" });
    expect((await w.post({ ...GITHUB, assertion })).status).toBe(200);
  });
});

describe("what a start needs", () => {
  it("is a passkey on the Mac, also one that goes while gh is asked", async () => {
    const none = await world({ passkey: false });
    expect(await none.post(GITHUB)).toEqual({ status: 409, body: { error: "signing in to GitHub needs your passkey; register one under Passkey in Settings first" } });
    expect(none.outside.starts).toEqual([]);
    none.nothing();
    const w = await world();
    let release = () => {};
    w.outside.gate = new Promise((resolve) => (release = resolve));
    const answer = w.post({ ...GITHUB, assertion: await w.sign() });
    await until(() => w.outside.starts.length > 0);
    await w.passkeys.remove();
    release();
    expect(await answer).toEqual({ status: 409, body: { error: expect.stringMatching(/^signing in to GitHub needs your passkey/) } });
    w.nothing();
  });

  it("is a signature over exactly this action, which counts once and for no runtime's sign-in", async () => {
    const w = await world();
    expect((await w.post({ ...GITHUB, assertion: await w.sign({ id: "runtime-sign-in", ...RUNTIME }) })).status).toBe(403);
    w.nothing();
    expect((await w.startRuntime(ACTION)).status).toBe(403);
    w.nothing();
    const assertion = await w.sign();
    const { run } = (await w.post({ ...GITHUB, assertion })).body;
    await w.timers.fire(SIGN_IN_WAIT_MS);
    expect(w.signIns.take(run)).toBeUndefined();
    expect((await w.post({ ...GITHUB, assertion })).status).toBe(403);
    w.nothing();
  });

  it("is a body with nothing more in it", async () => {
    const w = await world();
    const assertion = await w.sign();
    for (const wrong of [{ provider: "gitlab" }, {}, ...[{ command: "sh" }, { args: ["-c"] }, { host: "example.com" }, { env: { A: "b" } }].map((extra) => ({ ...GITHUB, ...extra }))]) {
      expect((await w.post({ ...wrong, assertion })).status, JSON.stringify(wrong)).toBe(400);
    }
    expect(w.outside.starts).toEqual([]);
    w.nothing();
  });

  it("is the localhost page, and a server with the sign-ins", async () => {
    const w = await world();
    const assertion = await w.sign();
    for (const side of ["remote", "remote-full"] as const) expect((await w.post({ ...GITHUB, assertion }, side)).status).toBe(403);
    const { signIns: _none, ...without } = w.handling;
    expect((await w.post({ ...GITHUB, assertion }, "local", without as Handling)).status).toBe(404);
    expect(w.outside.starts).toEqual([]);
    w.nothing();
  });

  it("waits until the sign-ins of an earlier server are ended", async () => {
    const w = await world({ begin: false });
    let answered = false;
    const answer = w.post({ ...GITHUB, assertion: await w.sign() }).finally(() => (answered = true));
    await settle();
    expect([answered, w.tmux.calls.length, w.outside.starts.length]).toEqual([false, 0, 0]);
    w.signIns.begin();
    expect((await answer).status).toBe(200);
  });
});

describe("one at a time", () => {
  it("asks neither gh nor GitHub and uses up no challenge without an assertion or beside an open one", async () => {
    const w = await world({ gh: "signed in", github: 401 });
    expect(await w.post(GITHUB)).toEqual({ status: 403, body: { error: "signing in to GitHub needs your passkey" } });
    expect([w.outside.starts, w.outside.requests]).toEqual([[], 0]);
    const { run } = (await w.start()).body;
    const assertion = await w.sign();
    const asked = [w.outside.starts.length, w.outside.requests];
    const refused = { status: 409, body: { error: "a sign-in to GitHub is already open" } };
    expect(await w.post({ ...GITHUB, assertion })).toEqual(refused);
    const screen = await w.open(run);
    expect(await w.post({ ...GITHUB, assertion })).toEqual(refused);
    expect([w.outside.starts.length, w.outside.requests]).toEqual(asked);
    screen.end();
    await screen.done;
    await settle();
    expect((await w.post({ ...GITHUB, assertion })).status).toBe(200);
  });

  it("gives one run for two signed starts at once", async () => {
    const w = await world();
    const bodies = [{ ...GITHUB, assertion: await w.sign() }, { ...GITHUB, assertion: await w.sign() }];
    const statuses = (await Promise.all(bodies.map((body) => w.post(body)))).map((answer) => answer.status).sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);
    expect(w.waiting()).toBe(1);
  });

  it("starts again after a run nobody took for 30 seconds, and after one that was killed", async () => {
    const w = await world();
    const first = (await w.start()).body.run;
    await w.timers.fire(SIGN_IN_WAIT_MS);
    expect(w.signIns.take(first)).toBeUndefined();
    const screen = await w.open((await w.start()).body.run);
    screen.end();
    await screen.done;
    await settle();
    expect((await w.start()).status).toBe(200);
  });

  it("runs beside the sign-in of a runtime with the id github, and refuses a second of either", async () => {
    const w = await world();
    for (const start of [w.start, w.startRuntime]) {
      const answer = await start();
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      await w.open(answer.body.run);
    }
    expect(w.tmux.of("new-session").map((args) => args.slice(args.indexOf("--") + 1))).toEqual([["gh", "auth", "login"], ["cx-cli", "login"]]);
    expect(await w.start()).toEqual({ status: 409, body: { error: "a sign-in to GitHub is already open" } });
    expect(await w.startRuntime()).toEqual({ status: 409, body: { error: "a sign-in of github is already open" } });
  });
});

describe("afterwards", () => {
  it("has one line in the activity log with the subject alone, and the run nowhere", async () => {
    const w = await world();
    const { run } = (await w.start()).body;
    const screen = await w.open(run);
    w.tmux.clients[0]?.output("PRINTED-MARKER");
    screen.input(Buffer.from("TYPED-MARKER"));
    screen.end();
    await screen.done;
    const lines = (await readFile(join(w.paths.stateDir, "activity-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([{ at: expect.any(String), actor: { client: "local-browser", device: null }, signed: true, action: "postCodeHostSignIn", subject: "github", ok: true }]);
    const text = await w.written();
    for (const secret of [run, "MARKER"]) expect(text).not.toContain(secret);
  });

  it("shows the new sign-in at the next read, with no restart", async () => {
    const w = await world();
    const read = async () => codeHostViewSchema.parse((await w.request("GET", "/admin/code-host")).body).signIn;
    expect((await read()).state).toBe("signed-out");
    const screen = await w.open((await w.start()).body.run);
    w.outside.gh = "signed in";
    screen.end();
    await screen.done;
    expect(await read()).toMatchObject({ state: "ok", account: "octo-owner" });
  });
});
