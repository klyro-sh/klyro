import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import { EventBus } from "../src/events/bus.js";
import { repoTrustDecisionId, repoTrustQuestion } from "../src/pipeline/repo-trust.js";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { BATCH_MAX, type Decision, decisionSchema, digestOf, isMergeQuestion, needsSignature, postProblems } from "../src/decisions/model.js";
import { actionChallenge, answerChallenge, batchList, checkSignedAnswer, PasskeyStore, rulingChallenge, rulingRetireChallenge, SignatureError, Signer } from "../src/decisions/passkey.js";
import { trustQuestion } from "../src/pipeline/trust.js";
import { DEFAULT_RUNTIME_SCREEN } from "../src/runtimes/default-screen.js";
import { DecisionStore } from "../src/decisions/store.js";
import { ONE_SHOT_TIMEOUT_MS } from "../src/decisions/blind.js";
import { Inbox } from "../src/decisions/inbox.js";
import { trackRegistry } from "../src/context.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { IdentityStore } from "../src/identity/store.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { addKey, appWithKey, commandsIn, DAMAGED, HELD, hold } from "./app-keys.js";

/** Makes the nth write of a decision file fail with "disk full", once armed. */
const disk = vi.hoisted(() => ({ failOn: 0, writes: 0 }));
vi.mock("../src/fsutil.js", async (importOriginal) => (await import("./disk-fault.js")).failingDecisionWrites(disk, importOriginal));


async function world() {
  const dir = await tempDir();
  const clock = new FakeClock();
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock, waitForChange: async (_d, ms) => clock.sleep(ms) });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  return { dir, clock, store, passkeys, signer };
}

describe("DecisionStore", () => {
  it("posts, repeats the same post as a no-op, and refuses other content under the same id", async () => {
    const { store } = await world();
    const first = await store.post(sampleDecision({ id: "cache" }));
    expect(first.created).toBe(true);
    expect(first.decision.status).toBe("open");
    expect((await store.post(sampleDecision({ id: "cache" }))).created).toBe(false);
    await expect(store.post(sampleDecision({ id: "cache", question: "Other?" }))).rejects.toThrow(/already posted with other content/);
  });

  it("records the digest of a text with commands and links as it was posted", async () => {
    const { store } = await world();
    const why = "Run:\n1. `a  b`\n- `c`\n\nsee o/r#1 and https://github.com/o/r/issues/1 \u202e";
    const options = [
      { id: "disk", label: "Cache on disk", effect: "Works offline", example: "klyro track show works on a plane" },
      { id: "none", label: "No cache", effect: "Always fresh", example: "Every command calls GitHub" },
    ];
    const { decision } = await store.post(sampleDecision({ id: "formatted", why, options }));
    expect(decision.posted.why).toBe(why);
    // Pinned: another value would end every signature over such a text.
    expect(decision.digest).toBe("f11dfd86cc76682c7b0ef74f77654de0d113c028dca6fc5e02bca82a51e1a799");
  });

  it("lists every problem with an incomplete decision", async () => {
    const { store } = await world();
    await expect(
      store.post(sampleDecision({ evidence: [], recommended: "zip", options: [{ id: "a", label: "Option A", effect: "x", example: "y" }] })),
    ).rejects.toThrow(/evidence[\s\S]*options[\s\S]*Option A[\s\S]*recommended: must be one of/);
  });

  it("continues a withdrawn id as id-2", async () => {
    const { store } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    await store.withdraw("cache", "the brief changed");
    const again = await store.post(sampleDecision({ id: "cache" }));
    expect(again.decision.posted.id).toBe("cache-2");
    expect((await store.latest("cache"))?.posted.id).toBe("cache-2");
  });

  it("lets an answer change until it is acted on, then freezes it", async () => {
    const { store } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    await store.answer("cache", { chosen: "none", by: "page" });
    await store.answer("cache", { chosen: "disk", note: " go ", by: "page" });
    await expect(store.acted("cache", "none")).rejects.toThrow(/now answered "disk"/);
    const acted = await store.acted("cache", "disk");
    expect(acted.answer).toMatchObject({ chosen: "disk", note: "go" });
    await expect(store.answer("cache", { chosen: "none", by: "page" })).rejects.toThrow(/already acted on/);
    await expect(store.withdraw("cache", "x")).rejects.toThrow(/already acted on/);
  });

  it("refuses an answer to a withdrawn or changed decision, or an option it does not have", async () => {
    const { store } = await world();
    const { decision } = await store.post(sampleDecision({ id: "cache" }));
    await expect(store.answer("cache", { chosen: "zip", by: "page" })).rejects.toThrow(/no option "zip"/);
    await expect(store.answer("cache", { chosen: "disk", by: "page", digest: "old" })).rejects.toThrow(/changed since you read it/);
    await store.answer("cache", { chosen: "disk", by: "page", digest: decision.digest });
    await store.post(sampleDecision({ id: "other" }));
    await store.withdraw("other", "not needed");
    await expect(store.answer("other", { chosen: "disk", by: "page" })).rejects.toThrow(/was withdrawn/);
  });

  it("waits until the decision is answered, or the time is up", async () => {
    const { store, clock } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    const timedOut = await store.wait("cache", 60_000);
    expect(timedOut.status).toBe("open");
    expect(clock.now()).toBeGreaterThanOrEqual(60_000);

    // A waiter that returns only when the test says the folder changed.
    let changed: () => void = () => {};
    let waits = 0;
    const watched = new DecisionStore({
      dir: join(dirname(store["deps"].dir), "decisions"),
      clock,
      waitForChange: () =>
        new Promise<void>((resolve) => {
          waits += 1;
          changed = resolve;
        }),
    });
    const waiting = watched.wait("cache", 60 * 60_000);
    await expect.poll(() => waits).toBe(1);
    await store.answer("cache", { chosen: "disk", by: "cli" });
    changed();
    expect((await waiting).status).toBe("answered");
    expect(waits).toBe(1);
  });

  it("refuses ids that could leave the decisions folder", async () => {
    const { store } = await world();
    await expect(store.get("../passkey")).rejects.toThrow(/not a decision id/);
  });
});

describe("blind pick in the inbox", () => {
  it("runs once for the post that created the decision, and shows a cut-off pick as failed", async () => {
    const { store, passkeys, clock, dir } = await world();
    let picks = 0;
    const inbox = new Inbox({
      store,
      passkeys,
      registry: new TrackRegistry(join(dir, "tracks.json")),
      events: { append: async () => {} } as never,
      blindPick: async () => {
        picks += 1;
        return { state: "done", picked: "none", reason: "r" };
      },
      url: "u",
      now: () => clock.now(),
    });
    await inbox.post(sampleDecision({ id: "a", important: true }));
    await inbox.post(sampleDecision({ id: "a", important: true }));
    expect(picks).toBe(1);

    await store.post(sampleDecision({ id: "b", important: true }));
    expect((await inbox.view("b")).decision.blindPick).toEqual({ state: "pending" });
    clock.advance(ONE_SHOT_TIMEOUT_MS + 61_000);
    expect((await inbox.view("b")).decision.blindPick).toMatchObject({ state: "failed" });
  });
});

describe("passkey signing", () => {
  async function registered() {
    const w = await world();
    const key = new SoftAuthenticator();
    await w.signer.register(key.register(await w.signer.registrationOptions()) as never);
    return { ...w, key };
  }

  async function signedAnswer(w: Awaited<ReturnType<typeof registered>>, decision: Decision, chosen: string, note = "") {
    const options = await w.signer.answerOptions(decision, chosen, note);
    return w.signer.verifyAnswer(decision, chosen, note, w.key.sign(options) as never);
  }

  it("registers one passkey and refuses a second", async () => {
    const w = await registered();
    expect(await w.signer.registered()).toBe(true);
    await expect(w.signer.registrationOptions()).rejects.toThrow(/already registered/);
  });

  const TAILNET = "mac.tail1234.ts.net";
  /** A device's signer on the Tailscale page, with a key store of its own. */
  function remoteSigner(w: Awaited<ReturnType<typeof world>>) {
    const remoteKeys = new RemoteKeyStore(join(w.dir, "remote-keys.json"), w.clock);
    return new Signer({ remoteKeys, passkeys: w.passkeys, clock: w.clock, origin: `https://${TAILNET}:8443` });
  }

  it("offers the inventory's passkey algorithms, in its order, for a first passkey, a replacement and a device", async () => {
    const w = await world();
    const first = await w.signer.registrationOptions();
    await w.signer.register(new SoftAuthenticator().register(first) as never);
    for (const options of [first, await w.signer.replaceOptions(), await remoteSigner(w).registrationOptions()]) {
      expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-48, -8, -7, -257]);
    }
  });

  it.each(["localhost", TAILNET])("registers an ML-DSA-44 passkey on %s and takes its signature, but not one with a byte changed", async (rpId) => {
    const w = await world();
    const local = rpId === "localhost";
    const signer = local ? w.signer : remoteSigner(w);
    const key = new SoftAuthenticator(local ? "http://localhost:6767" : `https://${TAILNET}:8443`, rpId, "ML-DSA-44");
    await signer.register(key.register(await signer.registrationOptions()) as never);
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));

    const changed = key.sign(await signer.answerOptions(decision, "disk", ""));
    const bytes = Buffer.from(changed.response.signature, "base64url");
    expect(bytes).toHaveLength(2420);
    bytes[100] = (bytes[100] ?? 0) ^ 1;
    changed.response.signature = bytes.toString("base64url");
    await expect(signer.verifyAnswer(decision, "disk", "", changed as never)).rejects.toThrow(/does not verify/);

    const signature = await signer.verifyAnswer(decision, "disk", "", key.sign(await signer.answerOptions(decision, "disk", "")) as never);
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    if (local) expect(await checkSignedAnswer(answered, w.passkeys)).toEqual({ state: "signed" });
  });

  it("refuses a passkey whose algorithm is outside the inventory", async () => {
    const w = await world();
    const registration = new SoftAuthenticator().register(await w.signer.registrationOptions());
    // Relabel the COSE key's alg from ES256 (-7) to ES384 (-35): CBOR map {1: 2, 3: -7} becomes {1: 2, 3: -35}.
    const att = Buffer.from(registration.response.attestationObject, "base64url");
    // authData is the attestation object's last field, a byte string with a one-byte length (0x58 n).
    const head = att.findIndex((b, i) => b === 0x58 && att[i + 1] === att.length - i - 2);
    const authData = att.subarray(head + 2);
    const es256 = Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26]);
    const at = authData.indexOf(es256);
    expect(head).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(0);
    const relabelled = Buffer.concat([authData.subarray(0, at), Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x38, 0x22]), authData.subarray(at + es256.length)]);
    registration.response.attestationObject = Buffer.concat([att.subarray(0, head), Buffer.from([0x58, relabelled.length]), relabelled]).toString("base64url");
    await expect(w.signer.register(registration as never)).rejects.toThrow(/not registered: Unexpected public key alg "-35"/);
    expect(await w.signer.registered()).toBe(false);
  });

  it("signs an answer that still verifies later from the files alone", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk", "ship it");
    const answered = await w.store.answer("merge-x", { chosen: "disk", note: "ship it", by: "page", signature });
    expect(await checkSignedAnswer(answered, w.passkeys)).toEqual({ state: "signed" });
  });

  it("stops verifying once the answer or the question changed after signing", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk");
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    const swapped: Decision = { ...answered, answer: { ...answered.answer!, chosen: "none" } };
    expect(await checkSignedAnswer(swapped, w.passkeys)).toMatchObject({ state: "invalid" });
    const posted = { ...answered.posted, question: "Something else?" };
    const edited: Decision = { ...answered, posted, digest: digestOf(posted) };
    expect(await checkSignedAnswer(edited, w.passkeys)).toMatchObject({ state: "invalid" });
  });

  it("refuses a reused challenge, another answer, a changed decision, another origin and a skipped Touch ID", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const options = await w.signer.answerOptions(decision, "disk", "");
    const assertion = w.key.sign(options);
    await expect(w.signer.verifyAnswer(decision, "none", "", assertion as never)).rejects.toThrow(/for another answer/);
    // The failed attempt used the challenge up.
    await expect(w.signer.verifyAnswer(decision, "disk", "", assertion as never)).rejects.toThrow(/not issued here, or was already used/);

    const again = await w.signer.answerOptions(decision, "disk", "");
    const posted = { ...decision.posted, why: "changed" };
    await expect(w.signer.verifyAnswer({ ...decision, posted, digest: digestOf(posted) }, "disk", "", w.key.sign(again) as never)).rejects.toThrow(
      /changed while you were signing/,
    );

    const other = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(other, { origin: "http://evil.example" }) as never)).rejects.toThrow(
      /does not verify/,
    );

    w.key.userVerified = false;
    const noTouch = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(noTouch) as never)).rejects.toThrow(/does not verify/);
  });

  it("refuses an expired challenge and a cloned key whose counter went back", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const late = await w.signer.answerOptions(decision, "disk", "");
    await w.clock.sleep(121_000);
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(late) as never)).rejects.toThrow(/took too long/);

    await signedAnswer(w, decision, "disk");
    w.key.counter = 0;
    const replay = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(replay) as never)).rejects.toThrow(/does not verify/);
  });

  it("treats an unsigned answer as unsigned, and one signed by a replaced key as invalid", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk");
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    expect(await checkSignedAnswer({ ...answered, answer: { ...answered.answer!, signature: undefined } as never }, w.passkeys)).toEqual({
      state: "unsigned",
    });
    const file = join(w.dir, "passkey.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, id: "another" }));
    expect(await checkSignedAnswer(answered, w.passkeys)).toMatchObject({ state: "invalid", why: /another passkey/ });
  });
});

describe("trust-folder decisions", () => {
  async function registered() {
    const w = await world();
    const key = new SoftAuthenticator();
    await w.signer.register(key.register(await w.signer.registrationOptions()) as never);
    return { ...w, key };
  }

  async function signed(w: Awaited<ReturnType<typeof registered>>, decision: Decision, chosen: string) {
    const options = await w.signer.answerOptions(decision, chosen, "");
    const signature = await w.signer.verifyAnswer(decision, chosen, "", w.key.sign(options) as never);
    return w.store.answer(decision.posted.id, { chosen, by: "page", signature });
  }

  it("always needs a signature, whatever the track's switch says; other kinds keep the switch", () => {
    const trust = { posted: { askFirst: "trust-folder" } } as unknown as Decision;
    const merge = { posted: { askFirst: "merge" } } as unknown as Decision;
    expect(needsSignature(trust, false)).toBe(true);
    expect(needsSignature(trust, true)).toBe(true);
    expect(needsSignature(merge, false)).toBe(false);
    expect(needsSignature(merge, true)).toBe(true);
    // A standing folder-trust approval is loosen-access, yet signed whatever the switch says.
    const repoTrust = { posted: { askFirst: "loosen-access", repoTrust: { repo: "o/r", expiresAt: "2026-01-31T00:00:00.000Z" } } } as unknown as Decision;
    expect(needsSignature(repoTrust, false)).toBe(true);
    expect(needsSignature({ posted: { askFirst: "loosen-access" } } as unknown as Decision, false)).toBe(false);
    // The clerk's held-finding question posts an accept from the owner's login: signed whatever the switch says.
    const held = { posted: { id: "finding-abc-0123456789", session: "clerk", kind: "approval", askFirst: "merge" } } as unknown as Decision;
    expect(needsSignature(held, false)).toBe(true);
    expect(needsSignature({ posted: { ...held.posted, session: "klyro-worker-o-r-2" } } as unknown as Decision, false)).toBe(false);
  });

  it("accepts a complete trust decision and refuses each broken one", () => {
    expect(postProblems(sampleTrustDecision())).toEqual([]);
    const { trust, ...withoutTrust } = sampleTrustDecision() as unknown as Record<string, unknown> & { trust: Record<string, unknown> };
    expect(postProblems({ ...sampleDecision(), trust })).toContainEqual(expect.stringMatching(/^trust: trust is given exactly when/));
    expect(postProblems(withoutTrust)).toEqual([expect.stringMatching(/^trust: trust is given exactly when/)]);
    expect(postProblems(sampleTrustDecision({ session: "klyro-manager-o-r-1" }))).toEqual([expect.stringMatching(/^session: .*posted by "clerk"/)]);
    expect(postProblems(sampleTrustDecision({ id: "w-1" }))).toEqual([expect.stringMatching(/^id: .*starts with "trust-"/)]);
    expect(postProblems(sampleTrustDecision({ id: undefined }))).toEqual([expect.stringMatching(/^id: .*starts with "trust-"/)]);
    expect(postProblems(sampleTrustDecision({ trust: { ...trust, folder: "work/o" } }))).toEqual([expect.stringMatching(/^trust\.folder: must be an absolute path/)]);
    expect(postProblems(sampleTrustDecision({ trust: { ...trust, extra: 1 } }))).not.toEqual([]);
  });

  it("is posted only with the clerk's option", async () => {
    const w = await world();
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      registry: { list: async () => [] },
      events: { append: async () => [] as never, read: async () => [] },
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    await expect(inbox.post(sampleTrustDecision())).rejects.toThrow(/only Klyro's clerk/);
    await expect(inbox.post({ ...sampleDecision(), askFirst: "trust-folder" })).rejects.toThrow(/only Klyro's clerk/);
    await expect(w.store.get("trust-w-1")).rejects.toThrow(/no decision/);
    const { decision, created } = await inbox.post(sampleTrustDecision(), { clerk: true });
    expect(created).toBe(true);
    expect(decision.posted.trust?.folder).toBe("/work/o/r/2");
  });

  it("reads the tracks once for the views of several decisions, and not at all for none", async () => {
    const w = await world();
    let reads = 0;
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      registry: { list: async () => { reads += 1; return []; } },
      events: { append: async () => [] as never, read: async () => [] },
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    const decisions = [];
    for (const id of ["a", "b", "c"]) decisions.push((await w.store.post(sampleDecision({ id, askFirst: "production" }))).decision);
    expect((await inbox.viewsOf(decisions)).map((v) => v.needsSignature)).toEqual([true, true, true]);
    expect(reads).toBe(1);
    expect(await inbox.viewsOf([])).toEqual([]);
    expect(reads).toBe(1);
  });

  it("posts as the clerk only with the clerk's option, whatever the id, and leaves merge- to sessions", async () => {
    const w = await world();
    const blindPick = vi.fn(async () => ({ state: "failed" as const, error: "off" }));
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      registry: { list: async () => [] },
      events: { append: async () => [] as never, read: async () => [] },
      blindPick,
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    const noId = sampleDecision({ important: true });
    for (const session of ["clerk", " clerk ", "Clerk"]) {
      for (const post of [{ ...noId, id: "merge-1-x" }, { ...noId, id: "other" }, noId]) {
        await expect(inbox.post({ ...post, session }), `${session} ${JSON.stringify("id" in post)}`).rejects.toThrow('only Klyro\'s clerk posts as "clerk"');
      }
    }
    expect(await w.store.list()).toEqual([]);
    expect(blindPick).not.toHaveBeenCalled();
    expect((await inbox.post({ ...noId, id: "merge-1-x", session: "clerk" }, { clerk: true })).created).toBe(true);
    expect((await inbox.post({ ...noId, id: "merge-2-x" })).decision.posted.id).toBe("merge-2-x");
  });

  it("posts a decision whose id starts with accept- only with the clerk's option, in any case", async () => {
    const w = await world();
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      registry: { list: async () => [] },
      events: { append: async () => [] as never, read: async () => [] },
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    for (const id of ["accept-1-x", "Accept-1-x"]) {
      await expect(inbox.post({ ...sampleDecision(), id })).rejects.toThrow("only Klyro's clerk asks the owner to accept a result");
    }
    await expect(w.store.get("accept-1-x")).rejects.toThrow(/no decision/);
    const { decision, created } = await inbox.post({ ...sampleDecision(), id: "accept-1-x" }, { clerk: true });
    expect(created).toBe(true);
    expect((await w.store.get("accept-1-x")).posted.id).toBe(decision.posted.id);
    // Another id is posted as before.
    expect((await inbox.post({ ...sampleDecision(), id: "accepted-1" })).created).toBe(true);
    // A held-finding question is the clerk's too.
    await expect(inbox.post({ ...sampleDecision(), id: "finding-x-0123456789" })).rejects.toThrow('a session cannot post a decision whose id starts with "finding-"');
    expect((await inbox.post({ ...sampleDecision(), id: "finding-x-0123456789" }, { clerk: true })).created).toBe(true);
    // And so is the question to close a finished track, in any case.
    await expect(inbox.post({ ...sampleDecision(), id: "close-track-1-x" })).rejects.toThrow('a session cannot post a decision whose id starts with "close-track-"');
    await expect(inbox.post({ ...sampleDecision(), id: "Close-Track-1-x" })).rejects.toThrow('starts with "close-track-"');
    expect((await inbox.post({ ...sampleDecision(), id: "close-track-1-x" }, { clerk: true })).created).toBe(true);
    // And the question about a changed section, whose answer is always signed.
    await expect(inbox.post({ ...sampleDecision(), id: "approve-section-x" })).rejects.toThrow('a session cannot post a decision whose id starts with "approve-section-"');
    await expect(inbox.post({ ...sampleDecision(), id: "Approve-Section-x" })).rejects.toThrow('starts with "approve-section-"');
    const { decision: section } = await inbox.post(sampleDecision({ id: "approve-section-x", session: "clerk", kind: "approval", askFirst: undefined }), { clerk: true });
    expect(needsSignature(section, false)).toBe(true);
  });

  it("stops counting as signed when the file is edited after signing, for every kind", async () => {
    const w = await registered();
    const file = (id: string) => join(w.dir, "decisions", `${id}.json`);
    const { decision } = await w.store.post(sampleTrustDecision());
    await signed(w, decision, "trust");
    expect(await checkSignedAnswer(await w.store.get("trust-w-1"), w.passkeys)).toEqual({ state: "signed" });
    const original = JSON.parse(await readFile(file("trust-w-1"), "utf8"));
    for (const change of [{ folder: "/elsewhere" }, { session: "klyro-worker-other" }, { startedAt: "2026-12-10T11:30:00.000Z" }]) {
      await writeFile(file("trust-w-1"), JSON.stringify({ ...original, posted: { ...original.posted, trust: { ...original.posted.trust, ...change } } }));
      expect(await checkSignedAnswer(await w.store.get("trust-w-1"), w.passkeys)).toEqual({ state: "invalid", why: "the decision changed after signing" });
    }

    const merge = (await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }))).decision;
    await signed(w, merge, "disk");
    expect(await checkSignedAnswer(await w.store.get("merge-x"), w.passkeys)).toEqual({ state: "signed" });
    const text = JSON.parse(await readFile(file("merge-x"), "utf8"));
    await writeFile(file("merge-x"), JSON.stringify({ ...text, posted: { ...text.posted, question: "Ship something else?" } }));
    const edited = await w.store.get("merge-x");
    expect(await checkSignedAnswer(edited, w.passkeys)).toEqual({ state: "invalid", why: "the decision changed after signing" });
    // Nor can such a decision be signed again.
    await expect(w.signer.answerOptions(edited, "disk", "")).rejects.toThrow(/changed after signing/);
  });

  it("refuses to verify an answer whose challenge was issued before the file changed", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleTrustDecision());
    const options = await w.signer.answerOptions(decision, "trust", "");
    const raw = { ...decision.rawPosted, trust: { ...(decision.rawPosted.trust as object), folder: "/elsewhere" } };
    await expect(w.signer.verifyAnswer({ ...decision, rawPosted: raw }, "trust", "", w.key.sign(options) as never)).rejects.toThrow(/changed after signing/);
  });

  it("does not move a signed answer to another session or folder", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleTrustDecision());
    const answered = await signed(w, decision, "trust");
    const trust = answered.posted.trust!;
    for (const other of [{ ...trust, session: "klyro-worker-o-r-3-123456" }, { ...trust, folder: "/work/o/r/3" }]) {
      const copy = (await w.store.post(sampleTrustDecision({ id: "trust-copy", trust: other }), { fresh: true })).decision;
      const file = join(w.dir, "decisions", `${copy.posted.id}.json`);
      const stored = JSON.parse(await readFile(file, "utf8"));
      // With the copy's own digest, and with the signed decision's digest kept.
      for (const digest of [stored.digest, answered.digest]) {
        await writeFile(file, JSON.stringify({ ...stored, digest, status: "answered", answer: answered.answer }));
        expect((await checkSignedAnswer(await w.store.get(copy.posted.id), w.passkeys)).state).toBe("invalid");
      }
    }
  });

  it("keeps an older file's posted as it was, so its signature still verifies", async () => {
    const w = await registered();
    const posted = { ...sampleDecision({ id: "old-1", askFirst: "merge" }), track: "o/r#1", ticket: "o/r#2" };
    const file = join(w.dir, "decisions", "old-1.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, status: "open", postedAt: "2026-12-01T00:00:00.000Z", digest: digestOf(posted), posted }));
    const read = await w.store.get("old-1");
    expect(read.posted).toMatchObject({ kind: "decision", important: false });
    await signed(w, read, "disk");
    expect(await checkSignedAnswer(await w.store.get("old-1"), w.passkeys)).toEqual({ state: "signed" });
    await w.store.acted("old-1", "disk");
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.posted).toEqual(posted);
    expect(onDisk).not.toHaveProperty("rawPosted");
    expect(decisionSchema.safeParse(onDisk).success).toBe(true);
  });
});

describe("an unsigned answer to an ask-first decision", () => {
  const DETAIL = "deploy: answer accepted without a passkey signature: the track's `requireSignature` switch is off.";
  const UNRECORDED = "The gate-skipped record of this unsigned answer was not written; the decision file still shows it unsigned.";

  /** Track o/r#1 with its requireSignature switch, the files `klyro` reads, and one inbox over them. */
  async function answerWorld(requireSignature: "true" | "false" | undefined, config = {}) {
    const paths = await tempPaths();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(config));
    const registry = trackRegistry(paths);
    const track = parseTicketRef("o/r#1");
    await registry.add(track, new Date(clock.now()));
    if (requireSignature !== undefined) await registry.setSwitch(track, "requireSignature", requireSignature);
    const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock });
    const events = new EventBus({ dir: join(paths.stateDir, "events"), clock });
    const inbox = new Inbox({
      store,
      passkeys: new PasskeyStore(join(paths.stateDir, "passkey.json")),
      registry,
      events,
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => clock.now(),
    });
    await store.post(sampleDecision({ id: "deploy", askFirst: "production", ticket: "o/r#2", pr: "o/r#10" }));
    const klyro = async (...argv: string[]) => {
      let output = "";
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        clock,
        stdin: async () => "",
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return output;
    };
    return { paths, store, inbox, klyro, log: () => events.read(track) };
  }

  it("is not asked in the clerk's name from the command line", async () => {
    const w = await answerWorld("false");
    const file = join(dirname(w.paths.configFile), "posted.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(sampleDecision({ id: "merge-1-x", session: "Clerk" })));
    await expect(w.klyro("decision", "post", "--file", file)).rejects.toThrow('only Klyro\'s clerk posts as "clerk"');
    expect((await w.store.list()).map((d) => d.posted.id)).toEqual(["deploy"]);
  });

  it("is taken with requireSignature off, and leaves a gate-skipped event beside the answer's", async () => {
    const w = await answerWorld("false");
    expect(await w.inbox.answer("deploy", { chosen: "disk", by: "cli" })).toMatchObject({ told: true, gateSkipped: true, view: { settled: true, signature: { state: "unsigned" } } });
    const log = await w.log();
    expect(log.map((e) => e.type)).toEqual(["decision-answered", "gate-skipped"]);
    expect(log[1]).toMatchObject({ ticket: "o/r#2", pr: "o/r#10", detail: DETAIL });
  });

  it("is taken with gates.requireSignature off, which its event names, but not on an unregistered track or for a trust decision", async () => {
    const w = await answerWorld(undefined, { gates: { requireSignature: false } });
    await w.klyro("decision", "answer", "deploy", "disk");
    expect((await w.log()).filter((e) => e.type === "gate-skipped").map((e) => e.detail)).toEqual([
      "deploy: answer accepted without a passkey signature: `gates.requireSignature` is off.",
    ]);

    await w.store.post(sampleDecision({ id: "elsewhere", askFirst: "production", track: "o/r#99" }));
    await w.store.post(sampleTrustDecision());
    for (const id of ["elsewhere", "trust-w-1"]) {
      const chosen = (await w.store.get(id)).posted.options[0]?.id ?? "";
      await expect(w.klyro("decision", "answer", id, chosen), id).rejects.toThrow(/asks before/);
      expect((await w.store.get(id)).status, id).toBe("open");
    }
  });

  it("is refused with requireSignature on, with no event", async () => {
    const w = await answerWorld("true");
    await expect(w.klyro("decision", "answer", "deploy", "disk")).rejects.toThrow(/answer it on the inbox page/);
    expect((await w.store.get("deploy")).status).toBe("open");
    expect(await w.log()).toEqual([]);
  });

  it("records nothing for a decision that never needs a signature", async () => {
    const w = await answerWorld("false");
    await w.store.post(sampleDecision({ id: "cache" }));
    expect((await w.inbox.answer("cache", { chosen: "disk", by: "cli" })).gateSkipped).toBe(false);
    expect((await w.log()).map((e) => e.type)).toEqual(["decision-answered"]);
  });

  it("is still refused with requireSignature off for a trust decision, a standing repo trust and a held review finding", async () => {
    const w = await answerWorld("false");
    await w.store.post(sampleTrustDecision());
    await w.store.post(repoTrustQuestion("o/r", "o/r#1", new FakeClock().now()));
    await w.store.post(sampleDecision({ id: "finding-x-0123456789", session: "clerk", kind: "approval", askFirst: "loosen-access" }));
    for (const id of ["trust-w-1", repoTrustDecisionId("o/r"), "finding-x-0123456789"]) {
      const chosen = (await w.store.get(id)).posted.options[0]?.id ?? "";
      await expect(w.inbox.answer(id, { chosen, by: "cli" })).rejects.toThrow(/asks before/);
      expect((await w.store.get(id)).status).toBe("open");
    }
    expect(await w.log()).toEqual([]);
  });

  it("says on the terminal when its record could not be written, and nothing when it was", async () => {
    const w = await answerWorld("false");
    expect(await w.klyro("decision", "answer", "deploy", "disk")).toBe("Answered deploy: disk (Cache on disk).\n");
    expect((await w.log()).map((e) => e.type)).toEqual(["decision-answered", "gate-skipped"]);

    const broken = await answerWorld("false");
    // A file where the events folder should be: every append throws.
    await writeFile(join(broken.paths.stateDir, "events"), "not a folder");
    expect(await broken.klyro("decision", "answer", "deploy", "disk")).toBe(`Answered deploy: disk (Cache on disk). The track's manager could not be told. ${UNRECORDED}\n`);
    expect(await broken.store.get("deploy")).toMatchObject({ status: "answered", answer: { chosen: "disk" } });
    // An answer that skipped no gate has no record to miss.
    await broken.store.post(sampleDecision({ id: "cache" }));
    expect(await broken.klyro("decision", "answer", "cache", "disk")).toBe("Answered cache: disk (Cache on disk). The track's manager could not be told.\n");
  });

  it("returns told: false and gateSkipped: true when the events cannot be written", async () => {
    const w = await answerWorld("false");
    await writeFile(join(w.paths.stateDir, "events"), "not a folder");
    expect(await w.inbox.answer("deploy", { chosen: "disk", by: "cli" })).toMatchObject({ told: false, gateSkipped: true });
    expect((await w.store.get("deploy")).status).toBe("answered");
  });
});

describe("an answer to a merge question", () => {
  const REMOTE = "https://mac.tail1.ts.net";
  const OPTIONS = [
    { id: "merge", label: "Merge it", effect: "The clerk merges.", example: "On its next run." },
    { id: "hold", label: "Hold it", effect: "It waits.", example: "Until you say so." },
  ];
  const question = (id: string, extra: Record<string, unknown> = {}) => sampleDecision({ id, options: OPTIONS, recommended: "merge", ...extra });

  /** Track o/r#1 with requireSignature off, the clerk's merge question, and a passkey on the Mac and on a phone unless left out. */
  async function mergeWorld({ mac = true, phone = true } = {}) {
    const w = await world();
    const registry = new TrackRegistry(join(w.dir, "tracks.json"));
    const track = parseTicketRef("o/r#1");
    await registry.add(track, new Date(0));
    await registry.setSwitch(track, "requireSignature", "false");
    const remoteKeys = new RemoteKeyStore(join(w.dir, "remote-keys.json"), w.clock);
    const events = new EventBus({ dir: join(w.dir, "events"), clock: w.clock });
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      remoteKeys,
      registry,
      events,
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    const remote = new Signer({ remoteKeys, passkeys: w.passkeys, clock: w.clock, origin: REMOTE });
    const macKey = new SoftAuthenticator();
    const phoneKey = new SoftAuthenticator(REMOTE, "mac.tail1.ts.net");
    if (mac) await w.signer.register(macKey.register(await w.signer.registrationOptions()) as never);
    if (phone) await remote.register(phoneKey.register(await remote.registrationOptions()) as never);
    await inbox.post(question("merge-1-x", { session: "clerk", kind: "approval", askFirst: "production" }), { clerk: true });
    const pages = { page: { signer: w.signer, key: macKey }, remote: { signer: remote, key: phoneKey } };
    const sign = async (by: "page" | "remote", chosen = "merge", note = "", id = "merge-1-x") =>
      pages[by].key.sign(await pages[by].signer.answerOptions(await w.store.get(id), chosen, note)) as never;
    const answer = (by: "page" | "remote", chosen: string, assertion?: unknown, id = "merge-1-x") =>
      inbox.answer(id, { chosen, by, ...(assertion !== undefined ? { assertion: assertion as never } : {}) }, pages[by].signer);
    const isOpen = async (id = "merge-1-x") => expect((await w.store.get(id)).status).toBe("open");
    return { ...w, inbox, macKey, phoneKey, remote, sign, answer, isOpen, log: async () => (await events.read(track)).map((e) => e.type) };
  }

  describe.each(["page", "remote"] as const)("by: %s", (by) => {
    it("is refused unsigned for each option, and taken signed as a signed answer with no skipped gate", async () => {
      for (const chosen of ["merge", "hold"]) {
        const w = await mergeWorld();
        await expect(w.answer(by, chosen)).rejects.toThrow(/is a merge question/);
        await w.isOpen();
        const done = await w.answer(by, chosen, await w.sign(by, chosen));
        expect(done).toMatchObject({ gateSkipped: false, view: { needsSignature: false, signOnPage: true, settled: true, signature: { state: "signed" } } });
        expect((await w.store.get("merge-1-x")).answer).toMatchObject({ chosen, by, signature: { credentialId: expect.any(String) } });
        expect(await w.log()).toEqual(["decision-answered"]);
      }
    });

    it("is refused with a signature over something else, used twice or too old", async () => {
      const w = await mergeWorld();
      await w.inbox.post(question("merge-2-x"));
      const refused = async (assertion: unknown) => {
        await expect(w.answer(by, "merge", assertion)).rejects.toThrow(SignatureError);
        await w.isOpen();
      };
      await refused(await w.sign(by, "hold"));
      await refused(await w.sign(by, "merge", "a note"));
      await refused(await w.sign(by, "merge", "", "merge-2-x"));
      const old = await w.sign(by);
      w.clock.advance(120_001);
      await refused(old);
      const used = await w.sign(by, "merge", "", "merge-2-x");
      await w.answer(by, "merge", used, "merge-2-x");
      await expect(w.answer(by, "merge", used, "merge-2-x")).rejects.toThrow(/already used/);
      await refused(used);
    });

    it("needs no signature while the Mac has no passkey", async () => {
      const w = await mergeWorld({ mac: false });
      expect((await w.inbox.view("merge-1-x")).signOnPage).toBe(false);
      expect(await w.answer(by, "merge")).toMatchObject({ gateSkipped: true, view: { settled: true, signature: { state: "unsigned" } } });
    });

    it("counts a passkey.json that cannot be read as a passkey", async () => {
      const w = await mergeWorld();
      await w.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
      await writeFile(join(w.dir, "passkey.json"), "{");
      await expect(w.answer(by, "merge")).rejects.toThrow(/is a merge question/);
      await w.isOpen();
      const views = await w.inbox.viewsOf(await w.store.list());
      expect(Object.fromEntries(views.map((v) => [v.decision.posted.id, v.signOnPage]))).toEqual({ "merge-1-x": true, deploy: false });
      expect((await w.inbox.view("merge-1-x")).signOnPage).toBe(true);
      expect(await w.inbox.answer("merge-1-x", { chosen: "merge", by: "cli" })).toMatchObject({ view: { settled: true } });
    });

    it("is signed for a question a session posted under the prefix, and not for another ask-first one", async () => {
      const w = await mergeWorld();
      const id = "merge-1-x-2";
      await w.inbox.post(question(id));
      await expect(w.answer(by, "merge", undefined, id)).rejects.toThrow(/is a merge question/);
      await w.isOpen(id);
      expect((await w.answer(by, "merge", await w.sign(by, "merge", "", id), id)).view.signature.state).toBe("signed");
      await w.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
      expect(await w.answer(by, "disk", undefined, "deploy")).toMatchObject({ gateSkipped: true, view: { settled: true, signOnPage: false } });
    });
  });

  it("goes by the id's prefix alone, in any letter case", () => {
    const named = (id: string) => ({ posted: { id } }) as unknown as Decision;
    expect(["merge-1-x", "Merge-1-x", "MERGE-x", "merges-1", "x-merge-1", "finding-1"].map((id) => isMergeQuestion(named(id)))).toEqual([true, true, true, false, false, false]);
  });

  it("is taken unsigned from a terminal, with its gate-skipped event", async () => {
    const w = await mergeWorld();
    expect(await w.inbox.answer("merge-1-x", { chosen: "merge", by: "cli" })).toMatchObject({ gateSkipped: true, view: { settled: true, signature: { state: "unsigned" } } });
    expect(await w.log()).toEqual(["decision-answered", "gate-skipped"]);
  });

  it("over Tailscale takes no signature of the Mac's passkey, and says how to enroll where the page has none", async () => {
    const w = await mergeWorld();
    const options = await w.remote.answerOptions(await w.store.get("merge-1-x"), "merge", "");
    await expect(w.answer("remote", "merge", w.macKey.sign(options, { origin: REMOTE }))).rejects.toThrow(SignatureError);
    await w.isOpen();

    const none = await mergeWorld({ phone: false });
    for (const assertion of [undefined, { id: "x" }]) await expect(none.answer("remote", "merge", assertion)).rejects.toThrow(/klyro remote enroll/);
    await expect(none.remote.answerOptions(await none.store.get("merge-1-x"), "merge", "")).rejects.toThrow(/klyro remote enroll/);
    await none.isOpen();
  });
});

describe("batch answers to trust decisions", () => {
  /** A trust decision as Klyro's clerk posts it, for the worker of o/r#n. */
  function clerkTrust(id: string, n: number) {
    const trust = { session: `klyro-worker-o-r-${n}-abcdef`, role: "worker" as const, folder: `/work/o/r/${n}`, startedAt: "2026-12-10T11:00:00.000Z" };
    const record = { name: trust.session, ref: `o/r#${n}`, worktree: { branch: `klyro/${n}`, repoDir: "/state/repos/o/r" } } as never;
    return trustQuestion(trust, "o/r#1", record, "/state", { runtime: DEFAULT_RUNTIME_SCREEN, id });
  }

  async function batchWorld() {
    const paths = await tempPaths();
    const clock = new FakeClock();
    const dir = join(paths.stateDir, "decisions");
    const store = new DecisionStore({ dir, clock });
    const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
    const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
    const key = new SoftAuthenticator("http://localhost:6767");
    await signer.register(key.register(await signer.registrationOptions()) as never);
    const appended: Array<{ track: string; type: string; detail: string }> = [];
    const inbox = new Inbox({
      store,
      passkeys,
      registry: { list: async () => [] },
      events: {
        read: async () => [],
        append: async (track, events) => {
          for (const e of events) appended.push({ track: formatTicketRef(track), type: e.type, detail: e.detail ?? "" });
          return [] as never;
        },
      },
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => clock.now(),
    });
    const post = async (id: string, n: number) => (await inbox.post(clerkTrust(id, n), { clerk: true })).decision;
    const entries = (decisions: readonly Decision[]) => decisions.map((d) => ({ id: d.posted.id, digest: d.digest }));
    /** Signs one batch over `decisions` and records it through the inbox. */
    const batch = async (decisions: readonly Decision[], chosen = "trust") => {
      const options = await signer.batchOptions(decisions, chosen);
      return inbox.answerBatch({ entries: entries(decisions), chosen, by: "page", assertion: key.sign(options) as never }, signer);
    };
    const file = (id: string) => join(dir, `${id}.json`);
    const readFileJson = async (id: string) => JSON.parse(await readFile(file(id), "utf8"));
    const writeFileJson = (id: string, value: unknown) => writeFile(file(id), JSON.stringify(value));
    /** What `klyro decision verify <id>` prints. */
    const verify = async (id: string) => {
      let output = "";
      let failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => "",
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "decision", "verify", id]);
      return failed ? `${output}[failed]` : output;
    };
    return { clock, store, passkeys, signer, key, inbox, appended, post, entries, batch, file, readFileJson, writeFileJson, verify };
  }

  const notSigned = (why: string) => `NOT SIGNED "trust" (Trust this folder): ${why}; do not act on it\n[failed]`;

  it("answers two trust decisions with one signature, each verifying on its own, and tells the manager of each", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    // The page may send them in any order; the signed list is sorted.
    const result = await w.batch([b, a]);
    expect(result.told).toBe(true);
    expect(result.views.map((v) => [v.decision.posted.id, v.signature.state, v.settled])).toEqual([
      ["trust-b", "signed", true],
      ["trust-a", "signed", true],
    ]);
    for (const id of ["trust-a", "trust-b"]) {
      const stored = await w.store.get(id);
      expect(stored.status).toBe("answered");
      expect(stored.answer?.note).toBe("");
      expect(stored.answer?.signature?.batch).toEqual([
        { id: "trust-a", digest: a.digest, chosen: "trust" },
        { id: "trust-b", digest: b.digest, chosen: "trust" },
      ]);
      expect(await w.verify(id)).toMatch(/^SIGNED "trust"/);
    }
    expect(w.appended).toEqual([
      { track: "o/r#1", type: "decision-answered", detail: 'trust-b: the owner chose "trust" (Trust this folder); Klyro\'s clerk acts on it; do nothing.' },
      { track: "o/r#1", type: "decision-answered", detail: 'trust-a: the owner chose "trust" (Trust this folder); Klyro\'s clerk acts on it; do nothing.' },
    ]);
  });

  it("does not count on a decision the batch does not name", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    await w.post("trust-c", 4);
    await w.batch([a, b]);
    const signed = await w.readFileJson("trust-a");
    const c = await w.readFileJson("trust-c");
    await w.writeFileJson("trust-c", { ...c, status: "answered", answer: signed.answer });
    expect(await w.verify("trust-c")).toBe(notSigned("the batch does not name this decision"));
  });

  it("stops counting once the decision, its answer or its note changed, and leaves the others alone", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    await w.batch([a, b]);
    const original = await w.readFileJson("trust-a");

    const posted = { ...original.posted, question: "Trust another folder?" };
    await w.writeFileJson("trust-a", { ...original, posted, digest: digestOf(posted) });
    expect(await w.verify("trust-a")).toBe(notSigned("the batch names another version of this decision"));
    expect(await w.verify("trust-b")).toMatch(/^SIGNED "trust"/);
    await w.writeFileJson("trust-a", { ...original, posted });
    expect(await w.verify("trust-a")).toBe(notSigned("the decision changed after signing"));

    await w.writeFileJson("trust-a", { ...original, answer: { ...original.answer, chosen: "dont-trust" } });
    expect(await w.verify("trust-a")).toMatch(/^NOT SIGNED "dont-trust" .*: the batch names another answer for this decision; do not act on it\n\[failed\]$/);

    await w.writeFileJson("trust-a", { ...original, answer: { ...original.answer, note: "also fine" } });
    expect(await w.verify("trust-a")).toMatch(/: a batch answer has no note; do not act on it\n\[failed\]$/);

    await w.writeFileJson("trust-a", original);
    expect(await w.verify("trust-a")).toMatch(/^SIGNED "trust"/);
  });

  it("refuses a stored list that was reordered or edited", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    await w.batch([a, b]);
    const original = await w.readFileJson("trust-a");
    const [first, second] = original.answer.signature.batch;
    const withBatch = (batch: unknown) => ({ ...original, answer: { ...original.answer, signature: { ...original.answer.signature, batch } } });

    await w.writeFileJson("trust-a", withBatch([second, first]));
    expect(await checkSignedAnswer(await w.store.get("trust-a"), w.passkeys)).toEqual({ state: "invalid", why: "the batch list is not in order" });
    await w.writeFileJson("trust-a", withBatch([first, { ...second, id: "trust-bb" }]));
    expect(await checkSignedAnswer(await w.store.get("trust-a"), w.passkeys)).toMatchObject({ state: "invalid", why: expect.stringMatching(/^the signature does not verify/) });
    // A list the schema refuses makes the file unreadable, so it never counts.
    await w.writeFileJson("trust-a", withBatch([]));
    await expect(w.store.get("trust-a")).rejects.toThrow(/cannot be read/);
  });

  it("keeps a single answer and a batch answer apart", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const single = await w.signer.answerOptions(a, "trust", "");
    const signature = await w.signer.verifyAnswer(a, "trust", "", w.key.sign(single) as never);
    await w.store.answer("trust-a", { chosen: "trust", by: "page", signature });
    expect(await checkSignedAnswer(await w.store.get("trust-a"), w.passkeys)).toEqual({ state: "signed" });
    const singleFile = await w.readFileJson("trust-a");
    await w.writeFileJson("trust-a", {
      ...singleFile,
      answer: { ...singleFile.answer, signature: { ...singleFile.answer.signature, batch: batchList([a], "trust") } },
    });
    expect((await checkSignedAnswer(await w.store.get("trust-a"), w.passkeys)).state).toBe("invalid");

    const b = await w.post("trust-b", 3);
    await w.batch([b]);
    const batchFile = await w.readFileJson("trust-b");
    const { batch: _batch, ...withoutBatch } = batchFile.answer.signature;
    await w.writeFileJson("trust-b", { ...batchFile, answer: { ...batchFile.answer, signature: withoutBatch } });
    expect((await checkSignedAnswer(await w.store.get("trust-b"), w.passkeys)).state).toBe("invalid");
  });

  it("counts only on trust decisions, and refuses another kind before it uses the challenge", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    const merge = (await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }))).decision;
    const refusal = "merge-x is not a trust decision; answer it on its own";
    await expect(w.signer.batchOptions([a, merge], "trust")).rejects.toThrow(refusal);
    await expect(w.inbox.batchDecisions(w.entries([a, merge]))).rejects.toThrow(refusal);

    const options = await w.signer.batchOptions([a, b], "trust");
    const assertion = w.key.sign(options) as never;
    await expect(w.signer.verifyBatch([a, merge], "trust", assertion)).rejects.toThrow(refusal);
    // The challenge was not used up.
    const signature = await w.signer.verifyBatch([a, b], "trust", assertion);
    expect(signature.batch).toHaveLength(2);

    const stored = await w.readFileJson("merge-x");
    await w.writeFileJson("merge-x", { ...stored, status: "answered", answer: { chosen: "disk", note: "", at: "2026-12-10T11:00:00.000Z", by: "page", signature } });
    expect(await checkSignedAnswer(await w.store.get("merge-x"), w.passkeys)).toEqual({ state: "invalid", why: "a batch answer counts only on a trust decision" });
  });

  it("refuses an empty list, too many decisions and one decision twice", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const many = Array.from({ length: BATCH_MAX + 1 }, (_, i) => ({ id: `trust-${i}`, digest: "d" }));
    const twice = [w.entries([a])[0]!, w.entries([a])[0]!];
    const options = await w.signer.batchOptions([a], "trust");
    const assertion = w.key.sign(options) as never;
    for (const [entries, decisions, message] of [
      [[], [], "no decisions to answer"],
      [many, Array.from({ length: BATCH_MAX + 1 }, () => a), "at most 20 decisions in one answer"],
      [twice, [a, a], "trust-a is listed twice"],
    ] as const) {
      await expect(w.inbox.batchDecisions(entries)).rejects.toThrow(message);
      await expect(w.inbox.answerBatch({ entries, chosen: "trust", by: "page", assertion }, w.signer)).rejects.toThrow(message);
      await expect(w.signer.batchOptions(decisions, "trust")).rejects.toThrow(message);
    }
    expect((await w.store.get("trust-a")).status).toBe("open");
  });

  it("refuses a challenge used twice or signed too late, and writes nothing", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    const options = await w.signer.batchOptions([a, b], "trust");
    const assertion = w.key.sign(options) as never;
    await w.signer.verifyBatch([a, b], "trust", assertion);
    await expect(w.inbox.answerBatch({ entries: w.entries([a, b]), chosen: "trust", by: "page", assertion }, w.signer)).rejects.toThrow(
      "that passkey challenge was not issued here, or was already used; try again",
    );
    const late = await w.signer.batchOptions([a, b], "trust");
    w.clock.advance(121_000);
    await expect(w.inbox.answerBatch({ entries: w.entries([a, b]), chosen: "trust", by: "page", assertion: w.key.sign(late) as never }, w.signer)).rejects.toThrow(
      "the passkey prompt took too long; try again",
    );
    for (const id of ["trust-a", "trust-b"]) expect((await w.store.get(id)).answer).toBeUndefined();
  });

  it("refuses a decision that changed while the owner signed, and answers none", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    const options = await w.signer.batchOptions([a, b], "trust");
    const stored = await w.readFileJson("trust-a");
    const posted = { ...stored.posted, question: "Trust another folder?" };
    await w.writeFileJson("trust-a", { ...stored, posted, digest: digestOf(posted) });
    const changed = await w.store.get("trust-a");
    // A page that reloaded sends the new digest, so the inbox lets it through and the signature check refuses it.
    await expect(
      w.inbox.answerBatch({ entries: w.entries([changed, b]), chosen: "trust", by: "page", assertion: w.key.sign(options) as never }, w.signer),
    ).rejects.toThrow("the signature is for another answer");
    expect(w.appended).toEqual([]);
    for (const id of ["trust-a", "trust-b"]) expect((await w.store.get(id)).status).toBe("open");
  });

  it("refuses a digest the decision no longer has before any signature check", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const verifyBatch = vi.spyOn(w.signer, "verifyBatch");
    await expect(
      w.inbox.answerBatch({ entries: [{ id: "trust-a", digest: "stale" }], chosen: "trust", by: "page", assertion: {} as never }, w.signer),
    ).rejects.toThrow("trust-a changed since you read it; reload it");
    expect(verifyBatch).not.toHaveBeenCalled();
    expect((await w.store.get(a.posted.id)).status).toBe("open");
  });

  it.each([
    ["withdrawn", (w: Awaited<ReturnType<typeof batchWorld>>) => w.store.withdraw("trust-b", "the folder line no longer matches"), "trust-b was withdrawn: the folder line no longer matches"],
    [
      "acted on",
      async (w: Awaited<ReturnType<typeof batchWorld>>) => {
        await w.store.answer("trust-b", { chosen: "trust", by: "page" });
        await w.store.acted("trust-b", "trust");
      },
      'trust-b was already acted on with "trust"; its answer cannot change',
    ],
  ] as const)("records all or nothing: one decision %s after the challenge leaves the other open", async (_what, change, message) => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    const options = await w.signer.batchOptions([a, b], "trust");
    await change(w);
    await expect(w.inbox.answerBatch({ entries: w.entries([a, b]), chosen: "trust", by: "page", assertion: w.key.sign(options) as never }, w.signer)).rejects.toThrow(message);
    const other = await w.store.get("trust-a");
    expect(other.status).toBe("open");
    expect(other.answer).toBeUndefined();
    expect(w.appended).toEqual([]);
  });

  it("reports a failed write, tells no one, and keeps the decision already written verifiable", async () => {
    const w = await batchWorld();
    const a = await w.post("trust-a", 2);
    const b = await w.post("trust-b", 3);
    const options = await w.signer.batchOptions([a, b], "trust");
    Object.assign(disk, { failOn: 2, writes: 0 });
    try {
      await expect(w.inbox.answerBatch({ entries: w.entries([a, b]), chosen: "trust", by: "page", assertion: w.key.sign(options) as never }, w.signer)).rejects.toThrow("disk full");
    } finally {
      Object.assign(disk, { failOn: 0, writes: 0 });
    }
    expect(w.appended).toEqual([]);
    expect((await w.store.get("trust-a")).status).toBe("answered");
    expect(await w.verify("trust-a")).toMatch(/^SIGNED "trust"/);
    expect((await w.store.get("trust-b")).status).toBe("open");
  });
});

describe("klyro passkey remove", () => {
  /** A state dir with a registered passkey, one sign-in device for it and that device's session. */
  async function removeWorld(options: { identity?: boolean } = {}) {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    const clock = new FakeClock();
    const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
    const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
    await signer.register(new SoftAuthenticator("http://localhost:6767").register(await signer.registrationOptions()) as never);
    const record = await passkeys.read();
    if (record === undefined) throw new Error("no passkey");
    const identity = new IdentityStore(paths.stateDir, clock);
    if (options.identity !== false) {
      const device = await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
      await identity.startSession(device.id, "http://localhost:6767");
    }
    let failed = false;
    const remove = async () => {
      let output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock,
        stdin: async () => "",
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "passkey", "remove"]);
      return output;
    };
    return { paths, passkeys, identity, remove, failed: () => failed };
  }

  it("forgets the removed key's devices and their sessions, and prints today's text", async () => {
    const w = await removeWorld();
    expect(await w.remove()).toBe("Removed the passkey. Register a new one on the inbox page.\n");
    expect(await w.passkeys.read()).toBeUndefined();
    expect(await w.identity.devices()).toEqual([]);
    expect(JSON.parse(await readFile(join(w.paths.stateDir, "identity", "sessions.json"), "utf8"))).toEqual({ version: 1, sessions: [] });
    expect(w.failed()).toBe(false);
  });

  it("leaves no identity folder where none was", async () => {
    const w = await removeWorld({ identity: false });
    expect(await w.remove()).toBe("Removed the passkey. Register a new one on the inbox page.\n");
    await expect(stat(join(w.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the passkey and says so when the device store fails with any other error", async () => {
    const w = await removeWorld();
    const sessions = join(w.paths.stateDir, "identity", "sessions.json");
    // A folder where the sessions file should be: reading it fails with EISDIR, not an IdentityStoreError.
    await rm(sessions);
    await mkdir(sessions);
    const out = await w.remove();
    expect(out).toMatch(/^Removed the passkey\. Register a new one on the inbox page\.\nCould not forget the devices it signed in: .*EISDIR/);
    expect(await w.passkeys.read()).toBeUndefined();
    expect(w.failed()).toBe(true);
  });

  it("forgets every sign-in device when the passkey file cannot be read, and still removes it", async () => {
    const w = await removeWorld();
    const file = join(w.paths.stateDir, "passkey.json");
    await writeFile(file, "{");
    expect(await w.remove()).toBe("Removed the passkey. Register a new one on the inbox page.\nThe passkey file could not be read, so every sign-in device, every OAuth client, every app signing key was forgotten.\n");
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await w.identity.devices()).toEqual([]);
    expect(JSON.parse(await readFile(join(w.paths.stateDir, "identity", "sessions.json"), "utf8"))).toEqual({ version: 1, sessions: [] });
    expect(w.failed()).toBe(false);
  });

  it("still removes an unreadable passkey and exits 1 when its devices cannot be forgotten", async () => {
    const w = await removeWorld();
    const file = join(w.paths.stateDir, "passkey.json");
    await writeFile(file, "{");
    // A folder where the devices file should be: the rewrite fails.
    const devices = join(w.paths.stateDir, "identity", "devices.json");
    await rm(devices);
    await mkdir(devices);
    expect(await w.remove()).toMatch(/^Removed the passkey\. Register a new one on the inbox page\.\n.*every OAuth client, every app signing key was forgotten\.\nCould not forget the devices it signed in: /);
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(w.failed()).toBe(true);
  });

  it("creates no identity folder when the unreadable passkey signed nothing in", async () => {
    const w = await removeWorld({ identity: false });
    await writeFile(join(w.paths.stateDir, "passkey.json"), "{");
    expect(await w.remove()).toMatch(/^Removed the passkey\./);
    await expect(stat(join(w.paths.stateDir, "identity"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the passkey even when the device store does not parse, and leaves that file as it was", async () => {
    const w = await removeWorld();
    const devices = join(w.paths.stateDir, "identity", "devices.json");
    await writeFile(devices, "{");
    expect(await w.remove()).toMatch(/^Removed the passkey\. Register a new one on the inbox page\.\n/);
    expect(await w.passkeys.read()).toBeUndefined();
    expect(await readFile(devices, "utf8")).toBe("{");
  });

  /** `removeWorld` with an app and its key approved by this passkey, one approved by another, and a key whose client is gone. */
  async function appWorld() {
    const w = await removeWorld();
    const own = await appWithKey(w.identity, (await w.passkeys.read())?.id ?? "", "Own");
    const other = await appWithKey(w.identity, "other-passkey", "Other");
    await addKey(w.identity, "gone-client", { label: "Lone", approved: async () => true });
    const keysFile = w.identity.appKeys.file;
    const keys = async () => (await w.identity.appKeys.list()).map((k) => k.label);
    const clients = async () => (await w.identity.clients.list()).map((c) => c.id);
    const tear = () => writeFile(join(w.paths.stateDir, "passkey.json"), "{");
    return { ...w, own, other, keysFile, keys, clients, tear, devicesFile: join(w.paths.stateDir, "identity", "devices.json") };
  }

  it("takes the keys of the clients it approved, and no other", async () => {
    const w = await appWorld();
    expect(await w.remove()).toContain("1 OAuth client it approved and 1 app signing key");
    expect(w.failed()).toBe(false);
    expect([await w.clients(), await w.keys()]).toEqual([[w.other.client], ["Other", "Lone"]]);
  });

  it("keeps the passkey removed when the keys' step fails, and names what ends the key", async () => {
    const w = await appWorld();
    await hold(w.keysFile);
    const out = await w.remove();
    expect(w.failed()).toBe(true);
    expect(await w.passkeys.read()).toBeUndefined();
    expect(out).toContain(HELD);
    expect(out).not.toMatch(/move it away|Restore/);
    expect(out).not.toContain(w.paths.stateDir);
    expect(commandsIn(out)).toEqual([["remote", "keys", "remove", w.own.key.id.slice(0, 12)]]);
    expect(await w.clients()).toEqual([w.other.client]);
    const v = await appWorld();
    await writeFile(v.keysFile, "{");
    const damaged = await v.remove();
    expect(v.failed()).toBe(true);
    expect(damaged).toContain(DAMAGED);
    expect(damaged).not.toContain(v.paths.stateDir);
    expect(await readFile(v.keysFile, "utf8")).toBe("{");
  });

  it("takes no key when the clients' step fails, and names each client left", async () => {
    const w = await appWorld();
    await hold(w.identity.clients.file);
    const out = await w.remove();
    expect(w.failed()).toBe(true);
    expect(commandsIn(out)).toEqual([["identity", "clients", "revoke", w.own.client]]);
    expect(out).not.toContain(w.paths.stateDir);
    expect(await w.keys()).toEqual(["Own", "Other", "Lone"]);
  });

  it.each([false, true])("removes every client and key when the passkey file cannot be read (a damaged keys file: %s)", async (damaged) => {
    const w = await appWorld();
    await w.tear();
    if (damaged) await writeFile(w.keysFile, "{");
    await w.remove();
    expect(w.failed()).toBe(false);
    expect([await w.clients(), JSON.parse(await readFile(w.keysFile, "utf8"))]).toEqual([[], { version: 1, keys: [] }]);
  });

  it.each(["devices", "clients"])("empties a damaged keys file also when the %s step fails", async (step) => {
    const w = await appWorld();
    await w.tear();
    await writeFile(w.keysFile, "{");
    await hold(step === "devices" ? w.devicesFile : w.identity.clients.file);
    const out = await w.remove();
    expect(w.failed()).toBe(true);
    expect(await w.keys()).toEqual([]);
    expect(out).toContain("`klyro identity reset`");
    expect(out).toContain("app signing key was forgotten");
    expect(out).not.toContain(w.paths.stateDir);
    if (step === "clients") expect(out).toContain("then `klyro remote keys remove <id>` for each app signing key");
  });

  it("tells every step that failed when the passkey file cannot be read", async () => {
    const w = await appWorld();
    await w.tear();
    for (const file of [w.devicesFile, w.identity.clients.file, w.keysFile]) await hold(file);
    const out = await w.remove();
    expect(w.failed()).toBe(true);
    expect(out).toContain("Could not forget the devices");
    expect(out).toContain("The OAuth clients could not be removed");
    for (const { id } of await w.identity.appKeys.list()) expect(out).toContain(`\`klyro remote keys remove ${id.slice(0, 12)}\``);
    expect(out).not.toContain("was forgotten");
    expect(out).not.toContain(w.paths.stateDir);
  });
});

describe("a passkey response with no client data to read", () => {
  /** None of these names a challenge; the last one's client data is the JSON text null. */
  const SHAPES = [{}, { response: null }, { response: {} }, { response: { clientDataJSON: "x" } }, { response: { clientDataJSON: "bnVsbA" } }];
  const AT = "2026-12-10T12:00:00.000Z";
  const RULING = { repo: "o/r", id: "M-000001", text: "Run ./zuke", at: AT };
  const RETIRE = { repo: "o/r", id: "M-000001", reason: "stale", at: AT };

  async function registered() {
    const w = await world();
    const key = new SoftAuthenticator();
    await w.signer.register(key.register(await w.signer.registrationOptions()) as never);
    return { ...w, key };
  }

  interface Ceremony {
    /** The right response to the one challenge issued. */
    readonly right: { readonly response: object };
    readonly send: (response: unknown) => Promise<unknown>;
  }

  /** Each method that takes an assertion, with a challenge issued for it and the right response to it. */
  const assertions: ReadonlyArray<readonly [string, () => Promise<Ceremony>]> = [
    [
      "verifyAnswer",
      async () => {
        const w = await registered();
        const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
        return { right: w.key.sign(await w.signer.answerOptions(decision, "disk", "")), send: (r) => w.signer.verifyAnswer(decision, "disk", "", r as never) };
      },
    ],
    [
      "verifyBatch",
      async () => {
        const w = await registered();
        const { decision } = await w.store.post(sampleTrustDecision());
        return { right: w.key.sign(await w.signer.batchOptions([decision], "trust")), send: (r) => w.signer.verifyBatch([decision], "trust", r as never) };
      },
    ],
    [
      "verifyAction",
      async () => {
        const w = await registered();
        return { right: w.key.sign(await w.signer.actionOptions({ kind: "update" })), send: (r) => w.signer.verifyAction({ kind: "update" }, r as never) };
      },
    ],
    [
      "verifySignIn",
      async () => {
        const w = await registered();
        return { right: w.key.sign(await w.signer.signInOptions()), send: (r) => w.signer.verifySignIn(r as never) };
      },
    ],
    [
      "verifyPrompt",
      async () => {
        const w = await registered();
        return { right: w.key.sign(await w.signer.promptOptions("worker", "Be brief.")), send: (r) => w.signer.verifyPrompt("worker", "Be brief.", r as never) };
      },
    ],
    [
      "verifyRuling",
      async () => {
        const w = await registered();
        return { right: w.key.sign(await w.signer.rulingOptions(RULING)), send: (r) => w.signer.verifyRuling(RULING, r as never) };
      },
    ],
    [
      "verifyRulingRetire",
      async () => {
        const w = await registered();
        return { right: w.key.sign(await w.signer.rulingRetireOptions(RETIRE)), send: (r) => w.signer.verifyRulingRetire(RETIRE, r as never) };
      },
    ],
  ];
  const register = async (): Promise<Ceremony> => {
    const w = await world();
    return { right: new SoftAuthenticator().register(await w.signer.registrationOptions()), send: (r) => w.signer.register(r as never) };
  };

  it.each([...assertions, ["register", register] as const])("is refused by %s as a signature, and leaves the issued challenge good for one use", async (_name, start) => {
    for (const shape of SHAPES) {
      const c = await start();
      await expect(c.send(shape), JSON.stringify(shape)).rejects.toBeInstanceOf(SignatureError);
      await c.send(c.right);
      await expect(c.send(c.right), JSON.stringify(shape)).rejects.toThrow(/not issued here, or was already used/);
    }
  });

  it.each(assertions)("differs from a wrong signature, which %s refuses too but whose challenge is used up", async (_name, start) => {
    const { right, send } = await start();
    const signature = Buffer.from((right.response as { signature: string }).signature, "base64url");
    signature[signature.length - 1]! ^= 1;
    const wrong = send({ ...right, response: { ...right.response, signature: signature.toString("base64url") } });
    await expect(wrong).rejects.toBeInstanceOf(SignatureError);
    await expect(wrong).rejects.toThrow(/does not verify/);
    await expect(send(right)).rejects.toThrow(/not issued here, or was already used/);
  });

  it("makes a stored answer invalid, with one text for every shape, and never settled", async () => {
    const w = await registered();
    const inbox = new Inbox({
      store: w.store,
      passkeys: w.passkeys,
      registry: { list: async () => [] },
      events: { append: async () => [] as never, read: async () => [] },
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost/inbox",
      now: () => w.clock.now(),
    });
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await w.signer.verifyAnswer(decision, "disk", "", w.key.sign(await w.signer.answerOptions(decision, "disk", "")) as never);
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    expect((await inbox.viewOf(answered)).settled).toBe(true);
    const file = join(w.dir, "decisions", "merge-x.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    for (const assertion of SHAPES) {
      await writeFile(file, JSON.stringify({ ...stored, answer: { ...stored.answer, signature: { ...stored.answer.signature, assertion } } }));
      const edited = await w.store.get("merge-x");
      const invalid = { state: "invalid", why: "the passkey response cannot be read" };
      expect(await checkSignedAnswer(edited, w.passkeys), JSON.stringify(assertion)).toEqual(invalid);
      expect(await inbox.viewOf(edited), JSON.stringify(assertion)).toMatchObject({ settled: false, signature: invalid });
    }
  });

  it("is not read before the checks that come first", async () => {
    const w = await registered();
    const text = (refused: Promise<unknown>) =>
      refused.then(
        () => "accepted",
        (error: unknown) => (error instanceof SignatureError ? error.message : `not a SignatureError: ${String(error)}`),
      );
    const empty = {} as never;
    const merge = (await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }))).decision;
    expect(await text(w.signer.verifyBatch([merge], "disk", empty))).toBe("merge-x is not a trust decision; answer it on its own");
    const remoteKeys = { forOrigin: async () => [], list: async () => [] } as never;
    const remote = new Signer({ passkeys: w.passkeys, remoteKeys, clock: w.clock, origin: "https://mac.tail1234.ts.net" });
    expect(await text(remote.verifyPrompt("worker", "x", empty))).toBe("a role's prompt is changed only on the localhost page");
    expect(await text(remote.verifyRuling(RULING, empty))).toMatch(/^an owner ruling needs a passkey of this page, .*klyro remote enroll/);
    await w.passkeys.remove();
    expect(await text(w.signer.verifyPrompt("worker", "x", empty))).toBe("no passkey is registered");
    expect(await text(w.signer.verifyRuling(RULING, empty))).toBe("an owner ruling needs your passkey; register one under Passkey in Settings first");
  });
});

describe("ruling challenges", () => {
  it("bind their own prefix, so no other challenge's bytes match", () => {
    const nonce = new Uint8Array(16).fill(7);
    const ruling = Buffer.from(rulingChallenge(nonce, { repo: "o/r", id: "M-000001", text: "x", at: "2026-12-01T10:00:00.000Z" }));
    const retire = Buffer.from(rulingRetireChallenge(nonce, { repo: "o/r", id: "M-000001", reason: "x", at: "2026-12-01T10:00:00.000Z" }));
    const decision = { digest: "d".repeat(64), posted: { id: "cache" } } as never;
    const answer = Buffer.from(answerChallenge(nonce, decision, "a", ""));
    const action = Buffer.from(actionChallenge(nonce, "http://localhost:6767", { kind: "update" }));
    expect(ruling.equals(retire)).toBe(false);
    for (const other of [answer, action]) {
      expect(ruling.equals(other)).toBe(false);
      expect(retire.equals(other)).toBe(false);
    }
  });
});
