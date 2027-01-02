/** `POST /environments/value`: the owner stores a secret's value on the localhost page, signed with the Mac's passkey (klyro-sh/klyro#1334). */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import { activityLog, type ContextDeps, environmentStore, identityStore } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { EnvironmentsService } from "../src/environments/service.js";
import { API_PREFIX, API_ROUTES, type ServerSide } from "../src/web/api.js";
import { environmentsSchema } from "../src/web/schemas-environments.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import { adminCommand } from "../src/web/shared-admin.js";
import type { SignInPage } from "../src/web/signin.js";
import type { WebViews } from "../src/web/views.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

afterEach(() => void vi.restoreAllMocks());

const ORIGIN = "http://localhost:6767";
// Their base64 and URL-encoded forms differ from the values themselves.
const FIRST = "fixture+first/value=1";
const SECOND = "fixture+second/value=2";
const MARKER = "MARKER 5150";
const UNCLEAR = "Klyro cannot tell whether the value was stored; `klyro secret list` in a terminal shows the names";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
type Body = Record<string, any>;

/** The localhost page's handlers over a state of its own and a store in memory. Requests go through `dispatch` with no port, so the suite runs in a worker's sandbox and in `klyro prove`. */
async function world(options: { passkey?: boolean } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const clock = new FakeClock();
  const deps: ContextDeps = { env: {}, paths, run: fakeRunner(() => undefined).run, clock };
  const passkeyFile = join(paths.stateDir, "passkey.json");
  const passkeys = new PasskeyStore(passkeyFile);
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const secrets = new FakeSecretStore();
  const environments = new EnvironmentsService({ store: environmentStore(deps), secrets, passkeys, clock, log });
  const handling = {
    signer, passkeys, clock, page, port: 6767, environments, admin: createAdminService(deps, {} as WebViews, passkeys), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log,
  } as unknown as Handling;
  /** Every answer, as text. */
  const said: string[] = [];
  const post = async (path: string, sent: unknown, side: ServerSide = "local"): Promise<{ status: number; body: Body }> => {
    const url = `${API_PREFIX}${path}`;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(sent))]), { method: "POST", url, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    let status = 0;
    let text = "";
    const res = { writeHead: (code: number) => ((status = code), res), end: (chunk?: unknown) => void (text += String(chunk ?? "")) };
    try {
      await dispatch(req, res as unknown as ServerResponse, new URL(url, ORIGIN), localhostHandlers(handling), side, recordingOf(handling, page));
    } catch (error) {
      // As startInboxServer answers an error dispatch does not know.
      status = 500;
      text = JSON.stringify({ error: (error as Error).message });
    }
    said.push(text);
    return { status, body: JSON.parse(text) as Body };
  };
  const key = new SoftAuthenticator(ORIGIN);
  if (options.passkey !== false) await signer.register(key.register(await signer.registrationOptions()) as never);
  const sign = async (action: unknown) => {
    const challenge = await post("/admin/sign", { action: { kind: "admin", action } });
    expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
    return key.sign(challenge.body as { challenge: string });
  };
  const signed = (value: string, replace = false, name = "openai") => sign({ id: "secret-value-set", name, digest: sha256(value), replace });
  const send = (value: unknown, rest: Body = {}) => post("/environments/value", { secret: "openai", value, replace: false, ...rest });
  const store = async (value: string, replace = false) => send(value, { replace, assertion: await signed(value, replace) });
  const lines = async () => (await readFile(join(paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Body);
  return { paths, passkeyFile, secrets, values: secrets.data.values, logged, said, post, sign, signed, send, store, lines };
}

describe("storing a value", () => {
  it("stores a signed value, replaces it with a signature that says so, and answers the names alone", async () => {
    const w = await world();
    const answer = await w.store(FIRST);
    expect([answer.status, environmentsSchema.parse(answer.body).stored]).toEqual([200, ["openai"]]);
    expect([...w.values]).toEqual([["openai", FIRST]]);
    expect((await w.store(SECOND, true)).status).toBe(200);
    expect([...w.values]).toEqual([["openai", SECOND]]);
    expect((await w.lines()).map(({ action, subject, signed, ok }) => [action, subject, signed, ok])).toEqual([
      ["postEnvironmentValue", "value openai", true, true],
      ["postEnvironmentValue", "value openai", true, true],
    ]);
    expect(adminCommand({ id: "secret-value-set", name: "openai", digest: sha256(FIRST), replace: false })).toBe("klyro secret set openai");
  });

  it("refuses a replace that does not fit what is stored, and the same assertion still works for a right request", async () => {
    const w = await world();
    const first = await w.signed(FIRST);
    expect(await w.send(FIRST, { replace: true, assertion: first })).toEqual({ status: 409, body: { error: "no value is stored under openai" } });
    expect(w.values.size).toBe(0);
    expect((await w.send(FIRST, { assertion: first })).status).toBe(200);
    const second = await w.signed(SECOND, true);
    expect(await w.send(SECOND, { assertion: second })).toEqual({ status: 409, body: { error: "a value is stored under openai already" } });
    expect([...w.values]).toEqual([["openai", FIRST]]);
    expect((await w.send(SECOND, { replace: true, assertion: second })).status).toBe(200);
  });

  it("replaces no value that was stored after its names were read", async () => {
    const w = await world();
    vi.spyOn(w.secrets, "list").mockResolvedValueOnce([]);
    w.values.set("openai", SECOND);
    expect(await w.store(FIRST)).toEqual({ status: 409, body: { error: "a value is stored under openai already" } });
    expect([...w.values]).toEqual([["openai", SECOND]]);
  });

  it("stores nothing without the signature of exactly this change", async () => {
    const w = await world();
    const cases: Array<[string, unknown]> = [
      ["none", undefined],
      ["another value's", await w.signed(SECOND)],
      ["another name's", await w.signed(FIRST, false, "mail")],
      ["the other replace's", await w.signed(FIRST, true)],
      ["another action's", await w.sign({ id: "linear-key-set", digest: sha256(FIRST) })],
    ];
    for (const [name, assertion] of cases) expect((await w.send(FIRST, assertion === undefined ? {} : { assertion })).status, name).toBe(403);
    expect(w.values.size).toBe(0);
    expect(await w.lines()).toEqual([]);
  });

  it("takes a signature once, though the same change would fit again", async () => {
    const w = await world();
    await w.store(FIRST);
    const assertion = await w.signed(SECOND, true);
    expect((await w.send(SECOND, { replace: true, assertion })).status).toBe(200);
    w.values.set("openai", FIRST);
    const again = await w.send(SECOND, { replace: true, assertion });
    // The text, since the passkey's counter could refuse a replay with 403 too.
    expect([again.status, again.body.error]).toEqual([403, expect.stringContaining("already used")]);
    expect([...w.values]).toEqual([["openai", FIRST]]);
  });

  it("stores nothing while no passkey is registered", async () => {
    const w = await world({ passkey: false });
    const refused = await w.send(FIRST);
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("needs your passkey")]);
    expect(JSON.stringify(refused.body)).not.toContain(FIRST);
    expect(w.values.size).toBe(0);
  });

  it("refuses a value or a name that breaks a rule, and a body that does not fit, without repeating it or using up a challenge", async () => {
    const w = await world();
    const assertion = await w.signed(FIRST);
    const BODY = "the body is not a value to store; nothing was changed";
    const VALUE = expect.stringContaining("a secret's value is one line of 12 to 8192");
    const cases: Array<[string, Body, unknown]> = [
      ["11 characters", { value: "fixture-11c" }, VALUE],
      ["a space at the start", { value: ` ${FIRST}` }, VALUE],
      ["a space at the end", { value: `${FIRST} ` }, VALUE],
      ["two lines", { value: `${FIRST}\n${FIRST}` }, VALUE],
      ["a letter that is not ASCII", { value: `${FIRST}é` }, VALUE],
      ["a name of Klyro's own", { secret: "klyro-push-x" }, expect.stringContaining("one of Klyro's own")],
      ["the value as the name", { secret: FIRST }, expect.stringContaining("a secret's name is")],
      ["a key that holds the value", { [FIRST]: 1 }, BODY],
      ["a value that is no text", { value: [FIRST] }, BODY],
      ["a name that is too long", { secret: FIRST.repeat(20) }, BODY],
      ["no replace", { replace: undefined }, BODY],
      ["an assertion that is the value", { assertion: FIRST }, BODY],
    ];
    for (const [name, rest, error] of cases) {
      const refused = await w.send(FIRST, { assertion, ...rest });
      expect(refused, name).toEqual({ status: 400, body: { error } });
      for (const text of [FIRST, "fixture-11c", "klyro-push-x"]) expect(JSON.stringify(refused.body), name).not.toContain(text);
    }
    expect(w.values.size).toBe(0);
    expect(await w.lines()).toEqual([]);
    expect((await w.send(FIRST, { assertion })).status).toBe(200);
  });

  it("answers a fixed text when the store fails for a reason that is not Klyro's, and logs the code alone", async () => {
    const w = await world();
    const write = vi.spyOn(w.secrets, "write");
    write.mockRejectedValueOnce(Object.assign(new Error(`EIO: ${FIRST}`), { code: "EIO" }));
    expect(await w.store(FIRST)).toEqual({ status: 500, body: { error: UNCLEAR } });
    write.mockRejectedValueOnce(new TypeError(FIRST));
    expect(await w.store(FIRST)).toEqual({ status: 500, body: { error: UNCLEAR } });
    expect(w.logged).toEqual(["Klyro cannot tell whether a secret's value was stored: EIO", "Klyro cannot tell whether a secret's value was stored: TypeError"]);
    expect((await w.lines()).map(({ ok }) => ok)).toEqual([false, false]);
    // A refusal of Klyro's own says itself what is wrong.
    w.secrets.data.failure = "down";
    expect(await w.store(FIRST)).toEqual({ status: 409, body: { error: "what is behind the secret store failed; nothing was changed" } });
  });

  it("says that the change was made when the environments cannot be read after it", async () => {
    const w = await world();
    const assertion = await w.signed(FIRST);
    await writeFile(join(w.paths.configDir, "environments.json"), MARKER);
    const answer = await w.send(FIRST, { assertion });
    expect([answer.status, answer.body.error]).toEqual([500, expect.stringContaining("the change was made")]);
    expect(w.values.get("openai")).toBe(FIRST);
  });

  it("refuses with a passkey or a store that cannot be read, and repeats nothing of either", async () => {
    const w = await world();
    const list = vi.spyOn(w.secrets, "list").mockRejectedValueOnce(Object.assign(new Error(MARKER), { code: "EACCES" }));
    const assertion = await w.signed(FIRST);
    expect(await w.send(FIRST, { assertion })).toEqual({ status: 409, body: { error: "the secret store cannot be listed, so nothing was stored" } });
    list.mockRestore();
    await writeFile(w.passkeyFile, `{ "${MARKER}`);
    const refused = await w.send(FIRST, { assertion });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("passkey cannot be read")]);
    expect(w.values.size).toBe(0);
    expect(w.logged).toEqual(["No secret's value was stored, since the secret store cannot be listed: EACCES"]);
    expect([...w.said, ...w.logged].join("\n")).not.toContain(MARKER);
  });
});

it("signs only a secret's name and a SHA-256, and repeats neither when it refuses", async () => {
  const w = await world();
  const action = { id: "secret-value-set", name: "openai", digest: sha256(FIRST), replace: false };
  for (const wrong of [{ name: MARKER }, { digest: MARKER }, { digest: sha256(FIRST).toUpperCase() }, { replace: MARKER }]) {
    const refused = await w.post("/admin/sign", { action: { kind: "admin", action: { ...action, ...wrong } } });
    expect(refused.status, JSON.stringify(wrong)).toBe(400);
    expect(JSON.stringify(refused.body)).not.toContain(MARKER);
  }
});

it("is refused on a Tailscale page, whose own challenge route does not take the action", async () => {
  const w = await world();
  for (const side of ["remote", "remote-full"] as const) {
    expect((await w.post("/environments/value", { secret: "openai", value: FIRST, replace: false, assertion: await w.signed(FIRST) }, side)).status, side).toBe(403);
  }
  expect(w.values.size).toBe(0);
  const route = API_ROUTES.find(({ id }) => id === "postSignChallenge");
  const takes = (action: unknown) => (route?.body as z.ZodType).safeParse({ action: { kind: "admin", action } }).success;
  expect(takes({ id: "remote-off" })).toBe(true);
  expect(takes({ id: "secret-value-set", name: "openai", digest: sha256(FIRST), replace: false })).toBe(false);
});

it("leaves the value in the store alone, also encoded, and the digest in no answer, file or log", async () => {
  const printed: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((text) => {
      printed.push(String(text));
      return true;
    });
  }
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => void printed.push(args.map(String).join(" ")));
  const w = await world();
  expect((await w.store(FIRST)).status).toBe(200);
  expect((await w.send(SECOND, { replace: true, assertion: await w.signed(FIRST, true) })).status).toBe(403);
  vi.spyOn(w.secrets, "write").mockRejectedValueOnce(new Error(`no space for ${SECOND}`));
  expect((await w.store(SECOND, true)).status).toBe(500);
  vi.restoreAllMocks();

  expect([...w.values]).toEqual([["openai", FIRST]]);
  const files: string[] = [];
  const names: string[] = [];
  for (const dir of [w.paths.configDir, w.paths.stateDir]) {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      names.push(entry.name);
      if (entry.isFile()) files.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
    }
  }
  expect(names).toContain("activity-log.jsonl");
  expect(w.logged).toHaveLength(1);
  const text = [...files, ...names, ...printed, ...w.logged, ...w.said].join("\n");
  for (const value of [FIRST, SECOND]) {
    // The first bytes' base64 does not depend on what follows them.
    for (const form of [value, Buffer.from(value).toString("base64").slice(0, 16), encodeURIComponent(value), sha256(value)]) expect(text.includes(form), form).toBe(false);
  }
});
