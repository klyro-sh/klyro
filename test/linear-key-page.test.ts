import type * as fsPromises from "node:fs/promises";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import { activityLog, type ContextDeps, identityStore, mcpServices } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { LinearAttachments } from "../src/linear/attachments.js";
import { LinearHttpError } from "../src/linear/client.js";
import { linearKey, linearSetup } from "../src/linear/config.js";
import { linearKeyDigest } from "../src/linear/key.js";
import { linearRef } from "../src/linear/refs.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry, tracksFile } from "../src/tracks/registry.js";
import { API_PREFIX, type ServerSide } from "../src/web/api.js";
import { linearKeyResultSchema, linearKeySchema } from "../src/web/schemas-admin.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import { LINEAR_KEY_RULE, readLinearKey } from "../src/web/shared-linear-key.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import type { SignInPage } from "../src/web/signin.js";
import type { WebViews } from "../src/web/views.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** What happens to the next rename onto linear.key: it fails, or the file holds something else after it. */
const fault: { rename?: "fails" | "differs" } = vi.hoisted(() => ({}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const rename: typeof real.rename = async (from, to) => {
    if (fault.rename === undefined || !String(to).endsWith("linear.key")) return real.rename(from, to);
    if (fault.rename === "fails") throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    await real.rename(from, to);
    await real.writeFile(to, "another");
  };
  return { ...real, rename };
});
afterEach(() => {
  delete fault.rename;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Their base64 and URL-encoded forms differ from the values themselves.
const FIRST = "fixture+first/value=1";
const SECOND = "fixture+second/value=2";
const ORIGIN = "http://localhost:6767";
const mapping = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" };
const LINEAR = { providers: { tracker: "linear", linear: mapping } };
const REMOVE = { id: "linear-key-remove" };
const setting = (value: string) => ({ id: "linear-key-set", digest: linearKeyDigest(value) });

interface Answer {
  readonly status: number;
  readonly body: Record<string, any>;
}

/**
 * The localhost page's handlers over a state of its own, with the services
 * `klyro inbox serve` builds. Requests go through `dispatch` with no port, so
 * the suite runs in a worker's sandbox and in `klyro prove`.
 */
async function world(options: { config?: unknown; passkey?: boolean } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const config = options.config ?? {};
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  const clock = new FakeClock();
  const deps: ContextDeps = { env: { GH_TOKEN: "fixture" }, paths, run: fakeRunner(() => undefined).run, clock };
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const handling = {
    signer, passkeys, clock, page, port: 6767, admin: createAdminService(deps, {} as WebViews, passkeys), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log: (line: string) => void logged.push(line),
  } as unknown as Handling;
  /** Every request body and answer, as text. */
  const said: string[] = [];
  const raw = async (method: "GET" | "POST", path: string, text?: string, side: ServerSide = "local"): Promise<Answer> => {
    const req = Object.assign(Readable.from(text === undefined ? [] : [Buffer.from(text)]), { method, url: path, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    let status = 0;
    let body = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: unknown) => void (body += String(chunk ?? "")),
    };
    try {
      await dispatch(req, res as unknown as ServerResponse, new URL(path, ORIGIN), localhostHandlers(handling), side, recordingOf(handling, page));
    } catch (error) {
      // As startInboxServer answers an error dispatch does not know.
      status = 500;
      body = JSON.stringify({ error: (error as Error).message });
    }
    said.push(body);
    return { status, body: JSON.parse(body) as Record<string, any> };
  };
  const post = (path: string, body: unknown, side?: ServerSide) => raw("POST", `${API_PREFIX}${path}`, JSON.stringify(body), side);
  const get = (side?: ServerSide) => raw("GET", `${API_PREFIX}/admin/linear-key`, undefined, side);
  const key = new SoftAuthenticator(ORIGIN);
  if (options.passkey !== false) await signer.register(key.register(await signer.registrationOptions()) as never);
  const sign = async (action: unknown) => {
    const challenge = await post("/admin/sign", { action: { kind: "admin", action } });
    expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
    return key.sign(challenge.body as { challenge: string });
  };
  const change = (body: Record<string, unknown>) => post("/admin/linear-key", body);
  const set = async (value: string) => change({ action: "linear-key-set", value, assertion: await sign(setting(value)) });
  const remove = async () => change({ action: "linear-key-remove", assertion: await sign(REMOVE) });
  const file = join(paths.configDir, "linear.key");
  const lines = async () => (await readFile(join(paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { deps, paths, clock, passkeys, signer, key, file, get, post, raw, sign, change, set, remove, lines, logged, said, settingsLog: join(paths.stateDir, "settings.log") };
}

describe("setting and removing the key on the page", () => {
  it("stores a key signed with the passkey, once, and removes it with a signature of its own", async () => {
    const w = await world();
    const assertion = await w.sign(setting(FIRST));
    // The blanks and the line end around the value are no part of the key, nor of what is signed.
    const answer = await w.change({ action: "linear-key-set", value: ` ${FIRST}\t\n`, assertion });
    expect([answer.status, linearKeyResultSchema.parse(answer.body)]).toEqual([200, { command: "klyro linear key set", status: { state: "set" } }]);
    expect(await readFile(w.file, "utf8")).toBe(`${FIRST}\n`);
    expect((await lstat(w.file)).mode & 0o777).toBe(0o600);
    expect((await w.change({ action: "linear-key-set", value: FIRST, assertion })).status).toBe(403);
    expect(await w.set(SECOND)).toMatchObject({ status: 200 });
    expect(linearKey(w.paths.configDir)).toBe(SECOND);
    expect(await w.remove()).toEqual({ status: 200, body: { command: "klyro linear key remove", status: { state: "none" } } });
    await expect(lstat(w.file)).rejects.toThrow("ENOENT");
    const log = (await readFile(w.settingsLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(log.map(({ by, command }) => [by, command])).toEqual([["page", "klyro linear key set"], ["page", "klyro linear key set"], ["page", "klyro linear key remove"]]);
    expect((await w.lines()).map(({ action, subject, signed, ok }) => [action, subject, signed, ok])).toEqual([
      ["postLinearKey", "linear-key-set", true, true],
      ["postLinearKey", "linear-key-set", true, true],
      ["postLinearKey", "linear-key-remove", true, true],
    ]);
  });

  it("refuses a change with no passkey registered, and leaves the file", async () => {
    const w = await world({ passkey: false });
    await writeFile(w.file, `${FIRST}\n`, { mode: 0o600 });
    for (const body of [{ action: "linear-key-set", value: SECOND }, { action: "linear-key-remove" }]) {
      const refused = await w.change(body);
      expect([refused.status, refused.body.error], body.action).toEqual([409, expect.stringContaining("needs your passkey")]);
    }
    expect(await readFile(w.file, "utf8")).toBe(`${FIRST}\n`);
    expect(await w.lines()).toEqual([]);
  });

  it("refuses no assertion, and one for the other action or another value", async () => {
    const w = await world();
    await w.set(FIRST);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["none to set", { action: "linear-key-set", value: SECOND }],
      ["none to remove", { action: "linear-key-remove" }],
      ["remove's to set", { action: "linear-key-set", value: SECOND, assertion: await w.sign(REMOVE) }],
      ["set's to remove", { action: "linear-key-remove", assertion: await w.sign(setting(SECOND)) }],
      ["another value's", { action: "linear-key-set", value: SECOND, assertion: await w.sign(setting(`${SECOND}x`)) }],
      ["another action's", { action: "linear-key-remove", assertion: await w.sign({ id: "remote-off" }) }],
    ];
    for (const [name, body] of cases) expect((await w.change(body)).status, name).toBe(403);
    expect(await readFile(w.file, "utf8")).toBe(`${FIRST}\n`);
    expect(await w.lines()).toHaveLength(1);
  });

  it("refuses both changes when the passkey goes between the two looks", async () => {
    const w = await world();
    await w.set(FIRST);
    for (const [action, value] of [[setting(SECOND), { value: SECOND }], [REMOVE, {}]] as const) {
      const assertion = await w.sign(action);
      const looks = vi.spyOn(w.signer, "registered").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const refused = await w.change({ action: action.id, ...value, assertion });
      expect([refused.status, refused.body.error], action.id).toEqual([409, expect.stringContaining("it is gone")]);
      expect(looks).toHaveBeenCalledTimes(2);
      looks.mockRestore();
    }
    expect(await readFile(w.file, "utf8")).toBe(`${FIRST}\n`);
  });

  it.each([
    ["empty", ""],
    ["blank", " \t"],
    ["513 characters", "a".repeat(513)],
    ["a space inside", "fixture inside"],
    ["a line break inside", "fixture\ninside"],
    ["a character outside the range", "fixtureé"],
  ])("refuses a value that is no key (%s) with 400, and the challenge still signs a right one", async (_, value) => {
    const w = await world();
    const assertion = await w.sign(setting(FIRST));
    expect(await w.change({ action: "linear-key-set", value, assertion })).toEqual({ status: 400, body: { error: LINEAR_KEY_RULE } });
    await expect(lstat(w.file)).rejects.toThrow("ENOENT");
    expect((await w.change({ action: "linear-key-set", value: FIRST, assertion })).status).toBe(200);
    expect(await w.lines()).toHaveLength(1);
  });

  it("repeats nothing of a body that does not fit", async () => {
    const w = await world();
    const bodies = [
      { action: "linear-key-set", value: FIRST, [FIRST]: 1 },
      { action: "linear-key-remove", value: FIRST },
      { action: "linear-key-set", value: [FIRST] },
      { action: "linear-key-set", value: { [FIRST]: FIRST } },
      { action: FIRST },
      { action: "linear-key-set", value: FIRST, assertion: FIRST },
      FIRST,
    ];
    for (const body of bodies) expect(await w.change(body as Record<string, unknown>)).toEqual({ status: 400, body: { error: "the body is not a change of the Linear API key; nothing was changed" } });
    const broken = await w.raw("POST", `${API_PREFIX}/admin/linear-key`, `{"action":"linear-key-set","value":"${FIRST}`);
    expect(broken).toEqual({ status: 400, body: { error: "the body is not JSON" } });
  });

  it("answers 500 for a failed write and for a file that reads back different, each with its activity line", async () => {
    const w = await world();
    await w.set(FIRST);
    fault.rename = "fails";
    expect(await w.set(SECOND)).toMatchObject({ status: 500, body: { error: expect.stringContaining("no space left") } });
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    fault.rename = "differs";
    expect(await w.set(SECOND)).toMatchObject({ status: 500, body: { error: expect.stringContaining("may not be usable") } });
    expect((await w.lines()).map(({ ok }) => ok)).toEqual([true, false, false]);
  });

  it("answers 409 for a folder in the file's place, which stays, with no activity line", async () => {
    const w = await world();
    await mkdir(w.file);
    for (const answer of [await w.set(FIRST), await w.remove()]) expect(answer).toMatchObject({ status: 409, body: { error: expect.stringContaining("is a folder") } });
    expect((await lstat(w.file)).isDirectory()).toBe(true);
    expect(await w.lines()).toEqual([]);
  });

  it("makes the change and warns when settings.log cannot be written", async () => {
    const w = await world();
    await mkdir(w.settingsLog);
    const warned = { status: 200, body: { warning: expect.stringMatching(/^The change is made, but settings\.log has no line for it: /) } };
    expect(await w.set(FIRST)).toMatchObject(warned);
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    expect(await w.remove()).toMatchObject(warned);
    expect(linearKey(w.paths.configDir)).toBeUndefined();
  });
});

describe("GET /admin/linear-key", () => {
  it("answers the state, the tracker and only the Linear tracks", async () => {
    const w = await world({ config: LINEAR });
    for (const ref of ["linear:example:owner/app:APP-1", "o/r#1"]) await new TrackRegistry(tracksFile(w.paths.configDir)).add(parseTicketRef(ref), new Date(0));
    const read = async () => {
      const { status, body } = await w.get();
      expect(status).toBe(200);
      return linearKeySchema.parse(body);
    };
    const rest = { tracker: "linear", tracks: ["linear:example:owner/app:APP-1"] };
    expect(await read()).toEqual({ status: { state: "none" }, ...rest });
    await w.set(FIRST);
    expect(await read()).toEqual({ status: { state: "set" }, ...rest });
    await writeFile(w.file, "two\nlines");
    expect(await read()).toEqual({ status: { state: "problem", message: expect.stringContaining("must hold only the Linear API key") }, ...rest });
  });

  it("answers null for a config or a tracks.json that cannot be read, each alone", async () => {
    const w = await world({ config: "{" });
    expect(await w.get()).toEqual({ status: 200, body: { status: { state: "none" }, tracker: null, tracks: [] } });
    await writeFile(w.paths.configFile, "{}");
    await writeFile(tracksFile(w.paths.configDir), "{");
    expect(await w.get()).toEqual({ status: 200, body: { status: { state: "none" }, tracker: "github", tracks: null } });
  });
});

it("is refused over Tailscale, with remote.full off and on", async () => {
  const w = await world();
  for (const side of ["remote", "remote-full"] as const) {
    expect((await w.get(side)).status, side).toBe(403);
    expect((await w.post("/admin/linear-key", { action: "linear-key-set", value: FIRST, assertion: await w.sign(setting(FIRST)) }, side)).status, side).toBe(403);
  }
  await expect(lstat(w.file)).rejects.toThrow("ENOENT");
});

it("signs only a SHA-256 in lowercase hex, never a value in its place", async () => {
  const w = await world();
  for (const digest of [FIRST, linearKeyDigest(FIRST).toUpperCase(), ""]) {
    const refused = await w.post("/admin/sign", { action: { kind: "admin", action: { id: "linear-key-set", digest } } });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).not.toContain(FIRST);
  }
});

it("leaves the value in linear.key alone, also encoded, and the digest in no file or log", async () => {
  const printed: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((text) => {
      printed.push(String(text));
      return true;
    });
  }
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => void printed.push(args.map(String).join(" ")));
  const w = await world({ config: LINEAR });
  const bad = `${SECOND} inside`;
  await w.set(FIRST);
  await w.change({ action: "linear-key-set", value: bad });
  await w.change({ action: "linear-key-set", value: SECOND, assertion: await w.sign(setting(FIRST)) });
  fault.rename = "fails";
  await w.set(SECOND);
  delete fault.rename;
  await w.set(SECOND);
  await w.get();
  await w.remove();
  await w.set(FIRST);
  vi.restoreAllMocks();

  const files: string[] = [];
  const names: string[] = [];
  for (const dir of [w.paths.configDir, w.paths.stateDir, w.paths.cacheDir]) {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
      names.push(entry.name);
      if (entry.isFile() && entry.name !== "linear.key") files.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
    }
  }
  expect(names).toEqual(expect.arrayContaining(["linear.key", "settings.log", "activity-log.jsonl"]));
  const kept = [...files, ...names, ...printed, ...w.logged].join("\n");
  // The challenge's request holds the digest alone; w.said has every answer, the challenges' too.
  const text = [kept, ...w.said, JSON.stringify([setting(FIRST), setting(SECOND)])].join("\n");
  for (const value of [FIRST, SECOND, bad]) {
    // The first bytes' base64 does not depend on what follows them.
    const base64 = Buffer.from(value).toString("base64").slice(0, 16);
    for (const form of [value, base64, encodeURIComponent(value)]) expect(text.includes(form), form).toBe(false);
  }
  for (const value of [FIRST, SECOND]) expect(kept).not.toContain(linearKeyDigest(value));
});

it("counts for the running server's services within 5 seconds, with no restart", async () => {
  const w = await world({ config: LINEAR });
  await w.set(FIRST);
  const sent: Array<string | null> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("authorization"));
    return new Response("", { status: 500 });
  });
  const services = mcpServices(w.deps);
  const read = async () => {
    await expect((await services.tracks()).readTicket(linearRef(mapping, "APP-42"))).rejects.toThrow("Linear HTTP 500");
    return sent.at(-1);
  };
  expect(await read()).toBe(FIRST);
  await w.set(SECOND);
  w.clock.advance(5_000);
  expect(await read()).toBe(SECOND);
});

it("trims a long run of blanks in no time", () => {
  const started = performance.now();
  expect(readLinearKey(`a${" ".repeat(250_000)}a`)).toEqual({ refusal: LINEAR_KEY_RULE });
  expect(performance.now() - started).toBeLessThan(1_000);
});

it("names the page and the command wherever a text says how the key is set", async () => {
  const w = await world({ config: LINEAR });
  const messageOf = async (work: () => unknown): Promise<string> => {
    try {
      await work();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  const elsewhere = async () => Response.json({ data: { viewer: { organization: { urlKey: "another" } }, issue: { identifier: "APP-42", team: { id: mapping.team }, attachments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } });
  const texts: Record<string, string> = {
    missing: await messageOf(() => linearSetup(w.paths, new Error("unused"), undefined).key()),
    401: new LinearHttpError(401).message,
    403: new LinearHttpError(403).message,
    attachments: await messageOf(() => new LinearAttachments(mapping, "fixture", elsewhere as typeof fetch).attached(linearRef(mapping, "APP-42"))),
    help: SETTINGS_HELP["providers.linear"]?.when ?? "",
    readme: (await readFile(join(import.meta.dirname, "..", "README.md"), "utf8")).split("### Linear tracker adapter")[1]?.split("\n## ")[0] ?? "",
  };
  await writeFile(w.file, "two\nlines", { mode: 0o600 });
  texts.lines = await messageOf(() => linearKey(w.paths.configDir));
  await rm(w.file);
  await writeFile(w.file, FIRST, { mode: 0o644 });
  texts.access = await messageOf(() => linearKey(w.paths.configDir));
  for (const [name, text] of Object.entries(texts)) {
    expect(text, name).toContain("klyro linear key set");
    expect(text, name).toContain("Settings > General > Providers");
  }
});
