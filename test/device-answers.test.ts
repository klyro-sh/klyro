import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import { readStoredDeviceAssertion } from "../src/decisions/device-answers.js";
import { Inbox } from "../src/decisions/inbox.js";
import { type Decision, decisionSchema } from "../src/decisions/model.js";
import { batchList, checkSignedAnswer, noticeSignature, PasskeyStore, SignatureError, Signer } from "../src/decisions/passkey.js";
import { RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { DecisionError, DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { type DeviceKey, DeviceKeyStore, DeviceKeysUnreadableError } from "../src/identity/device-keys.js";
import { IdentityStore, IdentityStoreError } from "../src/identity/store.js";
import { LockTimeoutError } from "../src/lock.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { addKey, APP_ORIGIN, appClient, hold } from "./app-keys.js";
import { STRICT_TRIAGE_MERGE_RULES, type TriageMergeRules } from "../src/config.js";
import { sampleDecision, sampleTriageDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { refusedSignatures, SoftDevice } from "./soft-device.js";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rename: vi.fn(real.rename) };
});

const LOCAL = "http://localhost:6767";
const HOST = "mac.tail1234.ts.net";

/** Time moves only when a test says so; a wait for a lock lets other work run, and moves time only when `waitingCosts`. */
class TestClock implements Clock {
  time = Date.UTC(2026, 11, 25, 12);
  waitingCosts = false;
  private noteWait: () => void = () => undefined;
  readonly waiting = new Promise<void>((resolve) => (this.noteWait = resolve));
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.noteWait();
    if (this.waitingCosts) this.time += ms;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function world(rules: Partial<TriageMergeRules> = {}) {
  const paths = await tempPaths();
  const dir = paths.stateDir;
  const clock = new TestClock();
  const identity = new IdentityStore(dir, clock);
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const remoteKeys = new RemoteKeyStore(join(dir, "remote-keys.json"), clock);
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const { clients, appKeys } = identity;
  const signer = new Signer({ clock, origin: APP_ORIGIN, remoteKeys, passkeys, clients, appKeys });
  const local = new Signer({ clock, origin: LOCAL, passkeys, clients, appKeys });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const inbox = new Inbox({ store, passkeys, remoteKeys, appKeys, registry, triageMergeRules: async () => ({ ...STRICT_TRIAGE_MERGE_RULES, ...rules }), events, blindPick: async () => ({ state: "failed", error: "off" }), url: `${LOCAL}/inbox`, now: () => clock.now() });

  /** The app's client with a registered key, as its phone holds it. */
  const phone = async () => {
    const device = new SoftDevice();
    const { id: client } = await appClient(identity, "passkey-1");
    await addKey(identity, client, { device });
    return { client, device };
  };
  type Phone = Awaited<ReturnType<typeof phone>>;
  const form = (device: SoftDevice, options: { challenge: string }, counter = 2, origin = APP_ORIGIN) => ({
    kind: "device" as const,
    keyId: device.id,
    counter,
    signature: device.sign({ origin, challenge: options.challenge, counter }),
  });
  const risky = async (id: string) => (await inbox.post(sampleDecision({ id, askFirst: "production" }))).decision;
  const trust = async (id: string, n: number) =>
    (await inbox.post(sampleTrustDecision({ id, ticket: `o/r#${n}`, trust: { session: `klyro-worker-o-r-${n}-abcdef`, role: "worker", folder: `/work/${n}`, startedAt: "2026-12-10T11:00:00.000Z" } }), { clerk: true })).decision;
  /** Sends one answer as a route of the app will. */
  const send = (client: string | undefined, id: string, assertion: unknown, { chosen = "disk", note = "" } = {}) =>
    inbox.answer(id, { chosen, note, by: "remote", assertion: assertion as never }, signer, client);
  /** Asks for a challenge, signs it and sends the answer. */
  const answer = async (p: Phone, decision: Decision, counter = 2) => send(p.client, decision.posted.id, form(p.device, await signer.answerOptions(decision, "disk", "", p.client), counter));
  const entries = (decisions: readonly Decision[]) => decisions.map((d) => ({ id: d.posted.id, digest: d.digest }));
  const counterOf = async (p: Phone) => (await appKeys.list()).find((k) => k.client === p.client)?.counter;
  const check = async (decision: Decision) => checkSignedAnswer(decision, passkeys, remoteKeys, appKeys);
  /** The page's own passkey on the Tailscale page. */
  const enroll = async () => {
    const key = new SoftAuthenticator(APP_ORIGIN, HOST);
    await signer.register(key.register(await signer.registrationOptions()) as never);
    return key;
  };
  const verify = async (id: string) => {
    let output = "";
    const program = buildProgram({ env: {}, paths, run: async () => ({ code: 0, stdout: "", stderr: "" }), out: (text) => void (output += text), fail: () => {}, interactive: async () => 0, clock, stdin: async () => "", untilStopped: async () => {} });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "decision", "verify", id]);
    return output;
  };
  return { paths, dir, clock, identity, clients, appKeys, passkeys, remoteKeys, registry, events, signer, local, store, inbox, phone, form, risky, trust, send, answer, entries, counterOf, check, enroll, verify };
}
type World = Awaited<ReturnType<typeof world>>;

/** The answer is refused by a signature check, the decision stays open and the counter where it was. */
async function refused(w: World, p: { client: string; device: SoftDevice }, id: string, sent: Promise<unknown>, why?: RegExp, counter: number | "gone" = 1) {
  const error = await sent.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(SignatureError);
  if (why !== undefined) expect((error as Error).message).toMatch(why);
  expect((error as Error).message).not.toContain(p.device.publicKey);
  const stored = await w.store.get(id);
  expect([stored.status, stored.answer]).toEqual(["open", undefined]);
  expect((await w.counterOf(p)) ?? "gone").toBe(counter);
}

describe("an answer signed with the app's key", () => {
  it("is stored with its scheme, moves the counter, and counts as signed", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const options = await w.signer.answerOptions(decision, "disk", "go", p.client);
    expect(options.allowCredentials).toEqual([]);
    const sent = w.form(p.device, options, 7);
    const [{ view, gateSkipped }, marked] = await noticeSignature(async (signed) => [await w.send(p.client, "deploy", sent, { note: "go" }), signed()] as const);
    expect(marked).toBe(true);
    expect([view.settled, view.signature, gateSkipped]).toEqual([true, { state: "signed" }, false]);
    expect(await w.counterOf(p)).toBe(7);
    const file = JSON.parse(await readFile(join(w.dir, "decisions", "deploy.json"), "utf8"));
    expect(decisionSchema.safeParse(file).success).toBe(true);
    expect(file.answer.signature).toEqual({ credentialId: p.device.id, nonce: expect.stringMatching(/^[\w-]{22}$/), assertion: { scheme: "device-key", counter: 7, signature: sent.signature } });
    expect(await w.check(await w.store.get("deploy"))).toEqual({ state: "signed" });
    expect(await w.verify("deploy")).toContain('SIGNED "disk"');
    expect(await w.verify("deploy")).not.toContain("NOT SIGNED");
    const [event] = await w.events.read(parseTicketRef("o/r#1"));
    expect(event?.detail).toContain("signed with the key of the owner's Klyro app");
    expect(event?.detail).not.toContain("passkey");
    expect(event?.detail).not.toContain(sent.signature);
  });

  it("counts for a pull request of the triage with selfImprovement.requireSignature off, where the app's unsigned one is refused", async () => {
    const w = await world({ requireSignature: false });
    const p = await w.phone();
    const { decision } = await w.inbox.post(sampleTriageDecision(), { clerk: true });
    const { id } = decision.posted;
    expect((await w.passkeys.read())).toBeUndefined();
    await expect(w.send(p.client, id, undefined, { chosen: "merge" })).rejects.toThrow("sign the answer in the app");
    expect((await w.store.get(id)).status).toBe("open");
    const { view, gateSkipped } = await w.send(p.client, id, w.form(p.device, await w.signer.answerOptions(decision, "merge", "", p.client)), { chosen: "merge" });
    expect([view.settled, view.signature, view.signOnPage, gateSkipped]).toEqual([true, { state: "signed" }, true, false]);
  });

  it("answers a trust batch, and each decision counts", async () => {
    const w = await world();
    const p = await w.phone();
    const decisions = [await w.trust("trust-b", 3), await w.trust("trust-a", 2)];
    const options = await w.signer.batchOptions(decisions, "trust", p.client);
    const { views } = await w.inbox.answerBatch({ entries: w.entries(decisions), chosen: "trust", by: "remote", assertion: w.form(p.device, options) }, w.signer, p.client);
    expect(views.map((v) => [v.settled, v.signature])).toEqual([[true, { state: "signed" }], [true, { state: "signed" }]]);
    for (const id of ["trust-a", "trust-b"]) {
      const stored = await w.store.get(id);
      expect(stored.answer?.signature?.assertion).toMatchObject({ scheme: "device-key", counter: 2 });
      expect(stored.answer?.signature?.batch).toEqual(batchList(decisions, "trust"));
      expect(await w.verify(id)).toContain('SIGNED "trust"');
    }
    expect(await w.counterOf(p)).toBe(2);
  });

  it("answers a merge question on a page with no passkey, while the Mac has one", async () => {
    const w = await world();
    const p = await w.phone();
    await w.local.register(new SoftAuthenticator(LOCAL).register(await w.local.registrationOptions()) as never);
    expect(await w.signer.registered()).toBe(false);
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    const { decision } = await w.inbox.post(sampleDecision({ id: "merge-1-x" }));
    await expect(w.inbox.answer("merge-1-x", { chosen: "disk", by: "remote" }, w.signer, p.client)).rejects.toThrow(/sign the answer in the app/);
    await expect(w.inbox.answer("merge-1-x", { chosen: "disk", by: "remote" }, w.signer)).rejects.toThrow(/none is registered/);
    expect((await w.answer(p, decision)).view.signature).toEqual({ state: "signed" });
  });

  it("is told to sign in the app when it comes without a signature", async () => {
    const w = await world();
    const p = await w.phone();
    await w.risky("deploy");
    const error = await w.inbox.answer("deploy", { chosen: "disk", by: "remote" }, w.signer, p.client).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(DecisionError);
    expect((error as Error).message).toMatch(/sign the answer in the app$/);
  });

  it("is stored unsigned when no signature is needed, and uses nothing up", async () => {
    const w = await world();
    const p = await w.phone();
    const { decision } = await w.inbox.post(sampleDecision({ id: "cache" }));
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    expect((await w.send(p.client, "cache", sent)).view.signature).toEqual({ state: "unsigned" });
    expect(await w.counterOf(p)).toBe(1);
    // The challenge is still there for the signer.
    expect(await w.signer.verifyAnswer(decision, "disk", "", sent, p.client)).toMatchObject({ credentialId: p.device.id });
  });
});

describe("the app's signature is refused", () => {
  it("with a counter equal to the stored one or below it", async () => {
    const w = await world();
    const p = await w.phone();
    await w.answer(p, await w.risky("first"), 5);
    const decision = await w.risky("deploy");
    for (const counter of [5, 4, 1]) await refused(w, p, "deploy", w.answer(p, decision, counter), /counter was used/, 5);
    await w.answer(p, decision, 6);
  });

  it("when replayed", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    await w.signer.verifyAnswer(decision, "disk", "", sent, p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /already used/, 2);
    // A new challenge does not make the old signature good, whatever its counter.
    await w.signer.answerOptions(decision, "disk", "", p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /does not verify/, 2);
  });

  it("over another origin, with another key, or malformed, whatever counter it claims", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const ask = () => w.signer.answerOptions(decision, "disk", "", p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", w.form(p.device, await ask(), 900, LOCAL)), /does not verify/);
    await refused(w, p, "deploy", w.send(p.client, "deploy", { ...w.form(new SoftDevice(), await ask(), 900), keyId: p.device.id }), /does not verify/);
    const signed = w.form(p.device, await ask(), 900);
    await refused(w, p, "deploy", w.send(p.client, "deploy", { ...signed, counter: 901 }), /does not verify/);
    const badly = (challenge: string) => refusedSignatures(p.device, { origin: APP_ORIGIN, challenge, counter: 900 });
    for (const why of Object.keys(badly("AAEC"))) {
      // Made over the very challenge it is sent for, so only its form is wrong.
      const signature = badly((await ask()).challenge)[why];
      const reason = signature === "" ? /cannot be read/ : /does not verify/;
      await refused(w, p, "deploy", w.send(p.client, "deploy", { ...signed, signature }), reason).catch((error: unknown) => {
        throw new Error(why, { cause: error });
      });
    }
    // None of them moved the counter, so a low one still counts.
    await w.answer(p, decision, 2);
    expect(await w.counterOf(p)).toBe(2);
  });

  it("in any other form than the exact one, and then uses up no challenge", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const good = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    const { counter: _counter, ...noCounter } = good;
    const forms: unknown[] = [
      null, "x", [], {}, noCounter,
      { ...good, extra: 1 }, { ...good, kind: "passkey" }, { ...good, keyId: good.keyId.toUpperCase() }, { ...good, keyId: good.keyId.slice(1) }, { ...good, keyId: `${good.keyId}\n` },
      { ...good, counter: 0 }, { ...good, counter: 1.5 }, { ...good, counter: "2" }, { ...good, counter: 2 ** 53 },
      { ...good, signature: "" }, { ...good, signature: "A".repeat(201) },
    ];
    for (const sent of forms) await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /cannot be read/);
    await refused(w, p, "deploy", w.send(p.client, "deploy", { ...good, keyId: new SoftDevice().id }), /another key/);
    await w.send(p.client, "deploy", good);
  });

  it("for another option, another note or another batch list than its challenge", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "go", p.client));
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent, { chosen: "none", note: "go" }), /no challenge/);
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent, { note: "stop" }), /no challenge/);
    // Even with a challenge of that other answer's own.
    await w.signer.answerOptions(decision, "none", "go", p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent, { chosen: "none", note: "go" }), /does not verify/);

    const [a, b] = [await w.trust("trust-a", 2), await w.trust("trust-b", 3)];
    const batch = w.form(p.device, await w.signer.batchOptions([a, b], "trust", p.client));
    const send = (decisions: readonly Decision[], chosen: string) => w.inbox.answerBatch({ entries: w.entries(decisions), chosen, by: "remote", assertion: batch }, w.signer, p.client);
    await refused(w, p, "trust-a", send([a], "trust"), /no challenge/);
    await refused(w, p, "trust-a", send([a, b], "stop"), /no challenge/);
    await refused(w, p, "trust-a", w.send(p.client, "trust-a", batch, { chosen: "trust" }), /no challenge/);
    await send([b, a], "trust");
  });

  it("for a decision that changed since its challenge", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const other = { ...decision, digest: "0".repeat(64) };
    const edited = { ...decision, rawPosted: { ...decision.rawPosted, question: "Another?" } };
    for (const changed of [other, edited]) {
      const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
      await refused(w, p, "deploy", w.signer.verifyAnswer(changed, "disk", "", sent, p.client), /changed/);
      // Used up all the same.
      await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /no challenge/);
    }
    const [a, b] = [await w.trust("trust-a", 2), await w.trust("trust-b", 3)];
    for (const changed of [{ ...b, digest: "0".repeat(64) }, { ...b, rawPosted: { ...b.rawPosted, question: "Another?" } }]) {
      const sent = w.form(p.device, await w.signer.batchOptions([a, b], "trust", p.client));
      await refused(w, p, "trust-b", w.signer.verifyBatch([a, changed], "trust", sent, p.client), /changed/);
    }
    await expect(w.inbox.answerBatch({ entries: [{ id: "trust-a", digest: "old" }], chosen: "trust", by: "remote", assertion: {} as never }, w.signer, p.client)).rejects.toThrow(DecisionError);
  });

  it("without a challenge, or with an expired one", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    await refused(w, p, "deploy", w.send(p.client, "deploy", w.form(p.device, { challenge: "AAEC" })), /no challenge/);
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    w.clock.time += 120_000;
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /too long/);
  });

  it("when the key's record has another origin than the page, or the key is gone", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    const good = await readFile(w.appKeys.file, "utf8");
    await writeFile(w.appKeys.file, good.replace(APP_ORIGIN, `https://${HOST}:9443`));
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /no signing key/);
    await expect(w.signer.answerOptions(decision, "disk", "", p.client)).rejects.toThrow(/no signing key/);
    await writeFile(w.appKeys.file, good);
    await w.appKeys.remove(p.device.id);
    await refused(w, p, "deploy", w.send(p.client, "deploy", sent), /no signing key/, "gone");
  });

  it("once the client was revoked, with its key or, after a reset, without", async () => {
    const w = await world();
    const [p, q] = [await w.phone(), await w.phone()];
    const decision = await w.risky("deploy");
    const [one, two] = [w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client)), w.form(q.device, await w.signer.answerOptions(decision, "disk", "", q.client))];
    await w.identity.removeClient(p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", one), /no signing key/, "gone");
    await w.clients.clear();
    await refused(w, q, "deploy", w.send(q.client, "deploy", two), /can no longer sign/);
  });

  it("when its client ends while the counter waits for the lock", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    const release = await hold(w.appKeys.file);
    const answering = refused(w, p, "deploy", w.send(p.client, "deploy", sent), /can no longer sign/);
    await w.clock.waiting;
    await w.clients.removeExactly(p.client);
    await release();
    await answering;
  });
});

describe("one counter", () => {
  it("counts for one of two answers, each with a valid challenge and signature", async () => {
    const w = await world();
    const p = await w.phone();
    const decisions = [await w.risky("one"), await w.risky("two")];
    const results = await Promise.allSettled(decisions.map((d) => w.answer(p, d, 9)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(SignatureError);
    expect((await w.store.list()).map((d) => d.status).sort()).toEqual(["answered", "open"]);
  });

  it("is saved by one of two stores over one file, for exactly the key named", async () => {
    const w = await world();
    const p = await w.phone();
    const [key] = await w.appKeys.list() as [DeviceKey];
    const yes = async () => true;
    const both = await Promise.all([w.appKeys, new DeviceKeyStore(w.appKeys.file, w.clock)].map((s) => s.useCounter(key, 4, yes)));
    expect(both.sort()).toEqual(["saved", "used"]);
    for (const other of [{ ...key, id: new SoftDevice().id }, { ...key, client: "x" }, { ...key, origin: `https://${HOST}` }]) expect(await w.appKeys.useCounter(other, 9, yes)).toBe("no-key");
    expect(await w.appKeys.useCounter(key, 9, async () => false)).toBe("client-ended");
    expect(await w.appKeys.list()).toEqual([{ ...key, counter: 4 }]);
    expect(await w.counterOf(p)).toBe(4);
  });
});

describe("a client and a page", () => {
  it("never use each other's key, challenge or form", async () => {
    const w = await world();
    const [a, b] = [await w.phone(), await w.phone()];
    const decision = await w.risky("deploy");
    const forB = await w.signer.answerOptions(decision, "disk", "", b.client);
    await refused(w, a, "deploy", w.send(a.client, "deploy", w.form(b.device, forB)), /another key/);
    await refused(w, a, "deploy", w.send(a.client, "deploy", w.form(a.device, forB)), /no challenge/);

    const passkey = await w.enroll();
    const page = await w.signer.answerOptions(decision, "disk", "");
    await refused(w, a, "deploy", w.send(a.client, "deploy", passkey.sign(page)), /cannot be read/);
    await refused(w, a, "deploy", w.send(a.client, "deploy", w.form(a.device, page)), /no challenge/);
    await refused(w, b, "deploy", w.send(undefined, "deploy", w.form(b.device, forB)), /cannot be read/);
    await refused(w, b, "deploy", w.send(undefined, "deploy", passkey.sign(forB)), /not issued here/);
    // Neither lost its own challenge to any of this.
    await w.signer.verifyAnswer(decision, "disk", "", passkey.sign(page) as never);
    await w.send(b.client, "deploy", w.form(b.device, forB));
  });

  it("have no app on localhost, nor on a page without the identity stores", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const trust = await w.trust("trust-a", 2);
    const bare = new Signer({ clock: w.clock, origin: APP_ORIGIN, remoteKeys: w.remoteKeys });
    for (const signer of [w.local, bare]) {
      const sent = w.form(p.device, { challenge: "AAEC" });
      for (const call of [
        () => signer.answerOptions(decision, "disk", "", p.client),
        () => signer.batchOptions([trust], "trust", p.client),
        () => signer.verifyAnswer(decision, "disk", "", sent, p.client),
        () => signer.verifyBatch([trust], "trust", sent, p.client),
      ]) {
        await refused(w, p, "deploy", call(), /takes no signature of the Klyro app/);
      }
    }
  });

  it("refuse a passkey's assertion with a scheme, which keeps its challenge", async () => {
    const w = await world();
    const passkey = await w.enroll();
    const decision = await w.risky("deploy");
    const signed = passkey.sign(await w.signer.answerOptions(decision, "disk", ""));
    await expect(w.send(undefined, "deploy", { ...signed, scheme: "device-key" })).rejects.toThrow(SignatureError);
    expect((await w.send(undefined, "deploy", signed)).view.signature).toEqual({ state: "signed" });
    const trust = await w.trust("trust-a", 2);
    const batch = passkey.sign(await w.signer.batchOptions([trust], "trust"));
    const send = (assertion: object) => w.inbox.answerBatch({ entries: w.entries([trust]), chosen: "trust", by: "remote", assertion: assertion as never }, w.signer);
    await expect(send({ ...batch, scheme: "x" })).rejects.toThrow(SignatureError);
    await send(batch);
  });
});

describe("the app's challenge", () => {
  it("is refused to a client that waits, is no app, has no key, signed in elsewhere or is unknown", async () => {
    const w = await world();
    const decision = await w.risky("deploy");
    const trust = await w.trust("trust-a", 2);
    const register = async (redirect: string, origin: string, approve: boolean) => {
      const client = await w.clients.register({ origin, redirectUris: [redirect] });
      if ("retryAfter" in client) throw new Error("no place");
      if (approve) await w.clients.confirm(client, { credentialId: "passkey-1", registered: async () => true, scopes: ["read"] });
      await addKey(w.identity, client.id, { approved: async () => true });
      return client.id;
    };
    const app = "sh.klyro.app:/oauth/callback";
    const cases = {
      waiting: await register(app, APP_ORIGIN, false),
      mcp: await register("http://localhost:1/cb", APP_ORIGIN, true),
      elsewhere: await register(app, `https://${HOST}:9443`, true),
      "no key": (await appClient(w.identity, "passkey-1")).id,
      unknown: "nobody",
      empty: "",
    };
    for (const [why, client] of Object.entries(cases)) {
      await expect(w.signer.answerOptions(decision, "disk", "", client), why).rejects.toThrow(SignatureError);
      await expect(w.signer.batchOptions([trust], "trust", client), why).rejects.toThrow(SignatureError);
    }
  });

  it("gives way to a newer one for the same answer", async () => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const first = await w.signer.answerOptions(decision, "disk", "", p.client);
    await w.signer.answerOptions(decision, "disk", "", p.client);
    await refused(w, p, "deploy", w.send(p.client, "deploy", w.form(p.device, first)), /does not verify/);
    await w.answer(p, decision);
  });

  it("is one of at most 8 per client, and pushes out none of another's or the page's", async () => {
    const w = await world();
    const [p, q] = [await w.phone(), await w.phone()];
    const passkey = await w.enroll();
    const decision = await w.risky("deploy");
    const page = await w.signer.answerOptions(decision, "disk", "");
    const other = await w.signer.answerOptions(decision, "disk", "", q.client);
    const asked = [];
    for (let i = 0; i < 40; i++) asked.push(await w.signer.answerOptions(decision, "disk", `note ${i}`, p.client));
    let counter = 2;
    for (const [i, options] of asked.entries()) {
      const verified = w.signer.verifyAnswer(decision, "disk", `note ${i}`, w.form(p.device, options, counter++), p.client);
      if (i < 32) await expect(verified, `note ${i}`).rejects.toThrow(/no challenge/);
      else await verified;
    }
    await w.signer.verifyAnswer(decision, "disk", "", passkey.sign(page) as never);
    await w.signer.verifyAnswer(decision, "disk", "", w.form(q.device, other), q.client);
  });
});

describe("a file that fails while the app's answer is checked", () => {
  it.each<[string, (w: World) => Promise<unknown>, abstract new (...args: never[]) => Error]>([
    ["a damaged keys file", (w) => writeFile(w.appKeys.file, "{"), DeviceKeysUnreadableError],
    ["a clients file that cannot be read", (w) => writeFile(w.clients.file, "{"), IdentityStoreError],
    ["a held lock", (w) => ((w.clock.waitingCosts = true), hold(w.appKeys.file)), LockTimeoutError],
    ["a failed write", async () => vi.mocked(rename).mockRejectedValueOnce(new Error("disk full")), Error],
  ])("%s refuses it, and not as a wrong signature", async (_why, fail, kind) => {
    const w = await world();
    const p = await w.phone();
    const decision = await w.risky("deploy");
    const sent = w.form(p.device, await w.signer.answerOptions(decision, "disk", "", p.client));
    const before = await readFile(w.appKeys.file, "utf8");
    await fail(w);
    const error = await w.send(p.client, "deploy", sent).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(kind);
    expect(error).not.toBeInstanceOf(SignatureError);
    expect((await w.store.get("deploy")).status).toBe("open");
    if (kind !== DeviceKeysUnreadableError) expect(await readFile(w.appKeys.file, "utf8")).toBe(before);
  });
});

describe("a stored answer of the app", () => {
  async function stored() {
    const w = await world();
    const p = await w.phone();
    const options = await w.signer.answerOptions(await w.risky("deploy"), "disk", "go", p.client);
    await w.send(p.client, "deploy", w.form(p.device, options), { note: "go" });
    return { ...w, p, options, decision: await w.store.get("deploy") };
  }
  type Change = (answer: NonNullable<Decision["answer"]>, signature: NonNullable<NonNullable<Decision["answer"]>["signature"]>) => object;
  const changed = (decision: Decision, change: Change): Decision => {
    const answer = decision.answer!;
    return { ...decision, answer: { ...answer, ...change(answer, answer.signature!) } } as Decision;
  };

  it("is invalid once anything in it was changed", async () => {
    const w = await stored();
    const assertion = (change: object): Change => (_a, s) => ({ signature: { ...s, assertion: { ...s.assertion, ...change } } });
    const changes: Record<string, Change> = {
      option: () => ({ chosen: "none" }),
      note: () => ({ note: "stop" }),
      nonce: (_a, s) => ({ signature: { ...s, nonce: Buffer.alloc(16).toString("base64url") } }),
      "key id": (_a, s) => ({ signature: { ...s, credentialId: new SoftDevice().id } }),
      counter: assertion({ counter: 3 }),
      "counter 0": assertion({ counter: 0 }),
      "a signature over other bytes": assertion({ signature: w.p.device.sign({ origin: APP_ORIGIN, challenge: w.options.challenge, counter: 3 }) }),
      "a malformed signature": assertion({ signature: "AAEC" }),
      "an extra field": assertion({ extra: 1 }),
      "another scheme": assertion({ scheme: "other" }),
      "no scheme": (_a, s) => ({ signature: { ...s, assertion: { counter: s.assertion.counter, signature: s.assertion.signature } } }),
      "a batch it was not": (_a, s) => ({ signature: { ...s, batch: batchList([w.decision], "disk") } }),
    };
    expect(await w.check(changed(w.decision, () => ({})))).toEqual({ state: "signed" });
    for (const [what, change] of Object.entries(changes)) expect((await w.check(changed(w.decision, change))).state, what).toBe("invalid");
    expect((await w.check({ ...w.decision, digest: "0".repeat(64) })).state).toBe("invalid");
    // Another passkey's presence changes nothing for a text that is not the app's scheme.
    await w.enroll();
    expect((await w.check(changed(w.decision, changes["no scheme"]!))).state).toBe("invalid");
    expect(readStoredDeviceAssertion({ counter: 2, signature: "x" })).toBeUndefined();
  });

  it("is invalid when its batch list was changed", async () => {
    const w = await world();
    const p = await w.phone();
    const decisions = [await w.trust("trust-a", 2), await w.trust("trust-b", 3)];
    const options = await w.signer.batchOptions(decisions, "trust", p.client);
    await w.inbox.answerBatch({ entries: w.entries(decisions), chosen: "trust", by: "remote", assertion: w.form(p.device, options) }, w.signer, p.client);
    const decision = await w.store.get("trust-a");
    const list = decision.answer!.signature!.batch!;
    const lists = [[list[0]!], [list[1]!], [list[1]!, list[0]!], [list[0]!, { ...list[1]!, digest: "0" }], undefined];
    for (const batch of lists) expect((await w.check(changed(decision, (_a, s) => ({ signature: { ...s, batch } })))).state, JSON.stringify(batch)).toBe("invalid");
    expect((await w.check(changed(decision, () => ({ note: "x" })))).state).toBe("invalid");
  });

  it("still counts without its client and after later answers, and not without its key", async () => {
    const w = await stored();
    await w.answer(w.p, await w.risky("later"), 50);
    await w.clients.clear();
    expect(await w.check(w.decision)).toEqual({ state: "signed" });
    await w.appKeys.remove(w.p.device.id);
    const gone = await w.check(w.decision);
    expect(gone).toEqual({ state: "invalid", why: "signed with a signing key of the app that is not registered" });
    expect(await w.verify("deploy")).toContain("NOT SIGNED");
  });

  it("is invalid while the keys file is damaged, with no path, and a passkey's answer beside it still counts", async () => {
    const w = await stored();
    const passkey = await w.enroll();
    const other = await w.risky("by-passkey");
    await w.send(undefined, "by-passkey", passkey.sign(await w.signer.answerOptions(other, "disk", "")));
    await writeFile(w.appKeys.file, "{");
    expect(await w.check(w.decision)).toEqual({ state: "invalid", why: "the app's signing keys could not be read" });
    const views = await w.inbox.viewsOf(await w.store.list());
    expect(Object.fromEntries(views.map((v) => [v.decision.posted.id, v.signature.state]))).toEqual({ deploy: "invalid", "by-passkey": "signed" });
    await rm(w.appKeys.file);
    expect((await w.check(w.decision)).state).toBe("invalid");
  });
});

describe("what the app's key never signs", () => {
  it("is an action, an owner ruling, a role's prompt, a client's approval or a sign-in", async () => {
    const w = await world();
    const p = await w.phone();
    const passkey = await w.enroll();
    const mac = new SoftAuthenticator(LOCAL);
    await w.local.register(mac.register(await w.local.registrationOptions()) as never);
    const approval = { clientId: "c", redirectUris: ["http://localhost/cb"], resource: "r", query: "q", scopes: ["read"] };
    const ruling = { repo: "o/r", id: "M-1", text: "t", at: "2026-12-25T12:00:00.000Z" };
    const retire = { repo: "o/r", id: "M-1", reason: "t", at: "2026-12-25T12:00:00.000Z" };
    const action = { kind: "away", on: true } as const;
    const refuse = async (signer: Signer, options: { challenge: string }, verify: (assertion: never) => Promise<unknown>) =>
      expect(verify(w.form(p.device, options, 2, signer.origin) as never)).rejects.toThrow(SignatureError);
    for (const s of [w.signer, w.local]) {
      await refuse(s, await s.actionOptions(action), (a) => s.verifyAction(action, a));
      await refuse(s, await s.rulingOptions(ruling), (a) => s.verifyRuling(ruling, a));
      await refuse(s, await s.rulingRetireOptions(retire), (a) => s.verifyRulingRetire(retire, a));
      await refuse(s, await s.clientApprovalOptions(approval), (a) => s.verifyClientApproval(approval, a));
      await refuse(s, await s.signInOptions(), (a) => s.verifySignIn(a));
    }
    await refuse(w.local, await w.local.promptOptions("worker", "x"), (a) => w.local.verifyPrompt("worker", "x", a));
    expect(await w.counterOf(p)).toBe(1);
    expect(passkey.counter).toBe(0);
  });
});
