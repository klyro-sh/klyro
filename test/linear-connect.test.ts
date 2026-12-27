import type * as fsPromises from "node:fs/promises";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { LINEAR_USAGE } from "../src/commands/linear.js";
import { LINEAR_CONNECT_OWNER_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry, tracksFile } from "../src/tracks/registry.js";
import { linearSaveStops } from "../src/web/shared-linear-connect.js";
import { FakeTerminal } from "./fake-terminal.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** Counts the renames onto config.json, and can make them fail. */
const renames: { config: number; fails: boolean } = vi.hoisted(() => ({ config: 0, fails: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const rename: typeof real.rename = async (from, to) => {
    if (basename(String(to)) === "config.json") {
      renames.config += 1;
      if (renames.fails) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    }
    return real.rename(from, to);
  };
  return { ...real, rename };
});
afterEach(() => {
  renames.fails = false;
});

// Its base64 and URL-encoded forms differ from the value itself.
const KEY = "fixture+first/value=1";
const APP = { id: "11111111-1111-4111-8111-111111111111", key: "APP", name: "App team" };
const ENG = { id: "22222222-2222-4222-8222-222222222222", key: "ENG", name: "Engineering" };
const MAPPING = { workspace: "example", prefix: "APP", team: APP.id, repo: "owner/app" };
const CONNECTED = { providers: { tracker: "linear", linear: MAPPING } };
/** A registered track of MAPPING, and one each of another repo, workspace and prefix. */
const OWN = "linear:example:owner/app:APP-1";
const OTHERS = ["linear:example:owner/other:APP-2", "linear:another:owner/app:APP-3", "linear:example:owner/app:ENG-4"];
const ELSEWHERE = "linear:another:owner/app:APP-3";

type Team = typeof APP;
interface Linear {
  readonly workspace?: string;
  readonly pages?: ReadonlyArray<readonly Team[]>;
  /** What the test of the mapping answers, when it differs from the list. */
  readonly tested?: Partial<Team>;
  /** Answers in place of the data, for the operation named or for both. */
  readonly answer?: () => Response;
  readonly only?: "teams" | "test";
}

/** A fake Linear: the list of teams, and the test of one. */
function fakeLinear({ workspace = "example", pages = [[APP, ENG]], tested, answer, only }: Linear) {
  const viewer = { organization: { urlKey: workspace } };
  return vi.fn<typeof fetch>(async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { after?: string | null; id?: string } };
    const operation = query.includes("teams(") ? "teams" : "test";
    if (answer !== undefined && (only === undefined || only === operation)) return answer();
    if (operation === "test") return Response.json({ data: { viewer, team: { ...pages.flat().find((team) => team.id === variables.id), ...tested } } });
    const page = Number(variables.after ?? 0);
    const more = page + 1 < pages.length;
    return Response.json({ data: { viewer, teams: { nodes: pages[page], pageInfo: { hasNextPage: more, endCursor: more ? String(page + 1) : null } } } });
  });
}

interface Input {
  /** What the owner types at the terminal; without it there is none. */
  readonly typed?: string;
  readonly env?: Record<string, string>;
  /** Runs when the command asks for the terminal, so while its question is open. */
  readonly meanwhile?: () => Promise<unknown>;
}

/** The commands as the owner runs them, on a machine of its own. `result` is what bin.ts would print and exit with. */
async function world(options: { config?: unknown; key?: string | null; mode?: number; linear?: Linear; push?: { code?: number; stdout?: string; stderr?: string } | "throws"; tracks?: readonly string[] } = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const config = options.config ?? {};
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  if (options.key !== null) await writeFile(join(paths.configDir, "linear.key"), options.key ?? KEY, { mode: options.mode ?? 0o600 });
  for (const ref of options.tracks ?? []) await new TrackRegistry(tracksFile(paths.configDir)).add(parseTicketRef(ref), new Date(0));
  const { run, calls } = fakeRunner((program) => {
    if (program !== "gh") return undefined;
    if (options.push === "throws") throw new Error("gh broke");
    return options.push ?? { stdout: "true\n" };
  });
  const linearFetch = fakeLinear(options.linear ?? {});
  const all: string[] = [];
  const klyroAny = async (argv: readonly string[], input: Input = {}) => {
    const terminal = input.typed === undefined ? undefined : new FakeTerminal();
    let opened: Promise<unknown> = Promise.resolve();
    const result = { out: "", err: "", code: 0 };
    const terminalInput = vi.fn(() => {
      opened = (async () => {
        await input.meanwhile?.();
        terminal?.write(input.typed);
      })();
      return terminal;
    });
    const deps: ProgramDeps = {
      env: input.env ?? {},
      paths,
      run,
      clock: new FakeClock(),
      out: (text) => void (result.out += text),
      err: (text) => void (result.err += text),
      fail: () => void (result.code = 1),
      interactive: async () => 0,
      stdin: async () => "",
      terminalInput,
      atTerminal: () => true,
      linearFetch,
    };
    // Whatever commander writes by itself counts too.
    const direct = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")].map((spy) => spy.mockImplementation((text) => {
      result.err += String(text);
      return true;
    }));
    try {
      await buildProgram(deps).parseAsync(["node", "klyro", ...argv]);
    } catch (error) {
      result.err += `klyro: ${(error as Error).message}\n`;
      all.push((error as Error).stack ?? "");
      result.code = 1;
    } finally {
      for (const spy of direct) spy.mockRestore();
    }
    await opened;
    all.push(result.out, result.err);
    return { ...result, asked: terminalInput.mock.calls.length > 0 };
  };
  const klyro = (words: string, input?: Input) => klyroAny(["linear", ...words.split(" ")], input);
  const text = (file: string) => readFile(file, "utf8").catch(() => "");
  const log = join(paths.stateDir, "settings.log");
  return {
    paths, klyro, klyroAny, linearFetch, calls, all, log,
    config: async () => JSON.parse(await text(paths.configFile)) as Record<string, unknown>,
    lines: async () => (await text(log)).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { by: string; command: string; change: unknown }),
    bytes: async () => [await text(paths.configFile), await text(log), await text(join(paths.configDir, "linear.key"))],
  };
}

describe("klyro linear teams", () => {
  it("prints every team of two pages, sorted by prefix, with unsafe characters escaped", async () => {
    const w = await world({ linear: { pages: [[ENG], [{ ...APP, name: "two\nlines\u001b[2J" }]] } });
    const listed = await w.klyro("teams");
    expect(listed).toMatchObject({ code: 0, err: "" });
    expect(listed.out).toBe(`Workspace: example\nAPP  two\\u000alines\\u001b[2J  ${APP.id}\nENG  Engineering  ${ENG.id}\n`);
    expect(w.linearFetch).toHaveBeenCalledTimes(2);
  });

  it("lists the teams with a broken config", async () => {
    const w = await world({ config: "{" });
    expect(await w.klyro("teams")).toMatchObject({ code: 0, out: expect.stringContaining("APP  App team") });
  });
});

describe("klyro linear connect", () => {
  it.each([["app"], ["APP"], [APP.id]])("saves the mapping of Linear's answer and the tracker for %s, and leaves the other settings", async (team) => {
    const w = await world({ config: { maxWorkingSessions: 3, providers: { codeHost: "github" } } });
    const before = renames.config;
    const done = await w.klyro(`connect ${team} Owner/App`);
    expect(done).toMatchObject({ code: 0, err: "", asked: false });
    expect(done.out).toContain("The test passed");
    expect(done.out).toContain("`klyro track add` takes a parent issue");
    expect(await w.config()).toEqual({ maxWorkingSessions: 3, providers: { codeHost: "github", tracker: "linear", linear: MAPPING } });
    expect(renames.config - before).toBe(1);
    expect(w.calls.map(({ args }) => args[1])).toEqual(["repos/owner/app"]);
  });

  it("logs each setting that changed, in order, with its command and change", async () => {
    const w = await world();
    await w.klyro("connect app owner/app");
    const mappingLine = (before: unknown, after: typeof MAPPING) => ({ by: "cli", command: `klyro config set providers.linear '${JSON.stringify(after)}'`, change: { setting: "providers.linear", before, after } });
    const first = [mappingLine(null, MAPPING), { by: "cli", command: "klyro config set providers.tracker linear", change: { setting: "providers.tracker", before: "github", after: "linear" } }];
    expect(await w.lines()).toMatchObject(first);
    await w.klyro("connect eng owner/app --yes");
    const second = [...first, mappingLine(MAPPING, { ...MAPPING, prefix: "ENG", team: ENG.id })];
    expect(await w.lines()).toMatchObject(second);
    expect(await w.lines()).toHaveLength(3);
    await w.klyro("connect eng owner/app");
    expect(await w.lines()).toHaveLength(3);
  });

  const failure = (status: number, code?: string) => () => Response.json(code === undefined ? {} : { errors: [{ message: "no code" }, { extensions: { code } }] }, { status });
  type Refused = [name: string, options: Parameters<typeof world>[0], detail: string, more?: { words?: string; gh?: number; asks?: number }];
  const refusals: Refused[] = [
    ["no key file", { key: null }, "No Linear API key is set. Set it with `klyro linear key set`", { asks: 0 }],
    ["a blank key file", { key: " \n" }, "No Linear API key is set. Set it with `klyro linear key set`", { asks: 0 }],
    ["a key file others can read", { mode: 0o644 }, "only you can read. Set the key again", { asks: 0 }],
    ["HTTP 401", { linear: { answer: failure(401) } }, "Linear HTTP 401: check the key's access"],
    ["HTTP 403", { linear: { answer: failure(403) } }, "Linear HTTP 403: check the key's access"],
    ["AUTHENTICATION_ERROR with HTTP 400", { linear: { answer: failure(400, "AUTHENTICATION_ERROR") } }, "Linear HTTP 401: check the key's access"],
    ["AUTHENTICATION_ERROR with HTTP 200", { linear: { answer: failure(200, "AUTHENTICATION_ERROR") } }, "Linear HTTP 401: check the key's access"],
    ["HTTP 429", { linear: { answer: failure(429) } }, "rate limit is used up; try again later"],
    ["RATELIMITED with HTTP 400", { linear: { answer: failure(400, "RATELIMITED") } }, "rate limit is used up; try again later"],
    ["HTTP 500", { linear: { answer: failure(500) } }, "Linear HTTP 500. Try again"],
    ["HTTP 401 at the test only", { linear: { answer: failure(401), only: "test" } }, "Linear HTTP 401: check the key's access"],
    ["HTTP 500 at the test only", { linear: { answer: failure(500), only: "test" } }, "Linear HTTP 500. Try again"],
    ["an answer of another shape", { linear: { answer: () => Response.json({ data: {} }) } }, "partial data"],
    ["no network", { linear: { answer: () => { throw new TypeError(`fetch failed ${KEY}`); } } }, "Could not reach Linear. Try again"],
    ["a team not in the answer", {}, "the prefixes it can read: APP, ENG", { words: "connect nope owner/app" }],
    ["an id not in the answer", {}, "the prefixes it can read: APP, ENG", { words: "connect 33333333-3333-4333-8333-333333333333 owner/app" }],
    ["an answer with no team", { linear: { pages: [[]] } }, "The key can read no team."],
    ["a workspace of digits", { linear: { workspace: "123" } }, "the workspace's URL name"],
    ["a prefix the mapping refuses", { linear: { pages: [[{ ...APP, key: "A_P" }]] } }, "the team's prefix", { words: "connect a_p owner/app" }],
    ["a prefix that differs at the test", { linear: { tested: { key: "NEW" } } }, "The team changed in Linear meanwhile. Run it again"],
    ["a repo without a slash", {}, "The repo must be given as owner/repo", { words: "connect app zz-typed", asks: 0 }],
    ["a repo the sign-in may not push to", { push: { stdout: "false\n" } }, "may not push to owner/app", { gh: 1 }],
    ["a repo that is not found", { push: { code: 1, stderr: "gh: Not Found (HTTP 404)" } }, "no repo owner/app", { gh: 1 }],
    ["a broken config", { config: "{" }, "not valid JSON", { asks: 0 }],
  ];

  it.each<Refused>(refusals)("refuses on %s, says what to do and changes nothing", async (name, options, detail, { words = "connect app owner/app", gh = 0, asks } = {}) => {
    const w = await world(options);
    await mkdir(w.paths.stateDir, { recursive: true });
    await writeFile(w.log, "an old line\n");
    const before = await w.bytes();
    const refused = await w.klyro(words);
    expect(refused).toMatchObject({ code: 1, asked: false, err: expect.stringContaining(detail) });
    expect(refused.err.trim().split("\n")).toHaveLength(1);
    if (name !== "a broken config") expect(refused.err).toContain("Nothing was changed.");
    expect(refused.err).not.toMatch(/providers\.linear|zz-typed|nope/);
    expect(await w.bytes()).toEqual(before);
    expect(w.calls).toHaveLength(gh);
    if (asks !== undefined) expect(w.linearFetch).toHaveBeenCalledTimes(asks);
  });

  it.each([["unknown", { code: 1, stderr: "gh: Bad Gateway (HTTP 502)" }], ["a throw", "throws"]] as const)("saves with a note when the push check gives %s", async (_, push) => {
    const w = await world({ push });
    expect(await w.klyro("connect app owner/app")).toMatchObject({ code: 0, out: expect.stringContaining("Note: Klyro could not check that you may push to owner/app.") });
    expect(await w.config()).toEqual(CONNECTED);
  });

  it("leaves the file and the log as they were when the write fails", async () => {
    const w = await world({ config: { maxWorkingSessions: 3 } });
    const before = await w.bytes();
    renames.fails = true;
    expect(await w.klyro("connect app owner/app")).toMatchObject({ code: 1, err: expect.stringContaining("no space left") });
    expect(await w.bytes()).toEqual(before);
  });

  it("counts, with a warning, when settings.log cannot be written", async () => {
    const w = await world();
    await mkdir(w.log, { recursive: true });
    const warned = expect.stringMatching(/^warning: The change is made, but settings\.log has no line for it: /);
    expect(await w.klyro("connect app owner/app")).toMatchObject({ code: 0, err: warned });
    expect(await w.config()).toEqual(CONNECTED);
    expect(await w.klyro("disconnect")).toMatchObject({ code: 0, err: warned });
  });

  it("asks before it stops a registered track, and names only the tracks that stop", async () => {
    const w = await world({ tracks: [OWN, ...OTHERS, "o/r#1"] });
    const before = await w.bytes();
    for (const [typed, says] of [["n\r", "Nothing was changed."], ["\r", "Nothing was changed."], ["yes please\r", "Nothing was changed."], ["\u0003", "Stopped"]] as const) {
      const asked = await w.klyro("connect app owner/app", { typed });
      expect(asked, typed).toMatchObject({ code: 1, asked: true, out: expect.stringContaining("The test passed"), err: expect.stringContaining(says) });
      for (const track of OTHERS) expect(asked.err).toContain(track);
      expect(asked.err).not.toContain(OWN);
      expect(asked.err).not.toContain("o/r#1");
    }
    expect(await w.klyro("connect app owner/app")).toMatchObject({ code: 1, err: expect.stringContaining("--yes") });
    expect(await w.bytes()).toEqual(before);
    expect(await w.klyro("connect app owner/app", { typed: "y\r" })).toMatchObject({ code: 0 });
    expect(await w.config()).toEqual(CONNECTED);
  });

  it("asks before it replaces another mapping, also with no track, and --yes asks nothing", async () => {
    const w = await world({ config: CONNECTED });
    const asked = await w.klyro("connect eng owner/app", { typed: "n\r" });
    expect(asked).toMatchObject({ code: 1, err: expect.stringContaining(`This replaces the saved mapping: workspace example, team APP (${APP.id}), repo owner/app. No registered track stops.`) });
    expect(await w.config()).toEqual(CONNECTED);
    expect(await w.klyro("connect eng owner/app --yes", { typed: "n\r" })).toMatchObject({ code: 0, asked: false });
    expect(await w.config()).toEqual({ providers: { tracker: "linear", linear: { ...MAPPING, prefix: "ENG", team: ENG.id } } });
  });

  it("names the saved mapping's tracks when the prefix now belongs to another team id", async () => {
    const w = await world({ config: { providers: { tracker: "linear", linear: { ...MAPPING, team: ENG.id } } }, tracks: [OWN] });
    expect(await w.klyro("connect app owner/app", { typed: "n\r" })).toMatchObject({ code: 1, err: expect.stringContaining(OWN) });
  });

  it("asks when the tracks cannot be read, and says so", async () => {
    const w = await world();
    await writeFile(tracksFile(w.paths.configDir), "{");
    expect(await w.klyro("connect app owner/app", { typed: "n\r" })).toMatchObject({ code: 1, asked: true, err: expect.stringContaining("The registered tracks cannot be read") });
    expect(await w.config()).toEqual({});
  });
});

describe("klyro linear disconnect", () => {
  it("sets the tracker to github, keeps the mapping and the key, and asks Linear nothing", async () => {
    const w = await world({ config: CONNECTED });
    const [, , key] = await w.bytes();
    expect(await w.klyro("disconnect")).toMatchObject({ code: 0, asked: false, err: "", out: expect.stringContaining("The team mapping and the key stay.") });
    expect(await w.config()).toEqual({ providers: { tracker: "github", linear: MAPPING } });
    expect((await w.bytes())[2]).toBe(key);
    expect(await w.lines()).toMatchObject([{ command: "klyro config set providers.tracker github", change: { setting: "providers.tracker", before: "linear", after: "github" } }]);
    expect(w.linearFetch).not.toHaveBeenCalled();
  });

  it("asks while a Linear track is registered or the tracks cannot be read", async () => {
    const w = await world({ config: CONNECTED, tracks: [OWN, ELSEWHERE, "o/r#1"] });
    const before = await w.bytes();
    for (const typed of ["n\r", "\u0003"]) {
      const asked = await w.klyro("disconnect", { typed });
      expect(asked).toMatchObject({ code: 1, asked: true, err: expect.stringContaining(`${OWN}, ${ELSEWHERE}.`) });
    }
    expect(await w.klyro("disconnect")).toMatchObject({ code: 1, err: expect.stringContaining("--yes") });
    await writeFile(tracksFile(w.paths.configDir), "{");
    expect(await w.klyro("disconnect", { typed: "\r" })).toMatchObject({ code: 1, err: expect.stringContaining("The registered tracks cannot be read") });
    expect(await w.bytes()).toEqual(before);
    expect(await w.klyro("disconnect --yes")).toMatchObject({ code: 0, asked: false });
    expect(await w.config()).toMatchObject({ providers: { tracker: "github" } });
  });
});

it("asks nothing and writes nothing when nothing would change, whatever tracks are registered", async () => {
  const connected = await world({ tracks: [ELSEWHERE] });
  await connected.klyro("connect app owner/app --yes");
  const github = await world({ config: { providers: { linear: MAPPING } }, tracks: [ELSEWHERE] });
  for (const [w, words] of [[connected, "connect app owner/app"], [github, "disconnect"]] as const) {
    const before = await w.bytes();
    const writes = renames.config;
    expect(await w.klyro(words), words).toMatchObject({ code: 0, asked: false, err: "", out: expect.stringContaining("nothing was changed") });
    expect(await w.bytes()).toEqual(before);
    expect(renames.config).toBe(writes);
  }
});

it("refuses a save when the settings changed while the question was open, and keeps that change alone", async () => {
  const other = { ...MAPPING, repo: "owner/new" };
  const w = await world({ config: CONNECTED, tracks: [OWN] });
  const refused = { code: 1, asked: true, err: expect.stringContaining("The settings changed meanwhile; run it again.") };
  const connect = await w.klyro("connect eng owner/app", { typed: "y\r", meanwhile: () => w.klyroAny(["config", "set", "providers.linear", JSON.stringify(other)]) });
  expect(connect).toMatchObject(refused);
  expect(await w.config()).toEqual({ providers: { tracker: "linear", linear: other } });
  const disconnect = await w.klyro("disconnect", { typed: "y\r", meanwhile: () => w.klyroAny(["config", "set", "providers.tracker", "github"]) });
  expect(disconnect).toMatchObject(refused);
  expect(await w.config()).toEqual({ providers: { tracker: "github", linear: other } });
  expect(await w.lines()).toHaveLength(2);
});

describe("the usage errors", () => {
  it.each([["connect"], ["connect app"], ["connect app owner/app zz-extra"], ["connect --zz app owner/app"], ["teams zz-extra"], ["disconnect zz-extra"]])("klyro linear %s repeats nothing typed", async (words) => {
    const w = await world();
    const refused = await w.klyro(words);
    expect(refused).toMatchObject({ code: 1, out: "", err: expect.stringContaining(LINEAR_USAGE) });
    expect(refused.err).not.toContain("zz");
  });
});

describe("a Klyro session", () => {
  const COMMANDS = ["teams", "connect app owner/app --yes", "disconnect --yes"];

  it.each([[{ KLYRO_ROLE: "manager" }], [{ KLYRO_SESSION: "klyro-worker-x" }], [{ KLYRO_ROLE: "" }]] as Array<[Record<string, string>]>)("is refused each command with %o, before a file is read or Linear is asked", async (env) => {
    // Any file read first would fail with another error.
    const w = await world({ config: "{", key: "two\nlines" });
    for (const words of COMMANDS) expect(await w.klyro(words, { env }), words).toMatchObject({ code: 1, out: "", err: `klyro: ${LINEAR_CONNECT_OWNER_ONLY}\n` });
    expect(w.linearFetch).not.toHaveBeenCalled();
  });

  it("is refused by the guard in every role, behind any wrapper", () => {
    for (const words of COMMANDS) {
      const forms = [`klyro linear ${words}`, `timeout 5 klyro linear ${words}`, `klyro linear --x ${words}`, `klyro --x linear ${words}`, `sh -c 'klyro linear ${words}'`, `env -u KLYRO_ROLE klyro linear ${words}`];
      for (const form of forms) {
        for (const role of ["worker", "manager", "triage"] as const) expect(guardBash(form, role), `${role} ${form}`).toBeDefined();
        for (const role of ["manager", "triage"] as const) expect(guardBash(form, role), form).toBe(LINEAR_CONNECT_OWNER_ONLY);
      }
    }
  });

  it("may still write that Klyro Linear connects a team in a commit message", () => {
    for (const role of ["worker", "manager", "triage"] as const) expect(guardBash('git commit -m "feat: Klyro Linear connects a team"', role), role).toBeUndefined();
  });
});

it("leaves the key in linear.key alone, whatever fails and wherever it is typed", async () => {
  const code = (status: number, name: string) => () => Response.json({ errors: [{ message: KEY, extensions: { code: name } }] }, { status });
  const worlds = await Promise.all([
    world(),
    world({ config: "{" }),
    world({ mode: 0o644 }),
    world({ key: `${KEY}\n${KEY}` }),
    ...[401, 403, 429, 500].map((status) => world({ linear: { answer: () => new Response(KEY, { status }) } })),
    world({ linear: { answer: code(400, "AUTHENTICATION_ERROR") } }),
    world({ linear: { answer: code(400, "RATELIMITED") } }),
    world({ linear: { answer: () => { throw new TypeError(`fetch failed ${KEY}`); } } }),
    world({ linear: { answer: () => Response.json({ data: { [KEY]: KEY } }) } }),
    world({ linear: { pages: [[]] } }),
    world({ linear: { workspace: "123" } }),
    world({ linear: { pages: [[{ ...APP, key: "a_p" }]] } }),
    world({ linear: { tested: { key: "NEW" } } }),
    world({ push: { stdout: "false\n" } }),
    world({ push: { code: 1, stderr: "HTTP 404" } }),
    world({ push: "throws", tracks: [ELSEWHERE] }),
  ]);
  const encoded = [KEY, Buffer.from(KEY).toString("base64").slice(0, 16), encodeURIComponent(KEY)];
  for (const w of worlds) {
    for (const words of [["teams"], ["connect", "app", "owner/app"], ["connect", KEY, "owner/app"], ["connect", "app", KEY], ["connect", KEY, "bad"], ["connect", "nope", KEY], ["connect", KEY, KEY], ["connect", "app", "owner/app", KEY], ["teams", KEY], ["disconnect", KEY], ["disconnect"]]) {
      await w.klyroAny(["linear", ...words], { typed: "y\r" });
    }
    const texts = [...w.all];
    for (const dir of [w.paths.configDir, w.paths.stateDir, w.paths.cacheDir]) {
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
        texts.push(entry.name);
        if (entry.isFile() && entry.name !== "linear.key") texts.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
      }
    }
    const text = texts.join("\n");
    for (const form of encoded) expect(text.includes(form), form).toBe(false);
  }
  expect(await worlds[0]?.lines()).toHaveLength(3);
});

it("gives the tracks a save stops: null when they cannot be read, every Linear one for a disconnect", () => {
  const tracks = [OWN, ...OTHERS, "o/r#1"];
  expect(linearSaveStops(null, null, MAPPING)).toBeNull();
  expect(linearSaveStops(tracks, MAPPING, null)).toEqual([OWN, ...OTHERS]);
  expect(linearSaveStops(tracks, null, MAPPING)).toEqual(OTHERS);
  expect(linearSaveStops(tracks, { ...MAPPING, team: ENG.id }, MAPPING)).toEqual([OWN, ...OTHERS]);
});
