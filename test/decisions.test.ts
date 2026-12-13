import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Decision, decisionSchema, digestOf, needsSignature, postProblems } from "../src/decisions/model.js";
import { checkSignedAnswer, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { BLIND_TIMEOUT_MS } from "../src/decisions/blind.js";
import { Inbox } from "../src/decisions/inbox.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir } from "./helpers.js";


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
    clock.advance(BLIND_TIMEOUT_MS + 61_000);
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
      events: { append: async () => [] as never },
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
