import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Clock } from "../src/clock.js";
import {
  checkDeviceSignature,
  checkRegistrationProof,
  deviceSignedBytes,
  readDevicePublicKey,
  registrationChallenge,
  type SignedParts,
} from "../src/crypto/device-signature.js";
import { type DeviceKey, DeviceKeyStore, DeviceKeysUnreadableError, MAX_DEVICE_KEYS, type NewDeviceKey } from "../src/identity/device-keys.js";
import { Refusal } from "../src/refusal.js";
import { tempDir } from "./helpers.js";
import { refusedPublicKeys, refusedSignatures, SoftDevice, withOtherS } from "./soft-device.js";
import vectors from "./fixtures/device-key/vectors.json" with { type: "json" };

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rename: vi.fn(real.rename) };
});

const ORIGIN = "https://mac.tail1234.ts.net";
const CHALLENGE = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const NOW = Date.UTC(2026, 11, 25, 12);

describe("a device key's public key", () => {
  it("is accepted as a P-256 key, with the SHA-256 of its DER bytes as its id", () => {
    const device = new SoftDevice();
    expect(readDevicePublicKey(device.publicKey)?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(readDevicePublicKey(device.publicKey)?.key.asymmetricKeyDetails).toEqual({ namedCurve: "prime256v1" });
  });

  it.each(Object.entries(refusedPublicKeys()))("is refused as %s", (_why, publicKey) => {
    expect(readDevicePublicKey(publicKey)).toBeUndefined();
  });
});

describe("a device key's signature", () => {
  const device = new SoftDevice();
  const parts: SignedParts = { origin: ORIGIN, challenge: CHALLENGE, counter: 7 };

  it("counts for exactly the origin, challenge and counter it was made over", () => {
    const signature = device.sign(parts);
    expect(checkDeviceSignature(device.publicKey, signature, parts)).toBe(true);
    expect(checkDeviceSignature(device.publicKey, signature, { ...parts, origin: `${ORIGIN}:8443` })).toBe(false);
    expect(checkDeviceSignature(device.publicKey, signature, { ...parts, challenge: "AAEC" })).toBe(false);
    expect(checkDeviceSignature(device.publicKey, signature, { ...parts, counter: 8 })).toBe(false);
    expect(checkDeviceSignature(new SoftDevice().publicKey, signature, parts)).toBe(false);
  });

  it("counts with S replaced by n - S too", () => {
    const der = device.signDer(parts);
    const other = withOtherS(der);
    expect(other.equals(der)).toBe(false);
    expect(checkDeviceSignature(device.publicKey, other.toString("base64url"), parts)).toBe(true);
  });

  it.each(Object.entries(refusedSignatures(device, parts)))("is refused as %s", (_why, signature) => {
    expect(checkDeviceSignature(device.publicKey, signature, parts)).toBe(false);
  });

  it("is refused, without an error, over parts that cannot be signed", () => {
    expect(checkDeviceSignature(device.publicKey, device.sign(parts), { ...parts, counter: 0 })).toBe(false);
    expect(checkDeviceSignature(device.publicKey, device.sign(parts), { ...parts, origin: "\0" })).toBe(false);
  });
});

describe("the signed bytes", () => {
  it("are the purpose, origin, challenge and counter with a NUL between them", () => {
    expect(deviceSignedBytes({ origin: ORIGIN, challenge: "abc", counter: 10 }).toString("latin1")).toBe(`klyro-device\0${ORIGIN}\0abc\x0010`);
  });

  it.each([
    ["a NUL in the origin", { origin: `${ORIGIN}\0`, challenge: "abc", counter: 1 }],
    ["a NUL in the challenge", { origin: ORIGIN, challenge: "a\0bc", counter: 1 }],
    ["half a surrogate pair", { origin: ORIGIN, challenge: "\ud800", counter: 1 }],
    ["counter 0", { origin: ORIGIN, challenge: "abc", counter: 0 }],
    ["a negative counter", { origin: ORIGIN, challenge: "abc", counter: -1 }],
    ["a fractional counter", { origin: ORIGIN, challenge: "abc", counter: 1.5 }],
    ["a counter that is not a safe integer", { origin: ORIGIN, challenge: "abc", counter: 2 ** 53 }],
    ["a counter that is not a number", { origin: ORIGIN, challenge: "abc", counter: Number.NaN }],
  ])("are refused for %s", (_why, parts) => {
    expect(() => deviceSignedBytes(parts)).toThrow(RangeError);
  });
});

describe("a registration's proof", () => {
  const device = new SoftDevice();
  const input = { client: "client-1", origin: ORIGIN, publicKey: device.publicKey };

  it("is accepted for its own origin, client and key only", () => {
    const proof = device.proof("client-1", ORIGIN);
    expect(checkRegistrationProof({ ...input, proof })).toBe(true);
    expect(checkRegistrationProof({ ...input, proof, origin: `${ORIGIN}:8443` })).toBe(false);
    expect(checkRegistrationProof({ ...input, proof, client: "client-2" })).toBe(false);
    expect(checkRegistrationProof({ ...input, proof, publicKey: new SoftDevice().publicKey })).toBe(false);
    expect(checkRegistrationProof({ ...input, proof, publicKey: `${device.publicKey}==` })).toBe(false);
  });

  it("is refused with another counter, another key's id or a challenge without register.", () => {
    const over = (challenge: string, counter = 1) => ({ ...input, proof: device.sign({ origin: ORIGIN, challenge, counter }) });
    expect(checkRegistrationProof(over(registrationChallenge("client-1", device.id)))).toBe(true);
    expect(checkRegistrationProof(over(registrationChallenge("client-1", device.id), 2))).toBe(false);
    expect(checkRegistrationProof(over(registrationChallenge("client-1", new SoftDevice().id)))).toBe(false);
    expect(checkRegistrationProof(over(`client-1.${device.id}`))).toBe(false);
    expect(checkRegistrationProof(over(CHALLENGE))).toBe(false);
  });
});

describe("test/fixtures/device-key/vectors.json", () => {
  it("holds public values only, each list with valid and invalid entries", () => {
    expect(Object.keys(vectors)).toEqual(["description", "publicKeys", "signedBytes", "signatures", "registrations"]);
    expect(Object.keys(vectors.description)).toEqual(["about", "publicKeys", "signedBytes", "signatures", "registrations"]);
    for (const list of [vectors.publicKeys, vectors.signedBytes, vectors.signatures, vectors.registrations]) {
      expect(new Set(list.map((v) => v.valid))).toEqual(new Set([true, false]));
    }
    expect(JSON.stringify(vectors)).not.toMatch(/"(?:d|privateKey|pkcs8)"|PRIVATE KEY/);
  });

  it.each(vectors.publicKeys)("public key: $name", (v) => {
    expect(readDevicePublicKey(v.publicKey)?.id).toBe(v.valid ? v.id : undefined);
    expect(v.id !== undefined).toBe(v.valid);
  });

  it.each(vectors.signedBytes)("signed bytes: $name", (v) => {
    if (v.valid) expect(deviceSignedBytes(v).toString("hex")).toBe(v.signedBytes);
    else expect(() => deviceSignedBytes(v)).toThrow(RangeError);
  });

  it.each(vectors.signatures)("signature: $name", (v) => {
    expect(deviceSignedBytes(v).toString("hex")).toBe(v.signedBytes);
    expect(checkDeviceSignature(v.publicKey, v.signature, v)).toBe(v.valid);
  });

  it.each(vectors.registrations)("registration: $name", (v) => {
    expect(registrationChallenge(v.client, readDevicePublicKey(v.publicKey)?.id ?? "")).toBe(v.challenge);
    expect(v.line).toBe(`klyro-key-1.${v.client}.${v.publicKey}.${v.proof}`);
    expect(checkRegistrationProof(v)).toBe(v.valid);
  });
});

/** Time that stands still, so a waiter never times out; `waiting` resolves once someone waits for the lock. */
class LockClock implements Clock {
  private noteWait: () => void = () => undefined;
  readonly waiting = new Promise<void>((resolve) => {
    this.noteWait = resolve;
  });
  now(): number {
    return NOW;
  }
  async sleep(): Promise<void> {
    this.noteWait();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const yes = async () => true;

const newKey = (client: string, device = new SoftDevice()): NewDeviceKey => ({ id: device.id, client, origin: ORIGIN, label: "Phone", publicKey: device.publicKey });

const record = (client: string, device = new SoftDevice()): DeviceKey => ({
  ...newKey(client, device),
  algorithm: "ES256",
  registeredAt: new Date(NOW).toISOString(),
  counter: 1,
});

async function world() {
  const stateDir = await tempDir();
  const file = join(stateDir, "identity", "device-keys.json");
  const clock = new LockClock();
  return { stateDir, file, clock, store: new DeviceKeyStore(file, clock) };
}

/** A gate an add waits at while it holds the lock. */
function gate() {
  let open: () => void = () => undefined;
  let reach: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (reach = resolve));
  return { open, reached, pass: async () => (reach(), await opened, true) };
}

describe("DeviceKeyStore", () => {
  it("saves a key in an owner-only file and folder, with the counter at 1", async () => {
    const { store, file } = await world();
    const input = newKey("client-1");
    expect(await store.list()).toEqual([]);
    const saved = await store.add(input, yes);
    expect(saved).toEqual({ ...input, algorithm: "ES256", registeredAt: "2026-12-25T12:00:00.000Z", counter: 1 });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, keys: [saved] });
    expect(await store.list()).toEqual([saved]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
    expect(await readdir(dirname(file))).toEqual(["device-keys.json"]);
  });

  it("saves one key when two are added for one client at once", async () => {
    const { store, file, clock } = await world();
    const results = await Promise.allSettled([store.add(newKey("client-1"), yes), new DeviceKeyStore(file, clock).add(newKey("client-1"), yes)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(Refusal);
    expect(await store.list()).toHaveLength(1);
  });

  it("refuses a key that is there already, and a sixth one", async () => {
    const { store } = await world();
    const device = new SoftDevice();
    await store.add(newKey("client-1", device), yes);
    await expect(store.add(newKey("client-2", device), yes)).rejects.toThrow("already registered");
    for (let i = 2; i <= MAX_DEVICE_KEYS; i++) await store.add(newKey(`client-${i}`), yes);
    await expect(store.add(newKey("client-6"), yes)).rejects.toThrow("at most 5 app keys");
    expect((await store.list()).map((k) => k.client)).toEqual(["client-1", "client-2", "client-3", "client-4", "client-5"]);
  });

  it("saves nothing when the client is not approved, or the question fails", async () => {
    const { store, file } = await world();
    await expect(store.add(newKey("client-1"), async () => false)).rejects.toThrow(Refusal);
    await expect(
      store.add(newKey("client-1"), async () => {
        throw new Error("the clients cannot be read");
      }),
    ).rejects.toThrow("the clients cannot be read");
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("refuses a record it could not read back, and leaves the file as it was", async () => {
    const { store, file } = await world();
    await store.add(newKey("client-1"), yes);
    const before = await readFile(file, "utf8");
    const good = newKey("client-2");
    const bad: Partial<NewDeviceKey>[] = [
      { label: "x".repeat(81) },
      { label: "😀".repeat(41) },
      { label: "" },
      { client: "" },
      { origin: "http://mac.tail1234.ts.net" },
      { origin: `${ORIGIN}/` },
      { id: new SoftDevice().id },
      { id: good.id.toUpperCase() },
      { publicKey: `${good.publicKey}==` },
    ];
    for (const change of bad) {
      const error = await store.add({ ...good, ...change }, yes).then(() => undefined, (e: unknown) => e);
      expect(error, JSON.stringify(change)).toBeInstanceOf(Refusal);
      expect((error as Error).message).toBe(`that app key cannot be saved; not valid: ${Object.keys(change).join(", ")}`);
    }
    await expect(store.add({ ...good, label: "", origin: "" }, yes)).rejects.toThrow("not valid: origin, label");
    expect(await readFile(file, "utf8")).toBe(before);
    await store.add({ ...good, label: "x".repeat(80) }, yes);
    await store.add({ ...newKey("client-3"), label: "😀".repeat(40) }, yes);
    expect((await store.list()).map((k) => k.label.length)).toEqual([5, 80, 80]);
  });

  it("leaves the old file whole when a write fails", async () => {
    const { store, file } = await world();
    const { id } = await store.add(newKey("client-1"), yes);
    const before = await readFile(file, "utf8");
    for (const change of [() => store.add(newKey("client-2"), yes), () => store.remove(id), () => store.clear()]) {
      vi.mocked(rename).mockRejectedValueOnce(new Error("disk full"));
      await expect(change()).rejects.toThrow("disk full");
      expect(await readFile(file, "utf8")).toBe(before);
      expect(await readdir(dirname(file))).toEqual(["device-keys.json"]);
    }
  });

  it("removes by whole id or by clients, exactly those, and answers what it removed", async () => {
    const { store } = await world();
    const [a, b, c, d] = [await store.add(newKey("a"), yes), await store.add(newKey("b"), yes), await store.add(newKey("c"), yes), await store.add(newKey("d"), yes)];
    expect(await store.remove(a.id.slice(0, 63))).toBeUndefined();
    expect(await store.remove("")).toBeUndefined();
    expect(await store.removeClients([])).toEqual([]);
    expect(await store.removeClients(["nobody"])).toEqual([]);
    expect(await store.list()).toEqual([a, b, c, d]);
    expect(await store.remove(a.id)).toEqual(a);
    expect(await store.removeClients(["d", "nobody", "b"])).toEqual([b, d]);
    expect(await store.list()).toEqual([c]);
    expect(await store.clear()).toBe(true);
    expect(await store.list()).toEqual([]);
  });

  it("keeps a key whose client is unknown through a list, an add and another client's removal", async () => {
    const { store } = await world();
    const orphan = await store.add(newKey("gone"), yes);
    await store.add(newKey("client-1"), async () => true);
    expect(await store.list()).toContainEqual(orphan);
    await store.removeClients(["client-1"]);
    expect(await store.list()).toEqual([orphan]);
  });

  it.each([
    ["a removal by client id", (store: DeviceKeyStore) => store.removeClients(["client-1"])],
    ["a clear", (store: DeviceKeyStore) => store.clear()],
  ])("leaves no key when %s starts while an add holds the lock and there is no file yet", async (_what, end) => {
    const { store, file, clock } = await world();
    const held = gate();
    const adding = store.add(newKey("client-1"), held.pass);
    await held.reached;
    expect(await readdir(dirname(file))).toEqual(["device-keys.json.lock"]);
    const ending = end(new DeviceKeyStore(file, clock));
    await clock.waiting;
    held.open();
    await adding;
    await ending;
    expect(await store.list()).toEqual([]);
  });

  it("leaves no key when the client is gone and its removal came before the add", async () => {
    const { store, file, clock } = await world();
    await store.add(newKey("client-2"), yes);
    const clients = new Set(["client-1", "client-2"]);
    clients.delete("client-1");
    await new DeviceKeyStore(file, clock).removeClients(["client-1"]);
    await expect(store.add(newKey("client-1"), async () => clients.has("client-1"))).rejects.toThrow("not approved");
    expect((await store.list()).map((k) => k.client)).toEqual(["client-2"]);
  });

  it("asks about the client only once it holds the lock, so one that goes while the add waits gets no key", async () => {
    const { store, file, clock } = await world();
    const clients = new Set(["client-1", "client-2"]);
    const held = gate();
    const first = store.add(newKey("client-2"), held.pass);
    await held.reached;
    const adding = new DeviceKeyStore(file, clock).add(newKey("client-1"), async () => clients.has("client-1"));
    const refused = expect(adding).rejects.toThrow("not approved");
    await clock.waiting;
    clients.delete("client-1");
    const removing = new DeviceKeyStore(file, clock).removeClients(["client-1"]);
    held.open();
    await Promise.all([first, refused, removing]);
    expect((await store.list()).map((k) => k.client)).toEqual(["client-2"]);
  });

  it("creates no folder and no file for a removal or a clear that finds none", async () => {
    const { store, file, stateDir } = await world();
    const nothing = async () => {
      expect(await store.remove(new SoftDevice().id)).toBeUndefined();
      expect(await store.removeClients(["client-1"])).toEqual([]);
      expect(await store.clear()).toBe(false);
    };
    await nothing();
    expect(await readdir(stateDir)).toEqual([]);
    await mkdir(dirname(file));
    await nothing();
    expect(await readdir(dirname(file))).toEqual([]);
  });
});

describe("a device-keys.json that is not as it should be", () => {
  const [one, two] = [record("client-1"), record("client-2")];
  const withKey = (change: object) => ({ version: 1, keys: [one, { ...two, ...change }] });
  const { counter: _counter, ...noCounter } = two;
  const damaged: Record<string, unknown> = {
    "no JSON": "{",
    "an empty file": "",
    "an unknown field": { version: 1, keys: [one], extra: true },
    "an unknown field in a key": withKey({ extra: true }),
    "another version": { version: 2, keys: [one] },
    "no version": { keys: [one] },
    "six keys": { version: 1, keys: Array.from({ length: 6 }, (_, i) => record(`client-${i}`)) },
    "two keys for one client": withKey({ client: "client-1" }),
    "two keys with one id": withKey({ id: one.id, publicKey: one.publicKey }),
    "an id that is not its key's hash": withKey({ id: new SoftDevice().id }),
    "an origin over http": withKey({ origin: "http://mac.tail1234.ts.net" }),
    "a label of 81 characters": withKey({ label: "x".repeat(81) }),
    "an empty label": withKey({ label: "" }),
    "another algorithm": withKey({ algorithm: "EdDSA" }),
    "a counter of 0": withKey({ counter: 0 }),
    "a counter that is not a safe integer": withKey({ counter: 2 ** 53 }),
    "no counter": { version: 1, keys: [one, noCounter] },
  };
  for (const [why, publicKey] of Object.entries(refusedPublicKeys())) damaged[`a public key that is ${why}`] = withKey({ publicKey });

  it("is read when nothing is wrong with it", async () => {
    const { store, file } = await world();
    await mkdir(dirname(file));
    await writeFile(file, JSON.stringify({ version: 1, keys: [one, two] }));
    expect(await store.list()).toEqual([one, two]);
  });

  it.each(Object.entries(damaged))("is unreadable as a whole with %s, and only a clear changes it", async (_why, content) => {
    const { store, file } = await world();
    await mkdir(dirname(file));
    const text = typeof content === "string" ? content : JSON.stringify(content);
    await writeFile(file, text);
    const error = await store.list().then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(DeviceKeysUnreadableError);
    expect((error as Error).message).toContain(file);
    expect((error as Error).message).not.toContain("identity reset");
    await expect(store.add(newKey("client-3"), yes)).rejects.toThrow(DeviceKeysUnreadableError);
    await expect(store.remove(one.id)).rejects.toThrow(DeviceKeysUnreadableError);
    await expect(store.removeClients(["client-1"])).rejects.toThrow(DeviceKeysUnreadableError);
    expect(await readFile(file, "utf8")).toBe(text);
    expect(await store.clear()).toBe(true);
    expect(await store.list()).toEqual([]);
  });
});
