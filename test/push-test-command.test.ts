/** `klyro push test`, and doctor's push check: what the owner reads, and what neither of them shows or asks. */
import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { type DoctorDeps, runDoctor } from "../src/doctor.js";
import { PUSH_OWNER_ONLY } from "../src/owner-only.js";
import { appleValue, googleValue, PUSH_SECRETS } from "../src/push/credentials.js";
import { Refusal } from "../src/refusal.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { ANDROID, APPLE_HOST, APPLE_KEYS, FCM_HOST, IOS, okToken, pushWorld, RSA_KEYS, SANDBOX_HOST, TOKEN_HOST } from "./push-world.js";

const APPLE_VALUE = appleValue({ keyId: "ABCDE12345", teamId: "TEAM123456", topic: "sh.klyro.app", key: APPLE_KEYS.privateKey });
const GOOGLE_VALUE = googleValue({ projectId: "example-app", clientEmail: "push@example-app.iam.gserviceaccount.com", privateKeyId: "0a1b2c", key: RSA_KEYS.privateKey });

async function world(names: readonly (keyof typeof PUSH_SECRETS)[] = ["production", "sandbox", "google"]) {
  const w = await pushWorld();
  const data = new FakeSecretData();
  for (const name of names) data.values.set(PUSH_SECRETS[name], name === "google" ? GOOGLE_VALUE : APPLE_VALUE);
  const store = new FakeSecretStore(data);
  const readAll = vi.spyOn(store, "readAll");
  const list = vi.spyOn(store, "list");
  const run = vi.fn(async () => ({ code: 127, stdout: "", stderr: "" }));
  const klyro = async (env: Record<string, string> = {}) => {
    const result = { out: "", err: "", code: 0, error: undefined as Error | undefined };
    const deps: ProgramDeps = {
      env, paths: w.paths, run, clock: w.clock, secretStore: store, pushNetwork: w.services.network,
      out: (text) => void (result.out += text),
      err: (text) => void (result.err += text),
      fail: () => void (result.code = 1),
      interactive: async () => 0,
      atTerminal: () => true,
    };
    try {
      await buildProgram(deps).parseAsync(["node", "klyro", "push", "test"]);
    } catch (error) {
      result.error = error as Error;
      result.code = 1;
    }
    return { ...result, lines: result.out.trimEnd().split("\n") };
  };
  const activity = async () => (await import("node:fs/promises")).readFile(`${w.paths.stateDir}/activity-log.jsonl`, "utf8").catch(() => "");
  return { ...w, data, store, readAll, list, run, klyro, activity };
}

describe("klyro push test", () => {
  it("sends one push to each phone, says so in a line each, and reads the keys once", async () => {
    const w = await world();
    const [ios, android] = [await w.phone(IOS("sandbox")), await w.phone(ANDROID())];
    const { lines, code, err } = await w.klyro();
    expect(lines).toEqual([
      `iOS (sandbox), registered ${ios.registeredAt}: Apple accepted the push, which does not say that it arrived`,
      `Android, registered ${android.registeredAt}: Google accepted the push, which does not say that it arrived`,
    ]);
    expect([code, err]).toEqual([0, ""]);
    expect(w.services.to(SANDBOX_HOST).map((s) => s.body)).toEqual(['{"aps":{"alert":{"title":"Klyro test push"}},"id":"test"}']);
    expect(w.services.to(FCM_HOST).map((s) => JSON.parse(s.body).message.notification.title)).toEqual(["Klyro test push"]);
    expect(w.readAll).toHaveBeenCalledTimes(1);
    expect(w.run).not.toHaveBeenCalled();
    expect(w.services.timers.size).toBe(0);
    await vi.waitFor(() => expect(w.services.open).toBe(0));
    const [line] = (await w.activity()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(line).toMatchObject({ action: "push test", ok: true });
    expect(line).not.toHaveProperty("subject");
  });

  it("still sends to the other phone when one is refused or its send rejects, and exits with 1", async () => {
    const w = await world();
    const [ios] = [await w.phone(IOS()), await w.phone(ANDROID())];
    w.services.answer(APPLE_HOST, { status: 400, body: '{"reason":"BadDeviceToken"}' });
    const refused = await w.klyro();
    expect(refused.code).toBe(1);
    expect(refused.lines[0]).toContain("not sent: BadDeviceToken; the phone's address may be of Apple's other environment");
    expect(refused.lines[1]).toContain("Google accepted");
    // The phones can be read until the token answer comes: only Android's send, which reads them after it, rejects.
    const good = await w.file();
    let sent = (): void => {};
    const appleDone = new Promise<void>((resolve) => (sent = resolve));
    w.services.answer(APPLE_HOST, () => (sent(), { status: 200 }));
    w.services.answer(TOKEN_HOST, async () => {
      await appleDone;
      await writeFile(w.identity.phones.file, "{ nope");
      return okToken();
    });
    const rejected = await w.klyro();
    expect(rejected.code).toBe(1);
    expect(rejected.lines[0]).toContain("Apple accepted");
    expect(rejected.lines[1]).toContain("not sent: ");
    expect(rejected.lines[1]).toContain("is damaged, so no phone in it counts");
    expect(good).toContain(ios.token);
  });

  it.each<[string, () => (w: Awaited<ReturnType<typeof world>>) => void, string]>([
    ["invalid_grant", () => (w) => w.services.answer(TOKEN_HOST, { status: 400, body: '{"error":"invalid_grant"}' }), "Google refused your key (invalid_grant); a wrong clock on this machine gives the same answer"],
    ["a refused connection", () => (w) => void w.services.refusing.add(FCM_HOST), `not accepted: no connection to ${FCM_HOST}, or it broke; try again in 10 seconds`],
    ["too many requests", () => (w) => w.services.answer(FCM_HOST, { status: 429 }), "not accepted: HTTP 429; try again in 1 min"],
    ["a dead address", () => (w) => w.services.answer(FCM_HOST, { status: 404, body: '{"error":{"status":"UNREGISTERED"}}' }), "the app has to register the phone again"],
    ["no key", () => (w) => void w.data.values.delete(PUSH_SECRETS.google), "set one with `klyro push setup google <service-account.json>`"],
    ["a client that is revoked meanwhile", () => (w) => w.services.answer(TOKEN_HOST, async () => {
      for (const { id } of await w.identity.clients.list()) await w.identity.removeClient(id);
      return okToken();
    }), "not sent: the phone does not count any more"],
  ])("says what to do after %s", async (_what, change, text) => {
    const w = await world();
    const phone = await w.phone(ANDROID());
    change()(w);
    const { lines, code, err } = await w.klyro();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(text);
    expect(code).toBe(1);
    for (const secret of [phone.token, "fake-access-token", "eyJ"]) expect(lines[0] + err + (await w.activity())).not.toContain(secret);
  });

  it("names the clock after ExpiredProviderToken", async () => {
    const w = await world();
    await w.phone(IOS());
    w.services.answer(APPLE_HOST, { status: 403, body: '{"reason":"ExpiredProviderToken"}' });
    expect((await w.klyro()).out).toContain("Apple refused your key (ExpiredProviderToken); a wrong clock");
  });

  it("says that no phone is registered, or that sign-in is off, without a look at the secret store", async () => {
    const w = await world();
    for (const change of [async () => {}, async () => (await w.phone(IOS()), w.signIn(false))]) {
      await change();
      expect(await w.klyro()).toMatchObject({ code: 1, out: expect.stringContaining("No phone is registered for push notifications, or sign-in is off") });
    }
    expect(w.readAll).not.toHaveBeenCalled();
    expect(w.services.asked).toEqual([]);
  });

  it("prints the reader's text when the phones or the store cannot be read", async () => {
    const w = await world();
    await w.phone(IOS());
    w.data.failure = "closed";
    expect(await w.klyro()).toMatchObject({ code: 1, out: expect.stringContaining("not sent: what is behind the secret store failed") });
    await writeFile(w.identity.phones.file, "{ nope");
    expect((await w.klyro()).error?.message).toContain("is damaged, so no phone in it counts");
    expect(w.services.asked).toEqual([]);
  });

  it("ends within 25 seconds when no server ever answers, or the push after the token does not", async () => {
    const w = await world();
    await w.phone(IOS());
    await w.phone(ANDROID());
    w.services.answer(APPLE_HOST, "hang");
    w.services.answer(FCM_HOST, "hang");
    const ending = w.klyro();
    await vi.waitFor(() => expect([w.services.to(APPLE_HOST).length, w.services.to(FCM_HOST).length]).toEqual([1, 1]));
    // The token request had its own 10 seconds at most, and no request is followed by a wait.
    expect([...w.services.timers.values()].map((t) => t.ms)).toEqual([10_000, 10_000]);
    w.services.expire();
    const { lines, code } = await ending;
    expect(code).toBe(1);
    for (const line of lines) expect(line).toContain("within 10 seconds; try again in 10 seconds");
    expect(w.clock.sleeps).toEqual([]);
    expect(w.services.timers.size).toBe(0);
    await vi.waitFor(() => expect(w.services.open).toBe(0));
  });

  it.each([{ KLYRO_ROLE: "manager" }, { KLYRO_SESSION: "klyro-worker-x" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "" }])("is refused in a session, %o, before anything is read", async (env) => {
    const w = await world();
    await w.phone(IOS());
    await writeFile(w.identity.phones.file, "{ nope");
    const refused = await w.klyro(env);
    expect(refused.error).toBeInstanceOf(Refusal);
    expect(refused).toMatchObject({ out: "", code: 1, error: { message: PUSH_OWNER_ONLY } });
    expect(w.readAll).not.toHaveBeenCalled();
    expect(w.services.asked).toEqual([]);
  });
});

describe("doctor's push check", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const check = async (w: World, env: Record<string, string> = {}) => {
    const deps: DoctorDeps = { env, paths: w.paths, run: w.run, platform: "darwin", nodeVersion: "v26.13.1", clock: w.clock, secretStore: w.store, github: { fetch: async () => new Response("", { status: 401 }), throttle: false } };
    return (await runDoctor(deps)).find((c) => c.name === "push");
  };

  it("reads nothing in a session", async () => {
    const w = await world();
    await w.phone(IOS());
    await writeFile(w.identity.phones.file, "{ nope");
    expect(await check(w, { KLYRO_ROLE: "" })).toEqual({ name: "push", status: "ok", detail: "not checked in a Klyro session" });
    expect(w.list).not.toHaveBeenCalled();
  });

  it("warns with the reader's text when the names or the phones cannot be read", async () => {
    const w = await world();
    await w.phone(IOS());
    w.data.listFailure = "closed";
    expect(await check(w)).toMatchObject({ status: "warn", detail: "not checked: the secret store could not be listed" });
    w.data.listFailure = undefined;
    await writeFile(w.identity.phones.file, "{ nope");
    expect(await check(w)).toMatchObject({ status: "warn", detail: expect.stringContaining("is damaged, so no phone in it counts") });
  });

  it("warns of each platform and environment whose phone has no key, with the command that sets it", async () => {
    const w = await world(["production"]);
    await w.phone(IOS("production"));
    await w.phone(IOS("sandbox", "cd"));
    await w.phone(ANDROID());
    const found = await check(w);
    expect(found).toMatchObject({ status: "warn", detail: "a registered phone gets no push, since no key is set for iOS (sandbox), Android" });
    expect(found?.fixes?.map((f) => f.kind === "command" && f.command)).toEqual([
      "klyro push setup apple <file.p8> --key-id <id> --team-id <id> --environment sandbox",
      "klyro push setup google <service-account.json>",
    ]);
  });

  it("is ok when nothing is set up, and names the keys that are set, without a value read, a program or a request", async () => {
    const none = await world([]);
    expect(await check(none)).toEqual({ name: "push", status: "ok", detail: "push notifications are not set up" });
    const w = await world(["google"]);
    await w.phone(ANDROID());
    const read = vi.spyOn(w.store, "read");
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    expect(await check(w)).toEqual({ name: "push", status: "ok", detail: "keys set: Google; `klyro push status` checks them, and `klyro push test` tries them with Apple and Google" });
    vi.unstubAllGlobals();
    for (const spy of [read, network]) expect(spy).not.toHaveBeenCalled();
    // The `secret store` check of the same run opens the store once; the push check never does.
    expect(w.readAll).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls.filter(([program]: unknown[]) => /sops|age|secret/.test(String(program)))).toEqual([]);
    expect(w.services.asked).toEqual([]);
  });
});
