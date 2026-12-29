import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { hashToken } from "../src/identity/common.js";
import { REFRESH_TOKEN_MS } from "../src/identity/oauth.js";
import { IdentityRemovalError } from "../src/identity/removal.js";
import { IdentityStore } from "../src/identity/store.js";
import { LockTimeoutError } from "../src/lock.js";
import { type PhoneAddress, phoneAddress, PushPhonesUnreadableError } from "../src/push/phones.js";
import { APP_ORIGIN, APP_RESOURCE, addKey, hold } from "./app-keys.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** While `full`, the write of the phones' file fails, as on a full disk; every other file is written. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fsutil.js")>();
  const writeFileAtomic: typeof actual.writeFileAtomic = async (file, ...rest) => {
    if (disk.full && file.endsWith("push-phones.json")) throw new Error("no space left on device");
    return actual.writeFileAtomic(file, ...rest);
  };
  return { ...actual, writeFileAtomic };
});

/** A push token of the form each platform has, easy to find in a text. */
const ios = (pair = "ab"): PhoneAddress => ({ platform: "ios", token: pair.repeat(32), environment: "sandbox" });
const android = (name = "one"): PhoneAddress => ({ platform: "android", token: `fake-test-token:${name}` });
const on = async () => true;

afterEach(() => void (disk.full = false));

async function world() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(paths.configDir, { recursive: true });
  const signIn = (value: boolean) => writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: value } }));
  await signIn(true);
  const reported: string[] = [];
  const identity = new IdentityStore(paths.stateDir, clock, { report: (line) => void reported.push(line) });
  const { phones, clients } = identity;
  let families = 0;
  /** A new sign-in of the client. */
  const signsIn = async (id: string) => {
    const name = `fake-family-${++families}`.padEnd(43, "x");
    const tokens = await clients.startFamily(id, APP_ORIGIN, { family: name, resource: APP_RESOURCE, scopes: ["read"] });
    if (tokens === undefined) throw new Error("no tokens");
    return { client: id, family: hashToken(name), tokens };
  };
  /** The app, approved with the passkey `credentialId` and signed in. */
  const app = async (credentialId = "key") => {
    const client = await clients.register({ origin: APP_ORIGIN, name: "Klyro", redirectUris: ["sh.klyro.app:/oauth/callback"] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    await clients.confirm(client, { credentialId, registered: on, scopes: ["read"] });
    return signsIn(client.id);
  };
  const counting = async (signInOn = on) => {
    const read = await phones.counting(signInOn);
    if ("unreadable" in read) throw read.unreadable;
    return read.phones.map((p) => p.client);
  };
  const text = () => readFile(phones.file, "utf8");
  const stored = async () => (JSON.parse(await text()) as { phones: Array<{ client: string }> }).phones.map((p) => p.client);
  /** Runs a `klyro` command as the owner in a terminal. */
  const klyro = async (...args: string[]) => {
    let [out, err, failed] = ["", "", false];
    const program = buildProgram({ env: {}, isTerminal: () => true, paths, clock, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: (t) => (out += t), err: (t) => (err += t), fail: () => void (failed = true), interactive: async () => 0, stdin: async () => "" });
    await program.parseAsync(["node", "klyro", ...args]);
    return { out, err, failed };
  };
  return { paths, clock, identity, phones, clients, reported, signIn, signsIn, app, counting, text, stored, klyro };
}

describe("what a push token may look like", () => {
  it.each<[string, unknown]>([
    ["the shortest of iOS", ios()],
    ["the longest of iOS", { ...ios(), token: "0f".repeat(100), environment: "production" }],
    ["the shortest of Android", { platform: "android", token: "a" }],
    ["the longest of Android", { platform: "android", token: "aZ09_-:x".repeat(512) }],
  ])("takes %s", (_what, body) => {
    expect(phoneAddress.safeParse(body).success).toBe(true);
  });

  it.each<[string, unknown]>([
    ["62 characters of iOS", { ...ios(), token: "ab".repeat(31) }],
    ["an odd number", { ...ios(), token: `${"ab".repeat(32)}a` }],
    ["202 characters", { ...ios(), token: "ab".repeat(101) }],
    ["upper case", { ...ios(), token: "AB".repeat(32) }],
    ["a line end after it", { ...ios(), token: `${"ab".repeat(32)}\n` }],
    ["iOS without its environment", { platform: "ios", token: "ab".repeat(32) }],
    ["another environment", { ...ios(), environment: "test" }],
    ["an environment with Android", { ...android(), environment: "sandbox" }],
    ["an empty Android token", { platform: "android", token: "" }],
    ["4097 characters of Android", { platform: "android", token: "a".repeat(4097) }],
    ["a character Android tokens lack", { platform: "android", token: "fake/test" }],
    ["another platform", { platform: "web", token: "a" }],
    ["a client", { ...android(), client: "someone" }],
  ])("refuses %s", (_what, body) => {
    expect(phoneAddress.safeParse(body).success).toBe(false);
  });
});

describe("the store of the app's phones", () => {
  it("saves a record for the owner alone, reads it back, and replaces it", async () => {
    const w = await world();
    const app = await w.app();
    expect(await w.phones.register(app, ios())).toBe(true);
    expect((await stat(w.phones.file)).mode & 0o777).toBe(0o600);
    const at = new Date(w.clock.now()).toISOString();
    expect(JSON.parse(await w.text())).toEqual({ version: 1, phones: [{ client: app.client, family: app.family, ...ios(), registeredAt: at }] });
    w.clock.advance(1000);
    await w.phones.register(app, android());
    expect(await w.phones.counting(on)).toEqual({ phones: [{ client: app.client, family: app.family, ...android(), registeredAt: new Date(w.clock.now()).toISOString() }] });
  });

  it("writes nothing for the same address under the same sign-in, and a new time under a new one", async () => {
    const w = await world();
    const app = await w.app();
    await w.phones.register(app, ios());
    const before = await w.text();
    w.clock.advance(1000);
    expect(await w.phones.register(app, ios())).toBe(true);
    expect(await w.text()).toBe(before);
    await w.phones.register(await w.signsIn(app.client), ios());
    expect(await w.text()).toContain(new Date(w.clock.now()).toISOString());
  });

  it("moves a push token to the client that registers it now, and leaves another client's own record alone", async () => {
    const w = await world();
    const [one, two] = [await w.app(), await w.app()];
    await w.phones.register(one, ios());
    const before = await w.text();
    await w.phones.register(two, android("two"));
    await w.phones.remove(two.client);
    await w.phones.remove(two.client);
    expect(await w.text()).toBe(before);
    await w.phones.register(two, ios());
    expect(await w.stored()).toEqual([two.client]);
  });

  it("loses neither of two registrations at the same time", async () => {
    const w = await world();
    const [one, two] = [await w.app(), await w.app()];
    w.clock.standStill();
    const other = new IdentityStore(w.paths.stateDir, w.clock);
    await Promise.all([w.phones.register(one, android("one")), other.phones.register(two, android("two"))]);
    expect((await w.stored()).sort()).toEqual([one.client, two.client].sort());
  });

  it("registers nothing for a sign-in that ended, also when the client signed in again or was never approved", async () => {
    const w = await world();
    const app = await w.app();
    const newer = await w.signsIn(app.client);
    expect(await w.phones.register(app, ios())).toBe(false);
    expect(await w.phones.register({ client: "someone", family: newer.family }, ios())).toBe(false);
    await expect(stat(w.phones.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await w.phones.register(newer, ios())).toBe(true);
  });

  it("asks for the client under the lock, so one revoked while a registration waits leaves no record", async () => {
    const w = await world();
    const app = await w.app();
    w.clock.standStill();
    const release = await hold(w.phones.file);
    const registering = w.phones.register(app, ios());
    await vi.waitFor(() => expect(w.clock.sleeps.length).toBeGreaterThan(0));
    await w.clients.removeExactly(app.client);
    await release();
    expect(await registering).toBe(false);
    await expect(stat(w.phones.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates no file or folder when there is nothing to remove or drop", async () => {
    const w = await world();
    const nothing = async () => {
      await w.phones.remove("client-1");
      await w.phones.tidy();
      await w.phones.clear();
    };
    await nothing();
    await expect(stat(dirname(w.phones.file))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(dirname(w.phones.file), { recursive: true });
    await nothing();
    expect(await readdir(dirname(w.phones.file))).toEqual([]);
  });

  it.each(["{", '{"version":2,"phones":[]}', "twice"])("counts none in a damaged file, repeats nothing of it, and changes it only to empty it (%s)", async (content) => {
    const w = await world();
    const app = await w.app();
    await w.phones.register(app, android());
    const [phone] = JSON.parse(await w.text()).phones;
    const damaged = content === "twice" ? JSON.stringify({ version: 1, phones: [phone, phone] }) : `${content}${android().token}`;
    await writeFile(w.phones.file, damaged);
    const read = await w.phones.counting(on);
    if (!("unreadable" in read)) throw new Error("it was read");
    expect(read.unreadable).toBeInstanceOf(PushPhonesUnreadableError);
    const { message } = read.unreadable as Error;
    expect(message).toContain("move the file away");
    expect(message).not.toMatch(/reset|fake-test-token/);
    await expect(w.phones.register(app, ios())).rejects.toBeInstanceOf(PushPhonesUnreadableError);
    await expect(w.phones.remove(app.client)).rejects.toBeInstanceOf(PushPhonesUnreadableError);
    expect(await w.text()).toBe(damaged);
    await w.klyro("identity", "reset");
    expect(JSON.parse(await w.text())).toEqual({ version: 1, phones: [] });
  });

  it("says that it could not read when the clients cannot be read, and drops nothing then", async () => {
    const w = await world();
    const [one, two] = [await w.app(), await w.app()];
    await w.phones.register(one, android("one"));
    await w.phones.register(two, android("two"));
    await writeFile(w.clients.file, "{");
    expect(await w.phones.counting(on)).toHaveProperty("unreadable");
    await w.phones.tidy();
    expect(await w.stored()).toEqual([one.client, two.client]);
    await w.phones.remove(two.client);
    expect(await w.stored()).toEqual([one.client]);
    await expect(w.phones.register(one, ios())).rejects.toThrow();
    expect(await w.stored()).toEqual([one.client]);
  });

  it("fails and changes nothing while another process holds the lock", async () => {
    const w = await world();
    const app = await w.app();
    await w.phones.register(app, ios());
    const before = await w.text();
    await hold(w.phones.file);
    await expect(w.phones.register(app, android())).rejects.toBeInstanceOf(LockTimeoutError);
    await expect(w.phones.remove(app.client)).rejects.toBeInstanceOf(LockTimeoutError);
    expect(await w.text()).toBe(before);
  });
});

describe("a phone whose app lost its access", () => {
  /** Two apps with a phone each; the second one's passkey is another. */
  async function two() {
    const w = await world();
    const [gone, kept] = [await w.app("key"), await w.app("other")];
    await w.phones.register(gone, android("gone"));
    await w.phones.register(kept, android("kept"));
    return { ...w, gone, kept };
  }

  it.each<[string, (w: Awaited<ReturnType<typeof two>>) => Promise<unknown>]>([
    ["klyro identity clients revoke", (w) => w.klyro("identity", "clients", "revoke", w.gone.client)],
    ["the removal of the passkey that approved it", (w) => w.identity.removeForCredential("key")],
    ["klyro remote keys remove of its signing key", async (w) => w.klyro("remote", "keys", "remove", (await addKey(w.identity, w.gone.client)).id)],
  ])("does not count and is dropped after %s, and another's stays", async (_what, end) => {
    const w = await two();
    await end(w);
    expect(await w.counting()).toEqual([w.kept.client]);
    expect(await w.stored()).toEqual([w.kept.client]);
    expect(w.reported).toEqual([]);
  });

  it.each<[string, (w: Awaited<ReturnType<typeof two>>) => Promise<unknown>]>([
    ["klyro identity reset", (w) => w.klyro("identity", "reset")],
    ["a passkey removed whose file could not be read", (w) => w.identity.forgetAll()],
  ])("is dropped with every other after %s", async (_what, end) => {
    const w = await two();
    await end(w);
    expect([await w.counting(), await w.stored()]).toEqual([[], []]);
  });

  it("does not count after the app's own sign-out, nor after a new sign-in until it registers, while a refresh keeps it", async () => {
    const w = await two();
    const refreshed = await w.clients.refresh(w.gone.client, APP_ORIGIN, w.gone.tokens.refreshToken, {});
    if (typeof refreshed === "string") throw new Error(refreshed);
    expect(await w.counting()).toEqual([w.gone.client, w.kept.client]);
    await w.clients.revoke(w.gone.client, APP_ORIGIN, refreshed.refreshToken);
    expect(await w.counting()).toEqual([w.kept.client]);
    const again = await w.signsIn(w.gone.client);
    expect(await w.counting()).toEqual([w.kept.client]);
    await w.phones.register(again, android("gone"));
    expect((await w.counting()).sort()).toEqual([w.gone.client, w.kept.client].sort());
  });

  it("does not count once its refresh token is 30 days old, nor after a new sign-in until it registers", async () => {
    const w = await two();
    w.clock.advance(REFRESH_TOKEN_MS - 1);
    expect(await w.counting()).toHaveLength(2);
    w.clock.advance(1);
    expect(await w.counting()).toEqual([]);
    const again = await w.signsIn(w.gone.client);
    expect(await w.counting()).toEqual([]);
    await w.phones.register(again, android("gone"));
    expect(await w.counting()).toEqual([w.gone.client]);
    // The change dropped the other, whose sign-in ended too.
    expect(await w.stored()).toEqual([w.gone.client]);
  });

  it("does not count while sign-in is off, stays in the file through another's revoke, and counts again", async () => {
    const w = await two();
    await w.signIn(false);
    expect(await w.counting(async () => false)).toEqual([]);
    await w.klyro("identity", "clients", "revoke", w.gone.client);
    expect(await w.stored()).toEqual([w.kept.client]);
    expect(await w.counting()).toEqual([w.kept.client]);
  });

  it.each(["damaged", "held", "not writable"])("does not count when the file is %s at the revoke, which reports what it always did and one line more", async (how) => {
    const w = await two();
    const content = how === "damaged" ? `{${android("gone").token}` : await w.text();
    if (how === "damaged") await writeFile(w.phones.file, content);
    if (how === "held") await hold(w.phones.file);
    if (how === "not writable") disk.full = true;
    const { out, err, failed } = await w.klyro("identity", "clients", "revoke", w.gone.client);
    expect([out, failed]).toEqual([`Removed the client ${w.gone.client}  "Klyro"  ${APP_ORIGIN}, with its tokens.\n`, false]);
    expect(err.trim().split("\n")).toEqual([expect.stringContaining("push notifications")]);
    expect(err).not.toContain("fake-test-token");
    if (how === "not writable") expect(err).toContain("no space left on device");
    expect((await w.clients.list()).map((c) => c.id)).toEqual([w.kept.client]);
    expect(await w.text()).toBe(content);
    if (how === "damaged") expect(await w.phones.counting(on)).toHaveProperty("unreadable");
    else expect(await w.counting()).toEqual([w.kept.client]);
  });

  it("is no step of a removal's error, which names the steps it always did", async () => {
    const w = await two();
    await writeFile(w.phones.file, "{");
    await expect(w.identity.removeForCredential("key")).resolves.toMatchObject({ clients: [{ id: w.gone.client }] });
    expect(w.reported).toHaveLength(1);
    await writeFile(w.identity.appKeys.file, "{");
    const error = await w.identity.removeForCredential("other").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IdentityRemovalError);
    expect(Object.keys((error as IdentityRemovalError).failed)).toEqual(["keys"]);
    expect(w.reported).toHaveLength(2);
  });
});

describe("klyro identity clients", () => {
  it("says which phone registered and since when, only while it counts, and never its push token", async () => {
    const w = await world();
    const app = await w.app();
    await w.phones.register(app, android("shown"));
    const line = `registered for push notifications: android since ${new Date(w.clock.now()).toISOString()}`;
    const { out, err } = await w.klyro("identity", "clients");
    expect(out).toContain(line);
    expect(out + err).not.toContain("fake-test-token");
    expect(JSON.stringify(await w.klyro("doctor", "--json"))).not.toContain("fake-test-token");
    await w.signIn(false);
    expect((await w.klyro("identity", "clients")).out).not.toContain("push notifications");
  });

  it("still lists the clients when the phones cannot be read, and says why on standard error", async () => {
    const w = await world();
    const app = await w.app();
    await w.phones.register(app, android());
    await writeFile(w.phones.file, "{");
    const { out, err, failed } = await w.klyro("identity", "clients");
    expect(out).toContain(app.client);
    expect(out).not.toContain("push notifications");
    expect(err).toContain("move the file away");
    expect(failed).toBe(false);
  });
});
