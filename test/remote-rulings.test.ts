import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type * as fsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import { ownerKeyFile, passkeyFile, PasskeyStore, type RulingContent, Signer } from "../src/decisions/passkey.js";
import { type RemoteKey, RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { IdentityStore } from "../src/identity/store.js";
import { type Fact, MemoryStore, memoryFile } from "../src/memory.js";
import { remoteKeysFile, remoteOwnerKeysFile } from "../src/paths.js";
import { Refusal } from "../src/refusal.js";
import { type AdminDeps, AdminService, type RulingSigner } from "../src/web/admin.js";
import { fullRemoteHandlers, type Handling } from "../src/web/server.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/**
 * Owner rulings signed with a device's passkey, without a server:
 * test/remote-full.test.ts checks the listener, which binds a local port.
 */

/** File system trouble, by path: the code a read, a write or a removal fails with, and writes held until released. */
const fault = vi.hoisted(() => ({ read: new Map<string, string>(), write: new Map<string, string>(), remove: new Map<string, string>(), hold: new Map<string, () => Promise<void>>(), written: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const fail = (faults: Map<string, string>, path: unknown) => {
    const code = faults.get(String(path));
    if (code !== undefined) throw Object.assign(new Error(`${code}: refused, '${String(path)}'`), { code });
  };
  const readFile = (async (path: unknown, ...rest: unknown[]) => {
    fail(fault.read, path);
    return (real.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof real.readFile;
  // Klyro writes a state file by renaming a temporary one over it.
  const rename = async (from: string, to: string) => {
    fail(fault.write, to);
    await fault.hold.get(to)?.();
    fault.written.push(to);
    return real.rename(from, to);
  };
  const rm = (async (path: string, options?: object) => {
    fail(fault.remove, path);
    return real.rm(path, options);
  }) as typeof real.rm;
  return { ...real, readFile, rename, rm, default: { ...real, readFile, rename, rm } };
});

afterEach(() => {
  for (const faults of [fault.read, fault.write, fault.remove, fault.hold]) faults.clear();
  fault.written.length = 0;
});

const LOCAL = "http://localhost:6767";
const HOST = "mac.tail1234.ts.net";
const ORIGIN = `https://${HOST}:8443`;
const TEXT = "Run ./zuke, never npm scripts";
const ON_THE_MAC = "needs a passkey on the Mac too; register one there first";
const MAC_UNREADABLE = "the Mac's passkey cannot be read";
const NO_KEY_READ = "the owner's keys cannot be read";

/** Klyro's state with a passkey on the Mac and a phone's enrolled for the Tailscale page, unless told otherwise. */
async function world(options: { mac?: boolean; phone?: boolean } = {}) {
  const paths = await tempPaths();
  const stateDir = paths.stateDir;
  await mkdir(stateDir, { recursive: true });
  const clock = new FakeClock();
  const files = { mac: passkeyFile(stateDir), macCopy: ownerKeyFile(stateDir), devices: remoteKeysFile(stateDir), devicesCopy: remoteOwnerKeysFile(stateDir), memory: memoryFile(stateDir, "o/r") };
  const passkeys = new PasskeyStore(files.mac, files.macCopy);
  const remoteKeys = new RemoteKeyStore(files.devices, clock, files.devicesCopy);
  const local = new Signer({ passkeys, clock, origin: LOCAL });
  const page = (origin: string) => new Signer({ passkeys, remoteKeys, clock, origin });
  const remote = page(ORIGIN);
  const enroll = async (label: string, origin = ORIGIN) => {
    const key = new SoftAuthenticator(origin, HOST);
    const signer = page(origin);
    await signer.register(key.register(await signer.registrationOptions()) as never, { label });
    return key;
  };
  const mac = new SoftAuthenticator(LOCAL);
  if (options.mac !== false) await local.register(mac.register(await local.registrationOptions()) as never);
  const phone = options.phone === false ? new SoftAuthenticator(ORIGIN, HOST) : await enroll("phone");
  const store = new MemoryStore({ stateDir, clock });
  const identity = new IdentityStore(stateDir, clock);
  const admin = new AdminService({ clock, stateDir, memory: store, remoteKeys, identity } as unknown as AdminDeps);
  const logged: string[] = [];
  const deps = { admin, passkeys, inbox: { remoteKeys }, signer: local, clock, port: 6767, log: (line: string) => void logged.push(line) } as unknown as Handling;
  const handlers = fullRemoteHandlers(deps, remote);
  /** One request to a Memory route as the Tailscale listener runs it. */
  const tailscale = async (id: "postMemoryRulingChallenge" | "postMemoryRuling" | "postMemoryForgetChallenge" | "postMemoryForget", body: object): Promise<any> => handlers[id]?.({ body, params: {}, query: new URLSearchParams() } as never);
  const content = (id: string, text = TEXT, repo = "o/r"): RulingContent => ({ repo, id, text, at: new Date(clock.now()).toISOString() });
  const rule = async (signer: Signer, key: SoftAuthenticator, c: RulingContent) => store.rule(c, await signer.verifyRuling(c, key.sign(await signer.rulingOptions(c)) as never));
  const onPhone = (id: string, text?: string) => rule(remote, phone, content(id, text));
  const onMac = (id: string, text?: string) => rule(local, mac, content(id, text));
  const saved = async () => readFile(files.memory, "utf8").catch(() => "none");
  const facts = async () => (JSON.parse(await saved()) as { facts: Fact[] }).facts;
  const change = async (id: string, by: (fact: Fact) => Fact) => {
    const all = await facts();
    await writeFile(files.memory, JSON.stringify({ version: 1, repo: "o/r", facts: all.map((f) => (f.id === id ? by(f) : f)) }));
  };
  let failed = false;
  /** One run of the CLI; it throws where `klyro` exits 1 with an error, and sets `failed` where it only fails. */
  const cli = async (...args: string[]) => {
    let out = "";
    failed = false;
    const program = buildProgram({ env: {}, paths, clock, run: fakeRunner(() => undefined).run, out: (t) => void (out += t), fail: () => void (failed = true), interactive: async () => 0 });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  /** The ids `klyro recall` prints as rulings, sorted. */
  const rulings = async () => (await cli("recall", "o/r")).split("\n").filter((l) => l.startsWith("ruling  ")).map((l) => l.split("  ")[1] ?? "").sort();
  const forget = (id: string) => cli("forget", "o/r", id, "--reason", "stale");
  const why = async (id: string) => (await admin.memory({ all: false })).facts.find((f) => f.id === id)?.rulingProblem;
  const copy = async () => JSON.parse(await readFile(files.devicesCopy, "utf8")) as unknown;
  const present = (file: string) => stat(file).then(() => true, () => false);
  return { paths, stateDir, clock, files, passkeys, remoteKeys, local, remote, page, enroll, mac, phone, store, identity, admin, logged, tailscale, content, rule, onPhone, onMac, saved, facts, change, cli, failed: () => failed, rulings, forget, why, copy, present };
}
type World = Awaited<ReturnType<typeof world>>;

/** Makes a session's reads: both key files are refused, only the copies are left. */
const asSession = (w: World, code = "EPERM") => {
  fault.read.set(w.files.mac, code);
  fault.read.set(w.files.devices, code);
};

/** The four requests, for a stored ruling `id`; the retirement has no assertion. */
const four = (w: World, id: string) =>
  [
    ["postMemoryRulingChallenge", { repo: "o/r", text: "A new ruling" }],
    ["postMemoryRuling", { ...w.content("M-0000aa", "A new ruling"), assertion: w.phone.sign({ challenge: "abc" }) }],
    ["postMemoryForgetChallenge", { repo: "o/r", id, reason: "stale" }],
    ["postMemoryForget", { repo: "o/r", id, reason: "stale" }],
  ] as const;

/** Every one of the four is refused with `text`, a 409, and nothing is written. */
async function allRefused(w: World, id: string, text: string) {
  const before = await w.saved();
  for (const [route, body] of four(w, id)) {
    const refused = w.tailscale(route, body);
    await expect(refused, route).rejects.toBeInstanceOf(Refusal);
    await expect(refused, route).rejects.toThrow(text);
  }
  expect(await w.saved()).toBe(before);
}

describe("owner rulings over Tailscale", () => {
  it("adds one, makes a fact one, and retires one, signed with the phone's passkey", async () => {
    const w = await world();
    const { fact } = await w.store.remember("o/r", "Docs live in docs/", "w1");
    const ids: string[] = [];
    for (const text of [TEXT, fact.text, "Gone soon"]) {
      const { options, ruling } = await w.tailscale("postMemoryRulingChallenge", { repo: "o/r", text });
      await w.tailscale("postMemoryRuling", { ...ruling, assertion: w.phone.sign(options) });
      ids.push(ruling.id);
    }
    expect(ids[1]).toBe(fact.id);
    expect(await w.rulings()).toEqual([...ids].sort());
    const { options, retire } = await w.tailscale("postMemoryForgetChallenge", { repo: "o/r", id: ids[2], reason: "stale" });
    await w.tailscale("postMemoryForget", { ...retire, assertion: w.phone.sign(options) });
    expect(await w.rulings()).toEqual(ids.slice(0, 2).sort());
    expect((await w.facts()).find((f) => f.id === ids[2])?.retired?.signature?.credentialId).toBe(w.phone.id);
  });

  it("is refused while the Mac has no passkey, and a ruling the device signed before still counts", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.passkeys.remove();
    await allRefused(w, "M-00000a", ON_THE_MAC);
    expect(await w.rulings()).toEqual(["M-00000a"]);
  });

  it("is refused while the Mac's passkey cannot be read", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await writeFile(w.files.mac, "{");
    await allRefused(w, "M-00000a", MAC_UNREADABLE);
  });

  it("says how to enroll while this page has no passkey, before asking for a missing assertion", async () => {
    const w = await world({ phone: false });
    await w.enroll("tablet", `https://${HOST}`);
    await w.onMac("M-00000a");
    await allRefused(w, "M-00000a", "klyro remote enroll");
  });

  it("says so when the devices' passkeys cannot be read", async () => {
    const w = await world();
    await w.onMac("M-00000a");
    await writeFile(w.files.devices, "{");
    await allRefused(w, "M-00000a", "delete remote-keys.json from Klyro's state folder");
  });

  it("retires an ordinary fact with no passkey anywhere", async () => {
    const w = await world({ mac: false, phone: false });
    const { fact } = await w.store.remember("o/r", "plain", "w1");
    expect((await w.tailscale("postMemoryForget", { repo: "o/r", id: fact.id, reason: "stale" })).text).toBe(`Retired ${fact.id} for o/r.`);
  });

  /** Each way an assertion is not for this request: how it is signed over the challenge issued, or what happens before it is sent. */
  type Bad = (w: World, options: { challenge: string }, issue: (body?: object) => Promise<{ challenge: string }>) => Promise<unknown>;
  const BAD: Readonly<Record<string, Bad>> = {
    late: async (w, options) => {
      const assertion = w.phone.sign(options);
      w.clock.advance(120_001);
      return assertion;
    },
    "for a settings change": async (w) => w.phone.sign(await w.remote.actionOptions({ kind: "settings", change: { kind: "config", key: "inbox.port", value: "6790" } })),
    "for another repo": async (w, _o, issue) => w.phone.sign(await issue({ repo: "o/other" })),
    "by a key of another origin": async (w, options) => {
      const other = await w.enroll("tablet", `https://${HOST}`);
      return other.sign(options);
    },
    "by a key of another origin, naming this one": async (w, options) => (await w.enroll("tablet", `https://${HOST}`)).sign(options, { origin: ORIGIN }),
    "by the Mac's key": async (w, options) => w.mac.sign(options),
    "by the Mac's key, naming this page": async (w, options) => w.mac.sign(options, { origin: ORIGIN }),
    "by a passkey removed since": async (w, options) => {
      await w.enroll("tablet");
      await w.remoteKeys.remove(w.phone.id);
      return w.phone.sign(options);
    },
    "over a challenge of the localhost page": async (w) => w.phone.sign(await w.local.rulingOptions(w.content("M-00000b", "Another"))),
  };

  /** The two requests an assertion comes with, each with the route that issues its challenge. */
  const SIGNED = [
    ["ruling", "postMemoryRulingChallenge", { repo: "o/r", text: "Another" }, "postMemoryRuling"],
    ["retirement", "postMemoryForgetChallenge", { repo: "o/r", id: "M-00000a", reason: "stale" }, "postMemoryForget"],
  ] as const;

  it.each(Object.keys(BAD).flatMap((name) => SIGNED.map(([what, ...routes]) => [what, name, routes] as const)))("refuses a %s whose assertion is %s, and writes nothing", async (_what, name, [challenge, body, route]) => {
    const w = await world();
    await w.onMac("M-00000a");
    // The same ruling in another repo, so that a retirement there gets a challenge too.
    await w.rule(w.local, w.mac, w.content("M-00000a", TEXT, "o/other"));
    const before = await w.saved();
    const issue = (other: object = {}) => w.tailscale(challenge, { ...body, ...other });
    const issued = await issue();
    const assertion = await BAD[name]!(w, issued.options, async (other) => (await issue(other)).options);
    await expect(w.tailscale(route, { ...(issued.ruling ?? issued.retire), assertion })).rejects.toBeInstanceOf(Refusal);
    expect(await w.saved()).toBe(before);
  });

  it("refuses a used assertion, one for other content, and one of the other kind", async () => {
    const w = await world();
    await w.onMac("M-00000a");
    await w.onMac("M-00000b", "Second");
    const refused = async (route: "postMemoryRuling" | "postMemoryForget", body: object, text: string) => {
      const before = await w.saved();
      const asked = w.tailscale(route, body);
      await expect(asked).rejects.toBeInstanceOf(Refusal);
      await expect(asked).rejects.toThrow(text);
      expect(await w.saved()).toBe(before);
    };
    const add = () => w.tailscale("postMemoryRulingChallenge", { repo: "o/r", text: "Third" });
    const retire = () => w.tailscale("postMemoryForgetChallenge", { repo: "o/r", id: "M-00000a", reason: "stale" });
    for (const other of [{ text: "Fourth" }, { id: "M-0000ff" }, { repo: "o/x" }]) {
      const c = await add();
      await refused("postMemoryRuling", { ...c.ruling, ...other, assertion: w.phone.sign(c.options) }, "the signature is for another ruling");
    }
    for (const other of [{ reason: "other" }, { id: "M-00000b" }]) {
      const c = await retire();
      await refused("postMemoryForget", { ...c.retire, ...other, assertion: w.phone.sign(c.options) }, "the signature is for another ruling");
    }
    const [asRuling, asRetire] = [await add(), await retire()];
    await refused("postMemoryForget", { ...asRetire.retire, assertion: w.phone.sign(asRuling.options) }, "issued for a ruling, not a ruling-retire");
    const next = await add();
    await refused("postMemoryRuling", { ...next.ruling, assertion: w.phone.sign(asRetire.options) }, "issued for a ruling-retire, not a ruling");
    await refused("postMemoryForget", { repo: "o/r", id: "M-00000a", reason: "stale" }, "retiring an owner ruling needs your passkey");

    const c = await add();
    const assertion = w.phone.sign(c.options);
    await w.tailscale("postMemoryRuling", { ...c.ruling, assertion });
    await refused("postMemoryRuling", { ...c.ruling, assertion }, "already used");
    const r = await retire();
    const signed = w.phone.sign(r.options);
    await w.tailscale("postMemoryForget", { ...r.retire, assertion: signed });
    await refused("postMemoryForget", { ...r.retire, id: "M-00000b", assertion: signed }, "already used");
  });

  it("takes no assertion over the other page's challenge, on either page", async () => {
    const w = await world();
    const c = w.content("M-00000a");
    await expect(w.remote.verifyRuling(c, w.phone.sign(await w.local.rulingOptions(c)) as never)).rejects.toThrow("not issued here");
    await expect(w.local.verifyRuling(c, w.mac.sign(await w.remote.rulingOptions(c)) as never)).rejects.toThrow("not issued here");
  });

  it("lets either signer retire what the other signed", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.onMac("M-00000b", "Second");
    const here = await w.admin.forgetChallenge("o/r", "M-00000a", "stale", w.local);
    await w.admin.forgetFact("o/r", "M-00000a", "stale", { at: here.retire.at, assertion: w.mac.sign(here.options as { challenge: string }) }, w.local);
    const there = await w.tailscale("postMemoryForgetChallenge", { repo: "o/r", id: "M-00000b", reason: "stale" });
    await w.tailscale("postMemoryForget", { ...there.retire, assertion: w.phone.sign(there.options) });
    expect((await w.facts()).map((f) => f.retired?.signature?.credentialId)).toEqual([w.mac.id, w.phone.id]);
  });
});

describe("a stored ruling a device signed", () => {
  it.each(["EPERM", "EACCES"])("verifies from the two copies alone where the key files fail with %s, as does the Mac's", async (code) => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.onMac("M-00000b", "Second");
    asSession(w, code);
    expect(await w.rulings()).toEqual(["M-00000a", "M-00000b"]);
    await rm(w.files.devicesCopy);
    expect(await w.rulings()).toEqual(["M-00000b"]);
  });

  it("does not count when its credentialId names no known key", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.change("M-00000a", (f) => ({ ...f, ruling: { ...f.ruling!, credentialId: "another" } }));
    expect(await w.rulings()).toEqual([]);
    expect(await w.why("M-00000a")).toBe("signed with another passkey than the registered one");
  });

  it.each([
    ["an enrolled key on another ts.net origin", "phone", `https://${HOST}`],
    ["an enrolled key on localhost", "phone", LOCAL],
    ["the Mac's key on a ts.net origin", "mac", ORIGIN],
  ] as const)("does not count when it was signed by %s", async (_name, who, origin) => {
    const w = await world();
    const key = w[who];
    const c = w.content("M-00000a");
    const options = await (who === "mac" ? w.local : w.remote).rulingOptions(c);
    const nonce = Buffer.from(options.challenge, "base64url").subarray(0, 16).toString("base64url");
    const store = async (assertion: unknown) => w.store.rule(c, { credentialId: key.id, nonce, assertion: assertion as Record<string, unknown> });
    await store(key.sign(options));
    expect(await w.rulings()).toEqual(["M-00000a"]);
    // The same signature but for the page it names.
    await store(key.sign(options, { origin }));
    expect(await w.rulings()).toEqual([]);
    expect(await w.why("M-00000a")).toMatch(/^not signed on the (localhost page|page that passkey was registered on)$/);
  });

  it.each([
    ["text", (f: Fact): Fact => ({ ...f, text: `${f.text}!` })],
    ["id", (f: Fact): Fact => ({ ...f, id: "M-00000f" })],
    ["time", (f: Fact): Fact => ({ ...f, ruling: { ...f.ruling!, at: "2026-12-01T10:00:00.000Z" } })],
  ] as const)("does not count when its fact's %s changed", async (_name, by) => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.change("M-00000a", by);
    expect(await w.rulings()).toEqual([]);
  });

  it("does not count when it was moved to another repo", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    const file = memoryFile(w.stateDir, "o/moved");
    await writeFile(file, JSON.stringify({ version: 1, repo: "o/moved", facts: await w.facts() }));
    expect(await w.cli("recall", "o/moved")).not.toMatch(/^ruling/m);
  });

  it("does not count when the key's publicKey in the file is another key's", async () => {
    const w = await world();
    const tablet = await w.enroll("tablet");
    await w.onPhone("M-00000a");
    const keys = await w.remoteKeys.list();
    const publicKey = keys.find((k) => k.id === tablet.id)?.publicKey ?? "";
    await writeFile(w.files.devices, JSON.stringify({ keys: keys.map((k) => ({ ...k, publicKey })) }));
    expect(await w.rulings()).toEqual([]);
  });

  it.each(["the page", "the command"])("becomes an ordinary fact once %s removes the device's passkey, and others' rulings stay", async (by) => {
    const w = await world();
    const tablet = await w.enroll("tablet");
    await w.onPhone("M-00000a");
    await w.onMac("M-00000b", "Second");
    await w.rule(w.remote, tablet, w.content("M-00000c", "Third"));
    if (by === "the page") await w.admin.removeRemoteKey(w.phone.id);
    else await w.cli("remote", "keys", "remove", w.phone.id);
    expect(await w.rulings()).toEqual(["M-00000b", "M-00000c"]);
    asSession(w);
    expect(await w.rulings()).toEqual(["M-00000b", "M-00000c"]);
    expect(await w.forget("M-00000a")).toBe("Retired M-00000a for o/r.\n");
  });
});

describe("when a key file cannot be read", () => {
  it("counts no device's ruling with no remote-keys.json, even with a copy left", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await rm(w.files.devices);
    expect(await w.present(w.files.devicesCopy)).toBe(true);
    expect(await w.rulings()).toEqual([]);
    expect(await w.forget("M-00000a")).toBe("Retired M-00000a for o/r.\n");
  });

  const valid = { id: "k", publicKey: "AAAA", rpId: HOST, origin: ORIGIN };
  it.each([
    ["missing", undefined],
    ["broken", "{"],
    ["of another version", JSON.stringify({ version: 2, keys: [] })],
    ["with an unknown field", JSON.stringify({ version: 1, keys: [{ ...valid, label: "phone" }] })],
    ["with six keys", JSON.stringify({ version: 1, keys: Array.from({ length: 6 }, (_, i) => ({ ...valid, id: `k${i}` })) })],
    ["with an origin that is not https", JSON.stringify({ version: 1, keys: [{ ...valid, origin: LOCAL }] })],
  ] as const)("keeps a device's ruling from being retired unsigned with the copy %s", async (_name, text) => {
    for (const code of ["EPERM", "EACCES"]) {
      const w = await world();
      await w.onPhone("M-00000a");
      if (text === undefined) await rm(w.files.devicesCopy);
      else await writeFile(w.files.devicesCopy, text);
      asSession(w, code);
      expect(await w.rulings()).toEqual([]);
      expect(await w.why("M-00000a")).toBe(NO_KEY_READ);
      await expect(w.forget("M-00000a")).rejects.toThrow("the owner's key cannot be read");
    }
  });

  it("never uses the copy for a read that fails with EIO", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    fault.read.set(w.files.devices, "EIO");
    expect(await w.rulings()).toEqual([]);
    await expect(w.forget("M-00000a")).rejects.toThrow("the owner's key cannot be read");
  });

  it.each([
    ["remote-keys.json", "devices", "M-00000b", "M-00000a", "delete remote-keys.json from Klyro's state folder in a terminal on Klyro's machine", "klyro passkey remove"],
    ["passkey.json", "mac", "M-00000a", "M-00000b", "remove the passkey in a terminal with klyro passkey remove", "remote-keys.json"],
  ] as const)("with %s broken, only the other file's rulings count, and the page names the file at fault", async (_name, file, counts, lost, names, not) => {
    const w = await world();
    await w.onPhone("M-00000a");
    await w.onMac("M-00000b", "Second");
    await writeFile(w.files[file], "{");
    expect(await w.rulings()).toEqual([counts]);
    expect(await w.why(lost)).toBe(NO_KEY_READ);
    await expect(w.forget(lost)).rejects.toThrow("the owner's key cannot be read");
    await expect(w.forget(counts)).rejects.toThrow("only the owner retires it");
    for (const asked of [w.admin.forgetFact("o/r", lost, "stale", {}, {} as RulingSigner), w.admin.forgetChallenge("o/r", lost, "stale", { rulingReady: async () => {} } as RulingSigner)]) {
      const text = await asked.then(() => "", (e: Error) => e.message);
      expect(text).toContain(names);
      expect(text).not.toContain(not);
      expect(text).not.toContain(w.stateDir);
    }
  });

  it("names both files when neither can be read", async () => {
    const w = await world();
    await w.onPhone("M-00000a");
    await writeFile(w.files.mac, "{");
    await writeFile(w.files.devices, "{");
    const text = await w.admin.forgetFact("o/r", "M-00000a", "stale", {}, {} as RulingSigner).then(() => "", (e: Error) => e.message);
    expect(text).toContain("remove the passkey in a terminal with klyro passkey remove");
    expect(text).toContain("delete remote-keys.json from Klyro's state folder");
    expect(text).toContain("then stop counting");
  });
});

describe("the public copy of the devices' passkeys", () => {
  const asStored = (keys: readonly RemoteKey[]) => ({ version: 1, keys: keys.map(({ id, publicKey, rpId, origin }) => ({ id, publicKey, rpId, origin })) });

  it("is written on enrolling, owner-only and with public fields only, not on signing, and loses a removed key", async () => {
    const w = await world();
    await w.enroll("tablet");
    const keys = await w.remoteKeys.list();
    expect(keys).toHaveLength(2);
    expect(await w.copy()).toEqual(asStored(keys));
    expect((await stat(w.files.devicesCopy)).mode & 0o777).toBe(0o600);
    fault.written.length = 0;
    await w.onPhone("M-00000a");
    expect(fault.written).toContain(w.files.devices);
    expect(fault.written).not.toContain(w.files.devicesCopy);
    fault.written.length = 0;
    await w.remoteKeys.remove(w.phone.id);
    expect(fault.written).toEqual([w.files.devices, w.files.devicesCopy]);
    expect(await w.copy()).toEqual(asStored(keys.slice(1)));
    fault.written.length = 0;
    expect(await w.remoteKeys.remove("no-such-key")).toBeUndefined();
    expect(fault.written).toEqual([]);
  });

  it("does not fail an enrollment when it cannot be written", async () => {
    const w = await world({ phone: false });
    fault.write.set(w.files.devicesCopy, "EACCES");
    const key = await w.enroll("phone");
    expect((await w.remoteKeys.list()).map((k) => k.id)).toEqual([key.id]);
    expect(await w.present(w.files.devicesCopy)).toBe(false);
  });

  const REMOVE: ReadonlyArray<readonly [string, (w: World) => Promise<string[]>]> = [
    ["the page", (w) => w.admin.removeRemoteKey(w.phone.id)],
    ["the command", async (w) => (await w.cli("remote", "keys", "remove", w.phone.id)).trimEnd().split("\n")],
  ];

  it.each(REMOVE)("is deleted when %s removes a key and it cannot be rewritten, and that removal is complete", async (by, remove) => {
    const w = await world();
    await w.enroll("tablet");
    fault.write.set(w.files.devicesCopy, "ENOSPC");
    const lines = await remove(w);
    expect(lines).toEqual([expect.stringMatching(/^Removed phone/), expect.stringMatching(/\(ENOSPC\).*sessions may not count the other devices' rulings until `klyro inbox serve` starts again or a ruling is signed/)]);
    expect(lines.join()).not.toContain(w.stateDir);
    if (by === "the command") expect(w.failed()).toBe(false);
    expect((await w.remoteKeys.list()).map((k) => k.label)).toEqual(["tablet"]);
    expect(await w.present(w.files.devicesCopy)).toBe(false);
  });

  it.each(REMOVE)("says which file to delete when %s removes a key and it can be neither rewritten nor deleted, and still ends the sign-in", async (by, remove) => {
    const w = await world();
    await w.onPhone("M-00000a");
    const { publicKey } = (await w.remoteKeys.list())[0]!;
    await w.identity.addDevice({ kind: "remote-browser", label: "phone", credentialId: w.phone.id, publicKey });
    fault.write.set(w.files.devicesCopy, "EACCES");
    fault.remove.set(w.files.devicesCopy, "EACCES");
    const lines = await remove(w);
    expect(lines).toEqual([
      expect.stringMatching(/^Removed phone/),
      expect.stringMatching(/The passkey is removed.*\(EACCES\).*sessions may still count that device's rulings\. Delete memory\/remote-owner-keys\.json from Klyro's state folder/),
    ]);
    expect(lines.join()).not.toContain(w.stateDir);
    if (by === "the command") expect(w.failed()).toBe(true);
    expect(await w.remoteKeys.list()).toEqual([]);
    expect(await w.identity.devices()).toEqual([]);
    // What the line warns of, and that deleting the file ends it.
    asSession(w);
    expect(await w.rulings()).toEqual(["M-00000a"]);
    fault.remove.clear();
    await rm(w.files.devicesCopy);
    expect(await w.rulings()).toEqual([]);
  });

  it.each(REMOVE)("gives both lines when %s can end neither the copy nor the sign-in", async (by, remove) => {
    const w = await world();
    const { publicKey } = (await w.remoteKeys.list())[0]!;
    await w.identity.addDevice({ kind: "remote-browser", label: "phone", credentialId: w.phone.id, publicKey });
    await writeFile(join(w.stateDir, "identity", "devices.json"), "{");
    fault.write.set(w.files.devicesCopy, "EACCES");
    fault.remove.set(w.files.devicesCopy, "EACCES");
    const lines = await remove(w);
    expect(lines).toEqual([expect.stringMatching(/^Removed phone/), expect.stringContaining("memory/remote-owner-keys.json"), expect.stringContaining("klyro identity reset")]);
    expect(lines.join()).not.toContain(w.stateDir);
    if (by === "the command") expect(w.failed()).toBe(true);
    expect(await w.remoteKeys.list()).toEqual([]);
  });

  it("is synced: rewritten when missing or different, deleted with no key file, left alone when that cannot be read", async () => {
    const w = await world();
    const good = await w.copy();
    expect(await w.remoteKeys.syncOwnerKeys()).toBeUndefined();
    for (const spoil of [() => rm(w.files.devicesCopy), () => writeFile(w.files.devicesCopy, JSON.stringify({ version: 1, keys: [] })), () => writeFile(w.files.devicesCopy, "{")]) {
      await spoil();
      expect(await w.remoteKeys.syncOwnerKeys()).toMatch(/^Rewrote .*remote-owner-keys\.json/);
      expect(await w.copy()).toEqual(good);
    }
    const keys = await readFile(w.files.devices, "utf8");
    await writeFile(w.files.devices, "{");
    await writeFile(w.files.devicesCopy, JSON.stringify({ version: 1, keys: [] }));
    expect(await w.remoteKeys.syncOwnerKeys()).toBeUndefined();
    expect(await w.copy()).toEqual({ version: 1, keys: [] });
    await writeFile(w.files.devices, keys);
    await rm(w.files.devices);
    expect(await w.remoteKeys.syncOwnerKeys()).toMatch(/^Removed .*remote-owner-keys\.json/);
    expect(await w.present(w.files.devicesCopy)).toBe(false);
    expect(await w.remoteKeys.syncOwnerKeys()).toBeUndefined();
  });

  it.each([
    ["the Mac's", "macCopy", "devicesCopy"],
    ["the devices'", "devicesCopy", "macCopy"],
  ] as const)("is synced on a ruling challenge on its own: when %s fails, the other is still written and the challenge answers", async (_name, stuck, other) => {
    const w = await world();
    await rm(w.files.macCopy);
    await rm(w.files.devicesCopy);
    fault.write.set(w.files[stuck], "EACCES");
    const asked = await w.tailscale("postMemoryRulingChallenge", { repo: "o/r", text: TEXT });
    expect(typeof asked.options.challenge).toBe("string");
    expect(await w.present(w.files[other])).toBe(true);
    expect(w.logged).toHaveLength(2);
    expect(w.logged).toEqual(expect.arrayContaining([expect.stringMatching(/could not be checked: EACCES/), expect.stringMatching(/^Rewrote /)]));
  });

  /** A clock on which waiting for a lock lets other work run and uses up no time. */
  const patient = (): Clock & { waits: number } => {
    const clock = {
      waits: 0,
      now: () => Date.UTC(2026, 11, 10),
      sleep: () => {
        clock.waits += 1;
        return new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
    return clock;
  };
  const deferred = () => {
    let resolve = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };

  it.each(["a sync", "an add"])("leaves a removed key out when the removal comes while %s is writing it", async (step) => {
    const w = await world();
    const stored = (await w.remoteKeys.list())[0]!;
    const clock = patient();
    const [first, second] = [0, 1].map(() => new RemoteKeyStore(w.files.devices, clock, w.files.devicesCopy)) as [RemoteKeyStore, RemoteKeyStore];
    if (step === "a sync") await rm(w.files.devicesCopy);
    const [reached, release] = [deferred(), deferred()];
    fault.hold.set(w.files.devicesCopy, async () => {
      fault.hold.clear();
      reached.resolve();
      await release.promise;
    });
    const held = step === "a sync" ? first.syncOwnerKeys() : first.add({ ...stored, id: "tablet-key-1", label: "tablet" });
    await reached.promise;
    const removal = second.remove(stored.id);
    // The removal has to wait for the step that holds the lock.
    await vi.waitFor(() => expect(clock.waits).toBeGreaterThan(1));
    expect((await second.list()).map((k) => k.id)).toContain(stored.id);
    release.resolve();
    await Promise.all([held, removal]);
    const left = await second.list();
    expect(left.map((k) => k.id)).toEqual(step === "a sync" ? [] : ["tablet-key-1"]);
    expect(await w.copy()).toEqual(asStored(left));
  });
});

it("klyro remote keys remove --help names rulings", async () => {
  const w = await world();
  const keys = buildProgram({ env: {}, paths: w.paths, clock: w.clock, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 })
    .commands.find((c) => c.name() === "remote")
    ?.commands.find((c) => c.name() === "keys");
  expect(keys?.commands.find((c) => c.name() === "remove")?.helpInformation().replace(/\s+/g, " ")).toContain("owner rulings it signed become ordinary facts");
});
