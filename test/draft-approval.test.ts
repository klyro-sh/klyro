/** The owner's signed approval of one revision of a draft, and sending one back (klyro-sh/klyro#703). */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Decision, digestOf } from "../src/decisions/model.js";
import {
  actionChallenge,
  answerChallenge,
  batchChallenge,
  clientApprovalChallenge,
  draftApprovalChallenge,
  type DraftApprovalContent,
  ownerKeyFile,
  passkeyFile,
  PasskeyStore,
  promptChallenge,
  rulingChallenge,
  rulingRetireChallenge,
  Signer,
  signInChallenge,
} from "../src/decisions/passkey.js";
import { RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { approvalOptions, approvalStanding, approveDraft, changesSinceApproval } from "../src/drafts/approval.js";
import { type Draft, type DraftAuthor, type DraftContent, type DraftRevision, type DraftState, revisionHash } from "../src/drafts/model.js";
import { DraftDamagedError, DraftStore } from "../src/drafts/store.js";
import { remoteKeysFile } from "../src/paths.js";
import { FakeClock, tempDir } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** When set, the write of a file whose path ends with it fails. */
const disk = vi.hoisted(() => ({ failOn: undefined as string | undefined }));
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/fsutil.js")>();
  return {
    ...real,
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (disk.failOn !== undefined && args[0].endsWith(disk.failOn)) throw new Error("disk full");
      return real.writeFileAtomic(...args);
    },
  };
});
beforeEach(() => {
  disk.failOn = undefined;
});

const LOCAL = "http://localhost:6767";
const HOST = "mac.tail1234.ts.net";
const TAILNET = `https://${HOST}:8443`;
const OWNER: DraftAuthor = { kind: "owner" };
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const MARKER = "MARKER-5150";
const NONE = "0".repeat(64);

const content = (title: string): DraftContent => ({
  title,
  objective: "",
  background: "",
  approach: "",
  requirements: [],
  nonGoals: [],
  assumptions: [],
  repositories: [],
  references: [],
  decisions: [],
  risks: [],
  openQuestions: [],
  evidence: [],
  tickets: [],
});

/** Klyro's state with the Mac's passkey registered, unless told otherwise. */
async function world({ passkey = true } = {}) {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const store = new DraftStore({ stateDir, clock });
  const passkeys = new PasskeyStore(passkeyFile(stateDir), ownerKeyFile(stateDir));
  const remoteKeys = new RemoteKeyStore(remoteKeysFile(stateDir), clock);
  const signer = new Signer({ clock, origin: LOCAL, passkeys });
  const deps = { store, signer, passkeys, clock };
  const register = async () => {
    const key = new SoftAuthenticator(LOCAL);
    await signer.register(key.register(await signer.registrationOptions()) as never);
    return key;
  };
  const mac = passkey ? await register() : new SoftAuthenticator(LOCAL);
  const draftFile = (id: string) => join(stateDir, "drafts", id, "draft.json");
  const revisionFile = (id: string, number: number) => join(stateDir, "drafts", id, "revisions", `${number}.json`);
  /** A draft with one revision, in review. */
  const inReview = async (title = "title 1") => {
    const { draft, revision } = await store.create(content(title), { author: SESSION, summary: "first" });
    await store.toReview(draft.id, { by: SESSION, hash: revision.hash });
    return { id: draft.id, hash: revision.hash };
  };
  const revise = (id: string, base: number, title: string) => store.revise(id, { base, content: content(title), author: SESSION, summary: "a change" });
  /** Asks for the options and signs them. */
  const sign = async (id: string, hash: string, key = mac) => {
    const { options, content: signed } = await approvalOptions(id, { hash }, deps);
    return { signed, options, assertion: key.sign(options) as never };
  };
  const approve = async (id: string, hash: string, key = mac) => {
    const { signed, assertion } = await sign(id, hash, key);
    return approveDraft(signed, assertion, deps);
  };
  const approved = async () => {
    const made = await inReview();
    await approve(made.id, made.hash);
    return made;
  };
  const standing = (id: string) => approvalStanding(id, deps);
  /** Why the approval does not count; "it counts" when it does. */
  const why = async (id: string) => {
    const now = await standing(id);
    return now.counts ? "it counts" : now.why;
  };
  return { stateDir, clock, store, passkeys, remoteKeys, signer, deps, register, mac, draftFile, revisionFile, inReview, revise, sign, approve, approved, standing, why };
}
type World = Awaited<ReturnType<typeof world>>;

async function editJson<T = Draft>(file: string, change: (value: T) => void): Promise<void> {
  const value = JSON.parse(await readFile(file, "utf8")) as T;
  change(value);
  await writeFile(file, JSON.stringify(value));
}
const plantState = (w: World, id: string, state: DraftState) => editJson(w.draftFile(id), (d) => void (d.state = state));

/** Every file of the drafts, with its bytes as text. */
async function files(w: World): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const entry of await readdir(join(w.stateDir, "drafts"), { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) all[path] = await readFile(path, "utf8");
  }
  return all;
}

/** The message `work` is refused with; the drafts' files stay as they were. */
async function refusal(w: World, work: () => Promise<unknown>): Promise<string> {
  const before = await files(w);
  const message = await work().then(() => "it was not refused", (error: Error) => error.message);
  expect(await files(w)).toEqual(before);
  expect(message).not.toBe("it was not refused");
  return message;
}

/** `text` with one character in its middle replaced. */
const changed = (text: string) => {
  const i = Math.floor(text.length / 2);
  return `${text.slice(0, i)}${text[i] === "A" ? "B" : "A"}${text.slice(i + 1)}`;
};

describe("approveDraft", () => {
  it("approves the signed revision, and the approval counts after a restart too", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const { signed, assertion } = await w.sign(id, hash);
    expect(signed).toEqual({ draft: id, revision: 1, hash, at: new Date(w.clock.now()).toISOString() });
    w.clock.advance(60_000);
    const draft = await approveDraft(signed, assertion, w.deps);
    expect(draft).toMatchObject({ state: "approved", stateBy: OWNER, stateAt: new Date(w.clock.now()).toISOString() });
    expect(draft.approvals).toEqual([{ revision: 1, hash, at: signed.at, signature: { credentialId: w.mac.id, nonce: expect.any(String), assertion } }]);
    expect(await w.standing(id)).toEqual({ counts: true, approval: draft.approvals[0] });

    const store = new DraftStore({ stateDir: w.stateDir, clock: new FakeClock() });
    expect(await store.get(id)).toEqual(draft);
    expect(await approvalStanding(id, { store, passkeys: new PasskeyStore(passkeyFile(w.stateDir)) })).toEqual({ counts: true, approval: draft.approvals[0] });
  });

  it("refuses content that differs from what the options were issued for", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const other = await w.inReview("another");
    const cases: ReadonlyArray<readonly [Partial<DraftApprovalContent>, string]> = [
      [{ draft: other.id }, "that is not the newest revision"],
      [{ draft: other.id, hash: other.hash }, "the signature is for another draft approval"],
      [{ revision: 2 }, "the signature is for another draft approval"],
      [{ hash: other.hash }, "that is not the newest revision"],
      [{ at: new Date(w.clock.now() + 1).toISOString() }, "the signature is for another draft approval"],
    ];
    for (const [change, message] of cases) {
      const { signed, assertion } = await w.sign(id, hash);
      expect(await refusal(w, () => approveDraft({ ...signed, ...change }, assertion, w.deps))).toContain(message);
    }
  });

  it("refuses an assertion over a challenge issued for anything else", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const at = new Date(w.clock.now()).toISOString();
    // The digest is checked on the way to the options, so it has to be the content's own.
    const rawPosted = { id: "D-1" };
    const decision = { rawPosted, digest: digestOf(rawPosted), posted: { id: "D-1", options: [{ id: "yes" }] } } as unknown as Decision;
    const issued = [
      await w.signer.answerOptions(decision, "yes", ""),
      await w.signer.rulingOptions({ repo: "o/r", id: "M-00000a", text: "t", at }),
      await w.signer.rulingRetireOptions({ repo: "o/r", id: "M-00000a", reason: "r", at }),
      await w.signer.actionOptions({ kind: "update" }),
      await w.signer.promptOptions("worker", "t"),
      await w.signer.signInOptions(),
    ];
    for (const options of issued) {
      const { signed } = await w.sign(id, hash);
      expect(await refusal(w, () => approveDraft(signed, w.mac.sign(options) as never, w.deps))).toMatch(/^that challenge was issued for a .+, not a draft-approval$/);
    }
  });

  it("refuses a used, an old and an unknown challenge, another key, and a key that did not verify the user", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();

    const used = await w.sign(id, hash);
    expect(await refusal(w, () => approveDraft({ ...used.signed, revision: 2 }, used.assertion, w.deps))).toContain("another draft approval");
    expect(await refusal(w, () => approveDraft(used.signed, used.assertion, w.deps))).toContain("already used");

    const old = await w.sign(id, hash);
    w.clock.advance(120_000);
    expect(await refusal(w, () => approveDraft(old.signed, old.assertion, w.deps))).toContain("took too long");

    const own = await w.sign(id, hash);
    const forged = w.mac.sign({ challenge: Buffer.from(draftApprovalChallenge(Buffer.alloc(16), own.signed)).toString("base64url") });
    expect(await refusal(w, () => approveDraft(own.signed, forged as never, w.deps))).toContain("was not issued here");

    const stranger = await w.sign(id, hash, new SoftAuthenticator(LOCAL));
    expect(await refusal(w, () => approveDraft(stranger.signed, stranger.assertion, w.deps))).toBe("this was signed with another passkey than the registered one");
    // The registered id over another key's signature.
    const posing = await w.sign(id, hash, new SoftAuthenticator(LOCAL));
    expect(await refusal(w, () => approveDraft(posing.signed, { ...(posing.assertion as object), id: w.mac.id, rawId: w.mac.id } as never, w.deps))).toContain("does not verify");

    w.mac.userVerified = false;
    const unverified = await w.sign(id, hash);
    expect(await refusal(w, () => approveDraft(unverified.signed, unverified.assertion, w.deps))).toContain("does not verify");
    w.mac.userVerified = true;

    for (const shape of [null, "text", {}, { response: { clientDataJSON: "e30" } }]) {
      const { signed } = await w.sign(id, hash);
      expect(await refusal(w, () => approveDraft(signed, shape as never, w.deps))).toMatch(/passkey response/);
    }
  });

  it("lets one of two sets of options for a revision win, one after the other and at the same time", async () => {
    const after = await world();
    const one = await after.inReview();
    const [first, second] = [await after.sign(one.id, one.hash), await after.sign(one.id, one.hash)];
    await approveDraft(first.signed, first.assertion, after.deps);
    expect(await refusal(after, () => approveDraft(second.signed, second.assertion, after.deps))).toContain("is approved already");
    expect((await after.store.get(one.id)).approvals).toHaveLength(1);

    const beside = await world();
    const two = await beside.inReview();
    const both = [await beside.sign(two.id, two.hash), await beside.sign(two.id, two.hash)];
    beside.clock.standStill();
    const results = await Promise.allSettled(both.map((s) => approveDraft(s.signed, s.assertion, beside.deps)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await beside.store.get(two.id)).approvals).toHaveLength(1);
    expect(await beside.why(two.id)).toBe("it counts");
  });

  it("refuses when the draft was abandoned, sent back or revised after the options were issued", async () => {
    const moves: ReadonlyArray<readonly [(w: World, id: string, hash: string) => Promise<unknown>, DraftState, string]> = [
      [(w, id) => w.store.abandon(id, { by: OWNER }), "abandoned", "is abandoned, which is final"],
      [(w, id, hash) => w.store.sendBack(id, { by: OWNER, hash, reason: "no" }), "draft", "ask for its review first"],
      [(w, id) => w.revise(id, 1, "title 2"), "draft", "ask for its review first"],
    ];
    for (const [move, state, message] of moves) {
      const w = await world();
      const { id, hash } = await w.inReview();
      const { signed, assertion } = await w.sign(id, hash);
      await move(w, id, hash);
      expect(await refusal(w, () => approveDraft(signed, assertion, w.deps))).toContain(message);
      expect(await w.store.get(id)).toMatchObject({ state, approvals: [] });
    }
  });

  it("refuses the old options once the draft was sent back, also when the same revision is in review again", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const { signed, assertion } = await w.sign(id, hash);
    // The clock may step back between the two, so no time is compared.
    w.clock.advance(-1_000);
    await w.store.sendBack(id, { by: OWNER, hash, reason: "no" });
    await w.store.toReview(id, { by: SESSION, hash });
    expect(await refusal(w, () => approveDraft(signed, assertion, w.deps))).toContain("the draft was sent back since");
    w.clock.advance(-60_000);
    await w.approve(id, hash);
    expect(await w.why(id)).toBe("it counts");
  });

  it("refuses under the lock when the draft moved while the signature was checked", async () => {
    const moves: ReadonlyArray<readonly [(w: World, id: string, hash: string) => Promise<unknown>, string]> = [
      [(w, id) => w.store.abandon(id, { by: OWNER }), "is abandoned and cannot be approved"],
      [
        async (w, id) => {
          const { revision } = await w.revise(id, 1, "title 2");
          await w.store.toReview(id, { by: SESSION, hash: revision.hash });
        },
        "changed while you were approving it",
      ],
      [
        async (w, id, hash) => {
          await w.store.sendBack(id, { by: OWNER, hash, reason: "no" });
          await w.store.toReview(id, { by: SESSION, hash });
        },
        "changed while you were approving it",
      ],
      [(w, id) => plantState(w, id, "approved"), "changed while you were approving it"],
      [(w, id, hash) => w.approve(id, hash), "changed while you were approving it"],
    ];
    for (const [move, message] of moves) {
      const w = await world();
      const { id, hash } = await w.inReview();
      const { signed, assertion } = await w.sign(id, hash);
      let after = {};
      const signer = {
        verifyDraftApproval: async (...args: Parameters<Signer["verifyDraftApproval"]>) => {
          const signature = await w.signer.verifyDraftApproval(...args);
          await move(w, id, hash);
          after = await files(w);
          return signature;
        },
      } as unknown as Signer;
      await expect(approveDraft(signed, assertion, { ...w.deps, signer })).rejects.toThrow(message);
      expect(await files(w)).toEqual(after);
    }
  });

  it("takes a new signature of the same revision after the passkey was replaced, and keeps the old entry", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const [first] = (await w.store.get(id)).approvals;
    await w.passkeys.remove();
    expect(await w.why(id)).toContain("no passkey is registered");
    const next = await w.register();
    expect(await w.why(id)).toContain("signed with another passkey than the registered one");
    w.clock.advance(1_000);
    const draft = await w.approve(id, hash, next);
    expect(draft.state).toBe("approved");
    expect(draft.approvals).toHaveLength(2);
    expect(draft.approvals[0]).toEqual(first);
    expect(await w.standing(id)).toEqual({ counts: true, approval: draft.approvals[1] });
  });

  it("leaves the draft as it was when draft.json cannot be written", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const { signed, assertion } = await w.sign(id, hash);
    disk.failOn = "draft.json";
    expect(await refusal(w, () => approveDraft(signed, assertion, w.deps))).toBe("disk full");
    expect(await refusal(w, () => w.store.sendBack(id, { by: OWNER, hash, reason: "no" }))).toBe("disk full");
    disk.failOn = undefined;
    expect(await w.store.get(id)).toMatchObject({ state: "in-review", approvals: [], returns: [] });
  });
});

describe("approvalOptions", () => {
  it("refuses a draft that cannot be approved now, and says why", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const ask = (h = hash) => refusal(w, () => approvalOptions(id, { hash: h }, w.deps));
    expect(await ask(NONE)).toMatch(/not the newest revision of draft .*, which is 1; read that one/);
    await plantState(w, id, "draft");
    expect(await ask()).toContain("ask for its review first");
    for (const state of ["published", "abandoned"] as const) {
      await plantState(w, id, state);
      expect(await ask()).toContain(`is ${state}, which is final`);
    }
    await plantState(w, id, "in-review");
    await w.approve(id, hash);
    expect(await ask()).toContain("is approved already, and the approval counts");
  });

  it("refuses an old revision's hash and a damaged revision", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const { revision } = await w.revise(id, 1, "title 2");
    await w.store.toReview(id, { by: SESSION, hash: revision.hash });
    expect(await refusal(w, () => approvalOptions(id, { hash }, w.deps))).toContain("which is 2");
    await editJson<DraftRevision>(w.revisionFile(id, 2), (r) => void (r.content.title = "title 3"));
    await expect(approvalOptions(id, { hash: revision.hash }, w.deps)).rejects.toThrow(DraftDamagedError);
  });
});

describe("the draft approval of a Signer", () => {
  const signed: DraftApprovalContent = { draft: "dr-00000001", revision: 1, hash: NONE, at: "2026-12-10T12:00:00.000Z" };

  it("is refused as an owner ruling and as an action", async () => {
    const w = await world();
    const ruling = w.mac.sign(await w.signer.draftApprovalOptions(signed, 0));
    await expect(w.signer.verifyRuling({ repo: "o/r", id: "M-00000a", text: "t", at: signed.at }, ruling as never)).rejects.toThrow("issued for a draft-approval, not a ruling");
    const action = w.mac.sign(await w.signer.draftApprovalOptions(signed, 0));
    await expect(w.signer.verifyAction({ kind: "update" }, action as never)).rejects.toThrow("issued for a draft-approval, not a action");
  });

  it("signs bytes of its own, bound to all four fields", () => {
    const nonce = Buffer.alloc(16, 7);
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
    const own = hex(draftApprovalChallenge(nonce, signed));
    // The same content under the other prefixes, so only the prefix can make the difference.
    const others = [
      rulingChallenge(nonce, signed as never),
      rulingRetireChallenge(nonce, signed as never),
      promptChallenge(nonce, "worker", JSON.stringify(signed)),
      answerChallenge(nonce, { digest: NONE, posted: { id: signed.draft } } as never, "yes", ""),
      batchChallenge(nonce, signed as never),
      actionChallenge(nonce, LOCAL, { kind: "update" }),
      signInChallenge(nonce, LOCAL),
      clientApprovalChallenge(nonce, LOCAL, { clientId: "c", redirectUris: [], resource: "r", query: "q", scopes: [] }),
      draftApprovalChallenge(nonce, { ...signed, draft: "dr-00000002" }),
      draftApprovalChallenge(nonce, { ...signed, revision: 2 }),
      draftApprovalChallenge(nonce, { ...signed, hash: "1".repeat(64) }),
      draftApprovalChallenge(nonce, { ...signed, at: "2026-12-10T12:00:00.001Z" }),
    ].map(hex);
    expect(new Set([own, ...others]).size).toBe(others.length + 1);
  });

  it("is refused on a Tailscale page, and without a readable passkey on the localhost page", async () => {
    const w = await world({ passkey: false });
    const remote = new Signer({ clock: w.clock, origin: TAILNET, passkeys: w.passkeys, remoteKeys: w.remoteKeys });
    const phone = new SoftAuthenticator(TAILNET, HOST);
    await remote.register(phone.register(await remote.registrationOptions()) as never);
    const messages = async (signer: Signer) => {
      const works = [signer.draftApprovalOptions(signed, 0), signer.verifyDraftApproval(signed, phone.sign({ challenge: "abc" }) as never, 0)];
      return Promise.all(works.map((work) => work.then(() => "allowed", (error: Error) => error.message)));
    };
    for (const message of await messages(remote)) expect(message).toMatch(/only on the localhost page/);
    const missing = await messages(w.signer);
    for (const message of missing) expect(message).toMatch(/register one under Passkey in Settings on the localhost page/);
    await writeFile(passkeyFile(w.stateDir), "{");
    const unreadable = await messages(w.signer);
    for (const message of unreadable) expect(message).toMatch(/the Mac's passkey cannot be read/);
    for (const message of [...(await messages(remote)), ...missing, ...unreadable]) expect(message).not.toMatch(/ruling|answer/i);
  });
});

describe("approvalStanding", () => {
  it("names the state while the draft is not approved", async () => {
    const w = await world();
    const { id } = await w.approved();
    for (const state of ["draft", "in-review", "published", "abandoned"] as const) {
      await plantState(w, id, state);
      expect(await w.why(id)).toBe(`draft ${id} is ${state}, not approved`);
    }
  });

  it("ends an approval with a newer revision, keeps it on record and says what changed", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const { approvals } = await w.store.get(id);
    const { draft, revision } = await w.revise(id, 1, "title 2");
    expect(draft).toMatchObject({ state: "draft", approvals });
    expect(await w.why(id)).toBe(`draft ${id} is draft, not approved: revision 2 is newer than the approved revision 1`);
    const since = await changesSinceApproval(id, w.deps);
    expect(since).toMatchObject({ approval: { revision: 1, hash } });
    expect(since?.lines.join("\n")).toMatch(/title[^]*- title 1[^]*\+ title 2/);
    // Putting the state back by hand does not bring the approval back.
    await plantState(w, id, "approved");
    expect(await w.why(id)).toBe("revision 2 is newer than the approved revision 1");
    await plantState(w, id, "draft");
    await w.store.toReview(id, { by: SESSION, hash: revision.hash });
    await w.approve(id, revision.hash);
    expect(await w.why(id)).toBe("it counts");
    expect((await changesSinceApproval(id, w.deps))?.lines).toEqual([]);
  });

  it("does not count an approval that was changed in draft.json", async () => {
    type Entry = Draft["approvals"][number];
    const response = (a: Entry) => a.signature.assertion.response as Record<string, string>;
    const cases: ReadonlyArray<readonly [(a: Entry) => void, string]> = [
      [(a) => void (a.revision = 2), "the last approval names revision 2, and the newest is 1"],
      [(a) => void (a.hash = NONE), "names another hash than revision 1 has"],
      [(a) => void (a.at = "2026-12-10T12:00:01.000Z"), "the signature does not verify over this approval"],
      [(a) => void (a.signature.nonce = changed(a.signature.nonce)), "the signature does not verify over this approval"],
      [(a) => void (a.signature.nonce += "="), "the stored nonce was changed"],
      [(a) => void (response(a).signature = changed(response(a).signature ?? "")), "the signature does not verify over this approval"],
      [(a) => void (a.signature.assertion = {}), "the signature does not verify over this approval"],
      [(a) => void (a.signature.credentialId = "another"), "signed with another passkey than the registered one"],
    ];
    const w = await world();
    const { id } = await w.approved();
    const before = await readFile(w.draftFile(id), "utf8");
    for (const [change, reason] of cases) {
      await editJson(w.draftFile(id), (d) => change(d.approvals[0]!));
      expect(await w.why(id), change.toString()).toContain(reason);
      await writeFile(w.draftFile(id), before);
    }
    expect(await w.why(id)).toBe("it counts");
    await editJson(w.draftFile(id), (d) => void (d.approvals = []));
    expect(await w.why(id)).toBe(`draft ${id} has no approval on record`);
  });

  it("does not count another draft's approval", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const other = await w.inReview();
    const [approval] = (await w.store.get(id)).approvals;
    await plantState(w, other.id, "approved");
    await editJson(w.draftFile(other.id), (d) => void (d.approvals = [approval!]));
    expect(other.hash).not.toBe(hash);
    expect(await w.why(other.id)).toContain("names another hash than revision 1 has");
    await editJson(w.draftFile(other.id), (d) => void (d.approvals[0]!.hash = other.hash));
    expect(await w.why(other.id)).toContain("does not verify over this approval");
  });

  it("does not count without the registered passkey, and never falls back to the public copy", async () => {
    const w = await world();
    const { id } = await w.approved();
    const file = passkeyFile(w.stateDir);
    const record = JSON.parse(await readFile(file, "utf8")) as object;
    expect(JSON.parse(await readFile(ownerKeyFile(w.stateDir), "utf8"))).toMatchObject({ id: w.mac.id });
    // The registered id over another key.
    await writeFile(file, JSON.stringify({ ...record, publicKey: new SoftAuthenticator(LOCAL).publicKey }));
    expect(await w.why(id)).toContain("the signature does not verify over this approval");
    await writeFile(file, "{");
    expect(await w.why(id)).toContain("the Mac's passkey cannot be read");
    await rm(file);
    expect(await w.why(id)).toContain("no passkey is registered");
    // A folder in its place cannot be read, whoever runs the test.
    await mkdir(file);
    expect(await w.why(id)).toContain("the Mac's passkey cannot be read");
  });

  it("counts only a signature made on http://localhost, whatever the port", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const at = new Date(w.clock.now()).toISOString();
    const signOn = async (origin: string) => {
      const nonce = Buffer.alloc(16, 3);
      const challenge = Buffer.from(draftApprovalChallenge(nonce, { draft: id, revision: 1, hash, at })).toString("base64url");
      const assertion = w.mac.sign({ challenge }, { origin });
      await editJson(w.draftFile(id), (d) => void (d.approvals = [{ revision: 1, hash, at, signature: { credentialId: w.mac.id, nonce: nonce.toString("base64url"), assertion: { ...assertion } } }]));
      return w.why(id);
    };
    for (const origin of ["http://localhost", "http://localhost:7000"]) expect(await signOn(origin), origin).toBe("it counts");
    for (const origin of [TAILNET, `https://${HOST}`, "https://localhost", "http://localhost.example.com", "http://127.0.0.1:6767", ""]) {
      expect(await signOn(origin), origin).toContain("not signed on the localhost page");
    }
  });

  it("gives the damaged error for an edited revision, and does not count one rewritten to match itself", async () => {
    const w = await world();
    const { id } = await w.approved();
    await editJson<DraftRevision>(w.revisionFile(id, 1), (r) => void (r.content.title = "title 2"));
    await expect(w.standing(id)).rejects.toThrow(DraftDamagedError);
    let hash = "";
    await editJson<DraftRevision>(w.revisionFile(id, 1), (r) => void (r.hash = hash = revisionHash(r)));
    await editJson(w.draftFile(id), (d) => void (d.revisions[0]!.hash = hash));
    expect((await w.store.revision(id)).content.title).toBe("title 2");
    expect(await w.why(id)).toContain("names another hash");
    await expect(changesSinceApproval(id, w.deps)).rejects.toThrow("cannot say what changed since");
    await editJson(w.draftFile(id), (d) => void (d.approvals[0]!.hash = hash));
    expect(await w.why(id)).toContain("does not verify over this approval");
  });

  it("knows no change since an approval that never was", async () => {
    const w = await world();
    const { id } = await w.inReview();
    expect(await changesSinceApproval(id, w.deps)).toBeUndefined();
  });
});

describe("sendBack", () => {
  it("takes a draft from review back to draft and keeps the reason as given", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    w.clock.advance(1_000);
    const at = new Date(w.clock.now()).toISOString();
    const reason = ` Too big.\n\nSplit it.${"x".repeat(3_979)}\n`;
    expect(reason).toHaveLength(4_000);
    const draft = await w.store.sendBack(id, { by: OWNER, hash, reason });
    expect(draft).toMatchObject({ state: "draft", stateAt: at, stateBy: OWNER, returns: [{ revision: 1, hash, at, reason }] });
    expect(await w.store.get(id)).toEqual(draft);
    await w.store.toReview(id, { by: SESSION, hash });
    expect((await w.store.sendBack(id, { by: OWNER, hash, reason: "again" })).returns.map((r) => r.reason)).toEqual([reason, "again"]);
  });

  it("refuses a session, another state, another hash and a bad reason, and never repeats the reason", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const send = (change: Partial<Parameters<DraftStore["sendBack"]>[1]> = {}) => refusal(w, () => w.store.sendBack(id, { by: OWNER, hash, reason: MARKER, ...change }));
    const messages = [await send({ by: SESSION }), await send({ hash: NONE }), await send({ reason: " \n\t" }), await send({ reason: MARKER.padEnd(4_001, "x") })];
    expect(messages[0]).toBe("only the owner sends a draft back");
    expect(messages[1]).toContain("not the newest revision");
    expect(messages[2]).toContain("reason: must not be empty");
    expect(messages[3]).toContain("reason: Too big");
    for (const state of ["draft", "approved", "published", "abandoned"] as const) {
      await plantState(w, id, state);
      const message = await send();
      expect(message).toContain(`is ${state}; only one in review is sent back`);
      messages.push(message);
    }
    expect(messages.join("\n")).not.toContain(MARKER);
  });
});

it("reads a draft.json without approvals and returns, and adds them with the next write", async () => {
  const w = await world();
  const { id } = await w.inReview();
  await editJson<Partial<Draft>>(w.draftFile(id), (d) => {
    delete d.approvals;
    delete d.returns;
  });
  expect(await w.store.get(id)).toMatchObject({ state: "in-review", approvals: [], returns: [] });
  await w.revise(id, 1, "title 2");
  expect(JSON.parse(await readFile(w.draftFile(id), "utf8"))).toMatchObject({ approvals: [], returns: [] });
});
