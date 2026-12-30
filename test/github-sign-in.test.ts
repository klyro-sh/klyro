import { readdir } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeHostSignIn } from "../src/codehost/sign-in-row.js";
import { createAdminService } from "../src/commands/admin.js";
import { loadConfig } from "../src/config.js";
import { activityLog, type ContextDeps, createInbox, eventBus, identityCodes, identityStore, openSessions, settingsService, signInConfig, trackRegistry } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { runDoctor } from "../src/doctor.js";
import type { RunOptions, RunResult } from "../src/exec.js";
import { obtainCredentials } from "../src/github/codehost.js";
import { githubSignIn, githubSignInPlan } from "../src/github/sign-in.js";
import type { Env } from "../src/paths.js";
import { Refusal } from "../src/refusal.js";
import { API_PREFIX } from "../src/web/api.js";
import { codeHostViewSchema, healthSchema } from "../src/web/schemas-admin.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import { WebViews } from "../src/web/views.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** The judge of the sign-in to GitHub, for each row of the table in SPEC.md's `GET /admin/code-host`. */

const IN_VARIABLE = "fixture-in-variable";
const IN_STDOUT = "fixture-in-stdout";
const IN_STDERR = "fixture-in-stderr";
const IN_GITHUB = "fixture-in-github";
const MARKERS = [IN_VARIABLE, IN_STDOUT, IN_STDERR, IN_GITHUB];
const HINT = "install the GitHub CLI: https://cli.github.com";
const LOGIN = "gh auth login";
const LOGIN_NO_VARIABLES = "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login";

type Gh = "signed in" | "signed out" | "not installed" | "no answer" | "throws";
const GH: Readonly<Record<Exclude<Gh, "throws">, RunResult>> = {
  "signed in": { code: 0, stdout: `${IN_STDOUT}\n`, stderr: IN_STDERR },
  "signed out": { code: 1, stdout: IN_STDOUT, stderr: IN_STDERR },
  "not installed": { code: 127, stdout: "", stderr: IN_STDERR },
  "no answer": { code: 124, stdout: IN_STDOUT, stderr: IN_STDERR },
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const failed = (status: number, headers?: Record<string, string>) => () => json(status, { message: IN_GITHUB }, headers);
type GitHub = (signal: AbortSignal | undefined) => Response | Promise<Response>;
const takes: GitHub = () => json(200, { data: { viewer: { login: "octo-owner" }, rateLimit: { remaining: 1, limit: 1, resetAt: "" } } });
/** Each answer that says nothing about the sign-in. */
const UNCLEAR: ReadonlyArray<readonly [string, GitHub]> = [
  ["403", failed(403)],
  ["429", failed(429)],
  ["500", failed(500)],
  ["200 with a limit error", () => json(200, { errors: [{ type: "RATE_LIMITED", message: IN_GITHUB }] })],
  ["200 with an error GitHub asks to repeat", () => json(200, { errors: [{ message: `Something went wrong while executing your query ${IN_GITHUB}` }] })],
  ["200 without a login", () => json(200, { data: { viewer: { login: null }, rateLimit: null } })],
  ["a network error", () => Promise.reject(new TypeError(IN_GITHUB))],
];

const printed: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  printed.length = 0;
});

/** Judges with `gh` answering `answers` in turn, the last one again after that. */
async function judge(env: Env, answers: readonly Gh[], github: GitHub = takes, throttle = false) {
  for (const stream of [process.stderr, process.stdout]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
      printed.push(String(chunk));
      return true;
    });
  }
  const starts: Array<{ line: string; env: RunOptions["env"] }> = [];
  const run = async (program: string, args: readonly string[], options?: RunOptions): Promise<RunResult> => {
    const answer = answers[Math.min(starts.length, answers.length - 1)] ?? "throws";
    starts.push({ line: [program, ...args].join(" "), env: options?.env });
    if (answer === "throws") throw new Error(IN_STDERR);
    return GH[answer];
  };
  const requests: Array<{ authorization: string | null; signal: AbortSignal | undefined }> = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    requests.push({ authorization: new Headers(init?.headers).get("authorization"), signal });
    return github(signal);
  }) as typeof fetch;
  const timers: Array<{ ms: number; fire: () => void; cancelled: boolean }> = [];
  const answer = githubSignIn({
    env,
    run,
    credentials: () => obtainCredentials(env, run, { fetch: fetchImpl, throttle, maxRetryAfterSeconds: 0, onWarn: (line) => void printed.push(line), outgoing: undefined }),
    after: (ms, fire) => {
      const timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  return { answer, starts, requests, timers };
}

function expectNoMarker(value: unknown): void {
  const text = `${JSON.stringify(value)}\n${printed.join("\n")}`;
  for (const marker of MARKERS) expect(text).not.toContain(marker);
}

/** An answer with every field, so a missing or an extra one fails. */
const row = (over: Partial<CodeHostSignIn> & Pick<CodeHostSignIn, "state" | "sessions" | "sentence">): CodeHostSignIn => ({ provider: "github", uses: null, account: null, command: null, installHint: null, ...over });
const GH_UNCLEAR = row({ uses: "gh-cli", state: "cannot-say", sessions: "yes", sentence: "gh is signed in, but GitHub gave no clear answer. Check again." });
const SIGNED_OUT = row({ state: "signed-out", sessions: "no", command: LOGIN, sentence: "gh is signed out, so neither Klyro nor its sessions can use GitHub." });
const NO_ANSWER = row({ state: "cannot-say", sessions: "unknown", sentence: "gh did not answer in time. Check again." });

/** What the page may start for an answer: the whole plan with its command, or the text of the refusal. */
function planOf(answer: CodeHostSignIn): unknown {
  try {
    return githubSignInPlan(answer);
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal);
    return (error as Error).message;
  }
}
const signsIn = (command: string, sentence: string) => ({ plan: { program: "gh", args: ["auth", "login"], env: {}, folder: null, sentence }, command });
const FOR_BOTH = signsIn(LOGIN, "This signs gh in to GitHub, for Klyro's sessions and for Klyro itself.");
const refusal = (sentence: string, hint = "") => `there is no sign-in to run: ${sentence}${hint}`;

describe("without a token variable", () => {
  const ROWS: ReadonlyArray<readonly [string, Gh, GitHub, CodeHostSignIn, number, unknown]> = [
    ["gh signed in, GitHub takes it", "signed in", takes, row({ uses: "gh-cli", state: "ok", account: "octo-owner", sessions: "yes", sentence: "Klyro and its sessions use the sign-in of gh." }), 1, refusal("Klyro and its sessions use the sign-in of gh.")],
    ["gh signed in, 401", "signed in", failed(401), row({ uses: "gh-cli", state: "refused", sessions: "no", command: LOGIN, sentence: "GitHub refuses the sign-in of gh. Sign in again." }), 1, FOR_BOTH],
    ...UNCLEAR.map(([name, github]) => [`gh signed in, ${name}`, "signed in", github, GH_UNCLEAR, 1, refusal("gh is signed in, but GitHub gave no clear answer. Check again.")] as const),
    ["gh signed out", "signed out", takes, SIGNED_OUT, 0, FOR_BOTH],
    ["gh not installed", "not installed", takes, row({ state: "missing", sessions: "no", installHint: HINT, sentence: "gh is not installed, so neither Klyro nor its sessions can use GitHub." }), 0, refusal("gh is not installed, so neither Klyro nor its sessions can use GitHub.", ` To get it: ${HINT}`)],
    ["no answer of gh in time", "no answer", takes, NO_ANSWER, 0, refusal("gh did not answer in time. Check again.")],
    ["a run that throws", "throws", takes, NO_ANSWER, 0, refusal("gh did not answer in time. Check again.")],
  ];

  it.each(ROWS)("%s", async (_name, gh, github, expected, asked, plan) => {
    const { answer, requests, timers } = await judge({ PATH: "/bin" }, [gh], github);
    expect(await answer).toEqual(expected);
    expect(planOf(await answer)).toEqual(plan);
    expect(requests).toHaveLength(asked);
    expect(timers.map((t) => [t.ms, t.cancelled])).toEqual(asked === 0 ? [] : [[10_000, true]]);
    for (const { authorization } of requests) expect(authorization).toContain(IN_STDOUT);
    expectNoMarker(await answer);
  });

  it.each([
    ["times out", "no answer", GH_UNCLEAR],
    ["throws", "throws", GH_UNCLEAR],
    ["finds no sign-in", "signed out", SIGNED_OUT],
  ] as const)("answers for a second start of gh that %s, without asking GitHub", async (_name, second, expected) => {
    const { answer, starts, requests } = await judge({}, ["signed in", second]);
    expect(await answer).toEqual(expected);
    expect(starts.map((s) => s.line)).toEqual(["gh auth token", "gh auth token"]);
    expect(requests).toEqual([]);
    expectNoMarker(await answer);
  });

  it("counts a variable of spaces alone as none", async () => {
    const { answer } = await judge({ GITHUB_TOKEN: "  ", GH_TOKEN: " " }, ["signed in"]);
    expect(await answer).toMatchObject({ uses: "gh-cli", state: "ok" });
  });
});

describe("with a token variable", () => {
  const VARIABLES: ReadonlyArray<readonly [string, Env, "GITHUB_TOKEN" | "GH_TOKEN"]> = [
    ["GITHUB_TOKEN", { GITHUB_TOKEN: IN_VARIABLE }, "GITHUB_TOKEN"],
    ["GH_TOKEN", { GH_TOKEN: IN_VARIABLE }, "GH_TOKEN"],
    ["both", { GITHUB_TOKEN: IN_VARIABLE, GH_TOKEN: "fixture-not-used" }, "GITHUB_TOKEN"],
  ];
  const SESSIONS: ReadonlyArray<readonly [Gh, Pick<CodeHostSignIn, "sessions" | "command" | "installHint">, (name: string) => string]> = [
    ["signed in", { sessions: "yes", command: null, installHint: null }, () => "Sessions use the sign-in of gh."],
    ["signed out", { sessions: "no", command: LOGIN_NO_VARIABLES, installHint: null }, (name) => `Sessions do not get ${name}, and gh has no sign-in of its own.`],
    ["not installed", { sessions: "no", command: null, installHint: HINT }, (name) => `Sessions do not get ${name}, and gh is not installed.`],
    ["no answer", { sessions: "unknown", command: null, installHint: null }, () => "Whether sessions have a sign-in is not known: gh did not answer in time."],
    ["throws", { sessions: "unknown", command: null, installHint: null }, () => "Whether sessions have a sign-in is not known: gh did not answer in time."],
  ];
  const ANSWERS: ReadonlyArray<readonly [string, GitHub, Pick<CodeHostSignIn, "state" | "account">, (name: string) => string]> = [
    ["takes it", takes, { state: "ok", account: "octo-owner" }, (name) => `Klyro uses ${name}.`],
    ["401", failed(401), { state: "refused", account: null }, (name) => `GitHub refuses ${name}. Replace it, or take it away, where Klyro is started.`],
    ...UNCLEAR.map(([name, github]) => [name, github, { state: "cannot-say", account: null }, (variable: string) => `Klyro uses ${variable}, but GitHub gave no clear answer. Check again.`] as const),
  ];
  const cases = VARIABLES.flatMap(([set, env, name]) => SESSIONS.flatMap(([gh, sessions, second]) => ANSWERS.map(([said, github, taken, first]) => ({ set, env, name, gh, sessions, second, said, github, taken, first }))));

  it.each(cases)("$set set, gh $gh, GitHub: $said", async ({ env, name, gh, sessions, second, github, taken, first }) => {
    const { answer, starts, requests } = await judge({ PATH: "/bin", GITHUB_ENTERPRISE_TOKEN: IN_VARIABLE, GH_ENTERPRISE_TOKEN: IN_VARIABLE, ...env }, [gh], github);
    expect(await answer).toEqual({ provider: "github", uses: name, ...taken, ...sessions, sentence: `${first(name)} ${second(name)}` });
    const refused = refusal(`${first(name)} ${second(name)}`, gh === "not installed" ? ` To get it: ${HINT}` : "");
    expect(planOf(await answer)).toEqual(gh === "signed out" ? signsIn(LOGIN_NO_VARIABLES, `This signs gh in to GitHub for Klyro's sessions. Klyro itself keeps using ${name}.`) : refused);
    // gh sees none of the four variables, and GitHub gets the variable's token, once.
    expect(starts).toEqual([{ line: "gh auth token", env: { PATH: "/bin" } }]);
    expect(requests.map((r) => r.authorization)).toEqual([expect.stringContaining(IN_VARIABLE)]);
    expectNoMarker(await answer);
  });
});

describe("an answer of GitHub that never comes", () => {
  /** The first ends when its signal does, as a real fetch; the second ignores it. */
  const NEVER: ReadonlyArray<readonly [string, GitHub]> = [
    ["ends with its signal", (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException(IN_GITHUB, "AbortError"))))],
    ["ignores its signal", () => new Promise(() => {})],
  ];

  it.each(NEVER)("is cannot-say after 10 seconds, with the request aborted and not sent again: a fetch that %s", async (_name, github) => {
    for (const env of [{}, { GH_TOKEN: IN_VARIABLE }]) {
      const { answer, requests, timers } = await judge(env, ["signed in"], github);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]?.signal?.aborted).toBe(false);
      expect(timers.map((t) => t.ms)).toEqual([10_000]);
      timers[0]?.fire();
      expect(await answer).toMatchObject({ state: "cannot-say", account: null, sessions: "yes" });
      expect(requests[0]?.signal?.aborted).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(requests).toHaveLength(1);
      expectNoMarker(await answer);
    }
  });
});

describe("a rate limit that is already over", () => {
  /** GitHub names a reset in the past, so the limiter of the client asks for a wait of 0 seconds and would send again. */
  const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" };

  it.each([
    ["403", failed(403, spent)],
    ["429", failed(429, spent)],
    ["200 with a limit error", () => json(200, { errors: [{ type: "RATE_LIMITED", message: IN_GITHUB }] }, spent)],
  ])("is not asked a second time, with the throttling the server has on: %s", async (_name, github) => {
    vi.useFakeTimers();
    const { answer, requests } = await judge({}, ["signed in"], github, true);
    // The limiter also spaces requests a second apart.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await answer).toEqual(GH_UNCLEAR);
    expect(requests).toHaveLength(1);
    expectNoMarker(await answer);
  });
});

/** What `GET /admin/code-host` answers, without a port; the route itself is in admin.test.ts and remote-full.test.ts. */
describe("the page's read of the sign-in", () => {
  it("shares a check that runs, keeps nothing after it, and writes only the GitHub budget record", async () => {
    const paths = await tempPaths();
    let gh = GH["signed out"];
    let release = () => {};
    let gate: Promise<void> | undefined = new Promise((resolve) => {
      release = resolve;
    });
    let starts = 0;
    let requests = 0;
    const run = async (): Promise<RunResult> => {
      starts += 1;
      await gate;
      return gh;
    };
    const fetchImpl = (async () => {
      requests += 1;
      return json(200, { data: { viewer: { login: "octo-owner" }, rateLimit: null } }, { "x-ratelimit-remaining": "9", "x-ratelimit-used": "1", "x-ratelimit-limit": "10", "x-ratelimit-reset": "2000000000", "x-ratelimit-resource": "graphql" });
    }) as typeof fetch;
    const deps = { env: {}, paths, clock: new FakeClock(), run, github: { fetch: fetchImpl, throttle: false } };
    const admin = createAdminService(deps, { checks: async () => [] }, new PasskeyStore(join(paths.stateDir, "passkey.json")));

    const both = Promise.all([admin.codeHost(), admin.codeHost()]);
    release();
    expect(await both).toEqual([{ signIn: SIGNED_OUT }, { signIn: SIGNED_OUT }]);
    expect([starts, requests]).toEqual([1, 0]);

    gate = undefined;
    gh = GH["signed in"];
    const { signIn } = codeHostViewSchema.parse(await admin.codeHost());
    expect(signIn).toMatchObject({ uses: "gh-cli", state: "ok", account: "octo-owner" });
    expect([starts, requests]).toEqual([3, 1]);
    expect(await readdir(paths.stateDir)).toEqual(["github-budget"]);
  });
});

describe("Health after a sign-in", () => {
  it("turns the github check from fail to ok on Check again, in the same server", async () => {
    const paths = await tempPaths();
    const clock = new FakeClock();
    let gh = GH["signed out"];
    const run = fakeRunner((program) => (program === "gh" ? gh : { code: 127 })).run;
    const github = { fetch: (async () => takes(undefined)) as typeof fetch, throttle: false };
    const deps: ContextDeps = { env: {}, paths, clock, run, github };
    const { inbox, passkeys } = await createInbox(deps);
    const settings = settingsService(deps);
    const views = new WebViews({
      registry: trackRegistry(paths),
      tracks: async () => Promise.reject(new Error("no track is read here")),
      sessions: async () => ({ list: async () => [] }),
      store: inbox.store,
      settled: async () => false,
      events: eventBus(deps),
      doctor: () => runDoctor({ env: deps.env, paths, clock, run, github, platform: "darwin", nodeVersion: "v26.13.1", keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }) }),
      config: async () => (await loadConfig(paths.configFile)).config,
      settings,
      clock,
    });
    const origin = "http://localhost:6767";
    const signIn = signInConfig(deps);
    const handling: Handling = {
      inbox, passkeys, clock, views, settings, port: 6767,
      admin: createAdminService(deps, views, passkeys),
      activity: activityLog(deps),
      identity: identityStore(deps),
      identityCodes: identityCodes(deps),
      signInConfig: signIn,
      openSessions: openSessions(deps, { signInConfig: signIn }),
      signer: new Signer({ passkeys, clock, origin }),
      page: { origin, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" },
    };
    const check = async (query = "") => {
      const url = `${API_PREFIX}/health${query}`;
      // Node's own request and answer, on a socket that is never connected.
      const req = Object.assign(new IncomingMessage(new Socket()), { method: "GET", url, headers: { "x-klyro": "1" } });
      const res = new ServerResponse(req);
      const end = vi.spyOn(res, "end").mockReturnValue(res);
      await dispatch(req, res, new URL(url, origin), localhostHandlers(handling), "local", recordingOf(handling, handling.page));
      return healthSchema.parse(JSON.parse(String(end.mock.calls[0]?.[0]))).checks.find((c) => c.name === "github");
    };

    expect(await check()).toMatchObject({ status: "fail", fixes: [{ kind: "page", setting: "providers.codeHost", command: LOGIN }] });
    gh = GH["signed in"];
    // The kept checks still say what they found before the sign-in.
    expect(await check()).toMatchObject({ status: "fail" });
    expect(await check("?refresh=1")).toMatchObject({ status: "ok", detail: expect.stringContaining("signed in as octo-owner") });
  });
});
