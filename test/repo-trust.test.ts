import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createInbox, klyroFiles, trackRegistry } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { digestOf, isRepoTrustDecision, postProblems } from "../src/decisions/model.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { guardBash } from "../src/plugin/hooks.js";
import { expiryReason, FOLDER_TRUST_KINDS, folderTrustApplies, folderTrustSource, REPO_TRUST_MS, repoTrustBase, repoTrustDecisionId, repoTrustQuestion, STANDING_EFFECT, type StandingApproval, standingApproval } from "../src/pipeline/repo-trust.js";
import type { RuntimeKind } from "../src/runtimes/index.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ID = repoTrustDecisionId("o/r");
const MIN = 60_000;

/** The effect text of the option that grants the approval. */
const EFFECT =
  "One signed answer lets the clerk answer the prompt for this repo's new worker folders for 30 days, with no new question each time. It holds for workers on Claude Code and on Codex CLI. Every folder still passes all of today's checks: Klyro's own worktree, a live worker record, the real prompt. The clerk does not trust a folder that holds project settings files of the worker's own runtime: on Claude Code it asks you, on Codex CLI you answer in the session's window. You can revoke it from the inbox or the CLI. Klyro writes neither Claude Code's nor your own Codex files for it.";

async function world() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const tracks = trackRegistry(paths);
  await tracks.add(parseTicketRef("o/r#1"), new Date(clock.now()));
  const deps = {
    env: {},
    paths,
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    clock,
  };
  const passkeys = new PasskeyStore(klyroFiles.passkey(paths.stateDir));
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const inbox = async () => (await createInbox(deps)).inbox;
  const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock });

  /** Runs `klyro …`; resolves with its output, rejects with its error. */
  const klyro = async (...args: string[]) => {
    let output = "";
    let failed = false;
    const program = buildProgram({
      ...deps,
      out: (text) => {
        output += text;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 0,
      stdin: async () => "",
      untilStopped: async () => {},
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return failed ? `${output}[failed]` : output;
  };
  /** The owner's passkey-signed answer, given on the page. */
  const signature = async (id: string, chosen: string) => {
    const decision = await store.get(id);
    const options = await signer.answerOptions(decision, chosen, "");
    return signer.verifyAnswer(decision, chosen, "", key.sign(options) as never);
  };
  const sign = async (id: string, chosen: string) => store.answer(id, { chosen, by: "page", signature: await signature(id, chosen) });
  const file = (id: string) => join(paths.stateDir, "decisions", `${id}.json`);
  const readJson = async (id: string) => JSON.parse(await readFile(file(id), "utf8"));
  const writeJson = (id: string, value: unknown) => writeFile(file(id), JSON.stringify(value));
  const approval = async (repo = "o/r") => standingApproval(await inbox(), repo, clock.now());
  /** Sets `gates.folderTrust` in the owner's config. */
  const list = async (...repos: string[]) => {
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ gates: { folderTrust: repos } }));
  };
  return { list, paths, clock, tracks, store, signer, key, inbox, klyro, signature, sign, file, readJson, writeJson, approval };
}

describe("klyro repo-trust ask", () => {
  it("posts a signed-only loosen-access decision for both runtimes, with every text of it", async () => {
    const w = await world();
    const out = await w.klyro("repo-trust", "ask", "o/r");
    const [id, posted] = out.trim().split("\n");
    expect(id).toMatch(/^repo-trust-[0-9a-f]{16}$/);
    expect(id).toBe(ID);
    expect(posted).toMatch(/^Posted\. Sign it in the inbox:/);
    const json = await w.readJson(ID);
    expect(json.posted).toMatchObject({
      askFirst: "loosen-access",
      session: "clerk",
      track: "o/r#1",
      repoTrust: { repo: "o/r", expiresAt: new Date(w.clock.now() + 30 * 24 * 60 * MIN).toISOString(), runtimes: ["claude-code", "codex"] },
    });
    expect(json.posted.ticket).toBeUndefined();
    expect(json.posted.options.map((o: { id: string }) => o.id)).toEqual(["standing", "ask-each-time"]);
    expect(json.posted.options[0].effect).toBe(EFFECT);
    expect(STANDING_EFFECT).toBe(EFFECT);
    const evidence = json.posted.evidence.map((e: { fact: string }) => e.fact).join("\n");
    for (const text of [json.posted.why, evidence, json.posted.options[0].effect]) {
      expect(text).toContain("Claude Code");
      expect(text).toContain("Codex");
    }
    expect(evidence).toContain("On Claude Code, a folder holding .claude/settings.json, .claude/settings.local.json or .mcp.json still asks you.");
    expect(evidence).toContain("On Codex CLI, which trusts the whole clone, the clerk looks in the folder and in Klyro's clone of the repo. While either holds .codex/config.toml, .codex/hooks.json, .codex/rules or .codex/agents, it");
    expect(json.posted.options[0].example).toContain("the worktree of a worker on Claude Code whose branch adds .mcp.json asks you");
    expect(json.posted.recommendedBecause).toMatch(/repo-level-folder-trust.*codex-folder-trust-approvals/);
    expect(json.posted.meanwhile).toBe(
      "The clerk asks you for each worker folder until you sign; from then on it uses this approval, and the 30 days run from when this was asked.",
    );
  });

  it("is always signed, even on a track that turned signatures off", async () => {
    const w = await world();
    await w.tracks.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    await w.klyro("repo-trust", "ask", "o/r");
    expect((await (await w.inbox()).view(ID)).needsSignature).toBe(true);
    await expect(w.klyro("decision", "answer", ID, "standing")).rejects.toThrow(/asks before "loosen-access"/);
  });

  it("refuses bad arguments and tracks", async () => {
    const w = await world();
    await w.tracks.add(parseTicketRef("o/s#1"), new Date(w.clock.now()));
    await expect(w.klyro("repo-trust", "ask", "nope")).rejects.toThrow('"nope" is not owner/repo');
    await expect(w.klyro("repo-trust", "ask", "o/..")).rejects.toThrow('"o/.." is not owner/repo');
    await expect(w.klyro("repo-trust", "ask", "x/y")).rejects.toThrow("no registered track is in x/y; name one with --track <owner/repo#n>");
    await expect(w.klyro("repo-trust", "ask", "o/r", "--track", "o/r#9")).rejects.toThrow("o/r#9 is not a registered track");
    await expect(w.klyro("repo-trust", "ask", "o/r", "--track", "o/s#1")).rejects.toThrow("o/s#1 is not in o/r");
    expect(await w.store.latest(ID)).toBeUndefined();
  });

  it("refuses while one is open, active or answered ask-each-time", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await expect(w.klyro("repo-trust", "ask", "o/r")).rejects.toThrow(new RegExp(`^${ID} already asks about o/r; answer it at http://localhost:\\d+/inbox$`));
    await w.sign(ID, "standing");
    await expect(w.klyro("repo-trust", "ask", "o/r")).rejects.toThrow(`${ID} already lets the clerk trust new worker folders of o/r until `);
    await w.sign(ID, "ask-each-time");
    await expect(w.klyro("repo-trust", "ask", "o/r")).rejects.toThrow(`${ID}: you chose to be asked for each folder; change that answer in the inbox`);
    expect((await w.store.get(ID)).status).toBe("answered");
    expect(await w.store.latest(ID)).toMatchObject({ posted: { id: ID } });
  });

  it("asks again after a revoke, and after expiry withdraws the old one first", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "standing");
    await w.klyro("repo-trust", "revoke", "o/r");
    expect((await w.klyro("repo-trust", "ask", "o/r")).split("\n")[0]).toBe(`${ID}-2`);
    // The first one still carries a valid signed standing answer, but only the latest counts.
    expect((await (await w.inbox()).view(ID)).signature.state).toBe("signed");
    expect(await w.approval()).toEqual({ state: "open", id: `${ID}-2` });
    await w.sign(`${ID}-2`, "standing");
    expect(await w.approval()).toMatchObject({ state: "active", id: `${ID}-2` });

    w.clock.advance(REPO_TRUST_MS);
    expect((await w.klyro("repo-trust", "ask", "o/r")).split("\n")[0]).toBe(`${ID}-3`);
    expect(await w.store.get(`${ID}-2`)).toMatchObject({ status: "withdrawn", withdrawn: { reason: "asked again" } });
    expect(await w.approval()).toEqual({ state: "open", id: `${ID}-3` });
  });

  it("withdraws an unsigned answer before asking again", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.store.answer(ID, { chosen: "standing", by: "page" });
    expect(await w.approval()).toMatchObject({ state: "not-signed" });
    expect((await w.klyro("repo-trust", "ask", "o/r")).split("\n")[0]).toBe(`${ID}-2`);
    expect((await w.store.get(ID)).withdrawn?.reason).toBe("asked again");
  });
});

describe("posting one", () => {
  it("refuses klyro decision post and a session's post", async () => {
    const w = await world();
    const question = repoTrustQuestion("o/r", "o/r#1", w.clock.now());
    const message = "only Klyro asks for a standing folder-trust approval (klyro repo-trust ask); a session cannot post one";
    const input = join(w.paths.stateDir, "q.json");
    await writeFile(input, JSON.stringify(question));
    await expect(w.klyro("decision", "post", "--file", input)).rejects.toThrow(message);
    // The id prefix alone is refused too.
    const { repoTrust: _rt, ...bare } = question;
    await expect((await w.inbox()).post(bare)).rejects.toThrow(message);
    expect(await w.store.latest(ID)).toBeUndefined();
  });

  it("reports each broken rule", () => {
    const question = repoTrustQuestion("o/r", "o/r#1", Date.UTC(2026, 0, 1));
    expect(postProblems(question)).toEqual([]);
    expect(postProblems({ ...question, session: "worker-x" })).toContain('session: a repo-trust decision is posted by "clerk"');
    expect(postProblems({ ...question, askFirst: "merge" })).toContain('askFirst: a repo-trust decision asks before "loosen-access"');
    expect(postProblems({ ...question, ticket: "o/r#2" })).toContain("ticket: a repo-trust decision names no ticket");
    expect(postProblems({ ...question, pr: "o/r#3" })).toContain("pr: a repo-trust decision names no pr");
    expect(postProblems({ ...question, id: "trust-x" })).toContain('id: a repo-trust decision has an id that starts with "repo-trust-"');
    const { repoTrust: _rt, ...bare } = question;
    expect(postProblems({ ...bare, id: "repo-trust-x" })).toContain('repoTrust: a decision whose id starts with "repo-trust-" has repoTrust');
    expect(postProblems({ ...question, repoTrust: { ...question.repoTrust, repo: "o/.." } }).length).toBeGreaterThan(0);
    expect(postProblems({ ...question, repoTrust: { ...question.repoTrust, repo: "O/R" } }).length).toBeGreaterThan(0);
    for (const runtimes of [[], ["gemini"], ["codex", "codex"]]) {
      expect(postProblems({ ...question, repoTrust: { ...question.repoTrust, runtimes } }).length, JSON.stringify(runtimes)).toBeGreaterThan(0);
    }
  });
});

describe("standingApproval", () => {
  it("goes from none to open to active, and follows a changed answer", async () => {
    const w = await world();
    expect(await w.approval()).toEqual({ state: "none" });
    await w.klyro("repo-trust", "ask", "o/r");
    expect(await w.approval()).toEqual({ state: "open", id: ID });
    const signed = await w.sign(ID, "standing");
    const expiresAt = new Date(w.clock.now() + REPO_TRUST_MS).toISOString();
    expect(await w.approval()).toEqual({ state: "active", id: ID, repo: "o/r", signedAt: signed.answer?.at, expiresAt, runtimes: ["claude-code", "codex"] });
    expect(await w.approval("O/R")).toMatchObject({ state: "active" });
    expect(await w.approval("o/s")).toEqual({ state: "none" });
    w.clock.advance(MIN);
    const changed = await w.sign(ID, "ask-each-time");
    expect(await w.approval()).toEqual({ state: "ask-each-time", id: ID, at: changed.answer?.at });
  });

  it("expires exactly at expiresAt, and on a term longer than 30 days", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "standing");
    const expiresAt = new Date(w.clock.now() + REPO_TRUST_MS).toISOString();
    w.clock.advance(REPO_TRUST_MS - MIN);
    expect(await w.approval()).toMatchObject({ state: "active" });
    w.clock.advance(MIN);
    expect(await w.approval()).toEqual({ state: "expired", id: ID, expiresAt });

    const l = await world();
    await l.klyro("repo-trust", "ask", "o/r");
    const json = await l.readJson(ID);
    const longer = new Date(l.clock.now() + REPO_TRUST_MS + MIN).toISOString();
    json.posted.repoTrust.expiresAt = longer;
    json.digest = digestOf(json.posted);
    await l.writeJson(ID, json);
    await l.sign(ID, "standing");
    expect((await (await l.inbox()).view(ID)).signature.state).toBe("signed");
    expect(await l.approval()).toEqual({ state: "expired", id: ID, expiresAt: longer });
  });

  it("never counts an unsigned, copied or batch signature", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    const answer = { chosen: "standing", note: "", at: new Date(w.clock.now()).toISOString(), by: "page" };
    const forge = async (extra: Record<string, unknown>) => {
      const json = await w.readJson(ID);
      await w.writeJson(ID, { ...json, status: "answered", answer: { ...answer, ...extra } });
    };
    await forge({});
    expect(await w.approval()).toMatchObject({ state: "not-signed", why: "the answer is not signed" });

    // A signature over another repository's approval.
    await w.tracks.add(parseTicketRef("o/s#1"), new Date(w.clock.now()));
    await w.klyro("repo-trust", "ask", "o/s");
    const other = await w.signature(repoTrustDecisionId("o/s"), "standing");
    await forge({ signature: other });
    expect(await w.approval()).toMatchObject({ state: "not-signed" });

    // Its own valid signature, dressed up as a batch answer.
    await forge({});
    const own = await w.signature(ID, "standing");
    await forge({ signature: { ...own, batch: [{ id: ID, digest: (await w.store.get(ID)).digest, chosen: "standing" }] } });
    expect(await w.approval()).toMatchObject({ state: "not-signed", why: "a batch answer counts only on a trust decision" });
    // The same signature without the batch counts.
    await forge({ signature: own });
    expect(await w.approval()).toMatchObject({ state: "active" });
  });

  it("gives other-repo when the latest decision names another repository", async () => {
    const w = await world();
    const question = repoTrustQuestion("o/s", "o/r#1", w.clock.now());
    await (await w.inbox()).post({ ...question, id: ID }, { clerk: true });
    await w.sign(ID, "standing");
    expect(await w.approval()).toEqual({ state: "other-repo", id: ID, names: "o/s" });
  });
});

describe("what an approval covers", () => {
  /** An active approval of o/r as Klyro posted and signed it before `runtimes`. */
  async function old() {
    const w = await world();
    const { repoTrust, ...question } = repoTrustQuestion("o/r", "o/r#1", w.clock.now());
    await (await w.inbox()).post({ ...question, repoTrust: { repo: repoTrust.repo, expiresAt: repoTrust.expiresAt } }, { clerk: true });
    await w.sign(ID, "standing");
    return w;
  }

  it("is Claude Code alone without runtimes, and the field added by hand breaks the signature", async () => {
    const w = await old();
    const json = await w.readJson(ID);
    expect(json.posted.repoTrust).not.toHaveProperty("runtimes");
    expect((await (await w.inbox()).view(ID)).signature.state).toBe("signed");
    expect(await w.approval()).toMatchObject({ state: "active", runtimes: ["claude-code"] });
    json.posted.repoTrust.runtimes = ["claude-code", "codex"];
    await w.writeJson(ID, json);
    expect(await w.approval()).toMatchObject({ state: "not-signed" });
    // Nor does it with the digest made to match.
    await w.writeJson(ID, { ...json, digest: digestOf(json.posted) });
    expect(await w.approval()).toMatchObject({ state: "not-signed" });
  });

  it("shows in list, and in what ask refuses with", async () => {
    const both = await world();
    await both.klyro("repo-trust", "ask", "o/r");
    await both.sign(ID, "standing");
    await both.list("o/r");
    expect(await both.klyro("repo-trust", "list")).toMatch(/^o\/r  ACTIVE  .*, covers Claude Code and Codex CLI\n$/);
    await expect(both.klyro("repo-trust", "ask", "o/r")).rejects.toThrow(/ of o\/r until [\d-]+T[\d:.]+Z$/);

    const one = await old();
    expect(await one.klyro("repo-trust", "list")).toMatch(/^o\/r  ACTIVE  .*, covers Claude Code\n$/);
    await one.list("o/r");
    expect((await one.klyro("repo-trust", "list")).split("\n")[1]).toBe(
      `gates.folderTrust lists o/r: it covers its workers on Codex CLI, which ${ID} does not; remove it from that list to stop it`,
    );
    await expect(one.klyro("repo-trust", "ask", "o/r")).rejects.toThrow(
      "It covers Claude Code only: to ask for Claude Code and Codex CLI, run `klyro repo-trust revoke o/r` and then `klyro repo-trust ask o/r`; until the new one is signed, the clerk asks for each folder",
    );
  });

  it("decides with the list, per runtime kind, what lets the clerk trust a folder", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const active = (runtimes: readonly RuntimeKind[]) => ({ state: "active", id: ID, repo: "o/r", signedAt: at, expiresAt: at, runtimes }) as const;
    const source = (listed: string[], approval: StandingApproval, kind: RuntimeKind) => folderTrustSource(listed, "o/r", approval, kind)?.kind;
    for (const kind of FOLDER_TRUST_KINDS) {
      expect(source(["o/r"], active(["claude-code", "codex"]), kind)).toBe("approval");
      expect(source(["o/r"], { state: "none" }, kind)).toBe("gate");
      expect(source(["o/r"], { state: "open", id: ID }, kind)).toBeUndefined();
    }
    expect(source([], active(["claude-code"]), "codex")).toBeUndefined();
    expect(source(["o/r"], active(["claude-code"]), "codex")).toBe("gate");
    expect(source(["o/r"], active(["claude-code"]), "claude-code")).toBe("approval");
    // A kind the owner decided nothing about, even one an approval names.
    expect(source(["o/r"], active(["local-pi"]), "local-pi")).toBeUndefined();
    expect(source(["o/r"], { state: "none" }, "local-pi")).toBeUndefined();
  });
});

describe("a revoked approval that only ran out", () => {
  /** An approval of o/r posted now, answered as `answer` does, and its end. */
  async function asked(answer?: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>) {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await answer?.(w);
    const expiresAt = (await w.store.get(ID)).posted.repoTrust?.expiresAt ?? "";
    return { w, expiresAt };
  }
  const signed = () => asked((w) => w.sign(ID, "standing"));

  it("is expired only for a signed approval withdrawn for its end, at or after it", async () => {
    const { w, expiresAt } = await signed();
    w.clock.time = Date.parse(expiresAt);
    await w.store.withdraw(ID, expiryReason(expiresAt));
    expect(expiryReason(expiresAt)).toBe(`expired at ${expiresAt}`);
    expect(await w.approval()).toMatchObject({ state: "revoked", id: ID, reason: `expired at ${expiresAt}`, expired: true });
    // The same reason before that time.
    w.clock.time = Date.parse(expiresAt) - 1;
    expect(await w.approval()).toMatchObject({ state: "revoked", expired: false });
  });

  it("is not expired after klyro repo-trust revoke or another reason, even past its end", async () => {
    const revoked = await signed();
    await revoked.w.klyro("repo-trust", "revoke", "o/r");
    const other = await signed();
    await other.w.store.withdraw(ID, "x");
    for (const { w, expiresAt } of [revoked, other]) {
      w.clock.time = Date.parse(expiresAt);
      expect(await w.approval()).toMatchObject({ state: "revoked", expired: false });
    }
  });

  it("is not expired without the owner's signed standing answer for this repository", async () => {
    const badSignature = async (w: Awaited<ReturnType<typeof world>>) => {
      await w.sign(ID, "standing");
      const json = await w.readJson(ID);
      json.answer.signature.credentialId = "another-key";
      await w.writeJson(ID, json);
    };
    for (const answer of [undefined, (w: Awaited<ReturnType<typeof world>>) => w.store.answer(ID, { chosen: "standing", by: "page" }), badSignature, (w: Awaited<ReturnType<typeof world>>) => w.sign(ID, "ask-each-time")]) {
      const { w, expiresAt } = await asked(answer);
      w.clock.time = Date.parse(expiresAt);
      await w.store.withdraw(ID, expiryReason(expiresAt));
      expect(await w.approval()).toMatchObject({ state: "revoked", expired: false });
    }

    const w = await world();
    const question = repoTrustQuestion("o/s", "o/r#1", w.clock.now());
    await (await w.inbox()).post({ ...question, id: ID }, { clerk: true });
    await w.sign(ID, "standing");
    w.clock.time = Date.parse(question.repoTrust.expiresAt);
    await w.store.withdraw(ID, expiryReason(question.repoTrust.expiresAt));
    expect(await w.approval()).toMatchObject({ state: "revoked", expired: false });
  });

  it("decides with the list whether the gate applies", () => {
    const id = ID;
    const at = "2026-12-01T00:00:00.000Z";
    const applies = [{ state: "none" }, { state: "expired", id, expiresAt: at }, { state: "revoked", id, at, reason: "", expired: true }] as const;
    const asks = [
      { state: "revoked", id, at, reason: "", expired: false },
      { state: "open", id },
      { state: "not-signed", id, why: "" },
      { state: "ask-each-time", id, at },
      { state: "other-repo", id, names: "o/s" },
      { state: "active", id, repo: "o/r", signedAt: at, expiresAt: at, runtimes: ["claude-code", "codex"] },
    ] as const;
    for (const state of applies) {
      expect(folderTrustApplies(["o/r"], "o/r", state), state.state).toBe(true);
      for (const listed of [[], ["o/other"]]) expect(folderTrustApplies(listed, "o/r", state), state.state).toBe(false);
    }
    for (const state of asks) expect(folderTrustApplies(["o/r"], "o/r", state), state.state).toBe(false);
  });
});

describe("gates.folderTrust in the commands", () => {
  const line = (repo: string) => `gates.folderTrust lists ${repo}: the clerk still trusts its new worker folders; remove it from that list to stop it\n`;
  const NOTHING = "No standing folder-trust approval for o/r to revoke.\n";

  it("adds a line per repository the gate applies to, in the list's order", async () => {
    const w = await world();
    await w.list("o/z", "o/r");
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe(`${NOTHING}${line("o/r")}`);
    expect(await w.klyro("repo-trust", "revoke", "O/R")).toBe(`${NOTHING}${line("o/r")}`);
    expect(await w.klyro("repo-trust", "list")).toBe(`No standing folder-trust approvals.\n${line("o/z")}${line("o/r")}`);
  });

  it("adds nothing for a repository not listed, or one the owner answered ask-each-time", async () => {
    const other = await world();
    await other.list("o/s");
    expect(await other.klyro("repo-trust", "revoke", "o/r")).toBe(NOTHING);
    const w = await world();
    await w.list("o/r");
    await w.klyro("repo-trust", "ask", "o/r");
    const signed = await w.sign(ID, "ask-each-time");
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe(NOTHING);
    expect(await w.klyro("repo-trust", "list")).toBe(`o/r  ASK EACH TIME  ${ID}  since ${signed.answer?.at}\n`);
  });

  it("adds nothing after it revoked an approval, one past its end included", async () => {
    for (const past of [false, true]) {
      const w = await world();
      await w.list("o/r");
      await w.klyro("repo-trust", "ask", "o/r");
      await w.sign(ID, "standing");
      if (past) w.clock.advance(REPO_TRUST_MS);
      expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe(`Revoked ${ID}. The clerk asks you for each new worker folder of o/r again.\n`);
    }
  });
});

describe("klyro repo-trust revoke", () => {
  it("revokes an active approval once, and klyro decision withdraw revokes too", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "standing");
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe(`Revoked ${ID}. The clerk asks you for each new worker folder of o/r again.\n`);
    expect(await w.approval()).toMatchObject({ state: "revoked", id: ID, reason: "revoked by the owner (klyro repo-trust revoke)" });
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe("No standing folder-trust approval for o/r to revoke.\n");

    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(`${ID}-2`, "standing");
    await w.klyro("decision", "withdraw", `${ID}-2`, "--reason", "x");
    expect(await w.approval()).toMatchObject({ state: "revoked", id: `${ID}-2`, reason: "x" });
  });

  it("says so when there is nothing to revoke", async () => {
    const w = await world();
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe("No standing folder-trust approval for o/r to revoke.\n");
  });

  it("leaves the owner's ask-each-time answer, so ask stays refused", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "ask-each-time");
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe("No standing folder-trust approval for o/r to revoke.\n");
    // Nor can klyro decision withdraw clear it, so a manager cannot ask again what the owner declined.
    await expect(w.klyro("decision", "withdraw", ID, "--reason", "x")).rejects.toThrow(`${ID}: the owner chose to be asked for each folder; only they change that answer, in the inbox`);
    expect((await w.store.get(ID)).status).toBe("answered");
    await expect(w.klyro("repo-trust", "ask", "o/r")).rejects.toThrow("you chose to be asked for each folder");
  });

  it("checks the declined answer under the store's lock, on the answer as it is then", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    // The answer lands after a caller read the decision as open: the store still sees it.
    await w.sign(ID, "ask-each-time");
    await expect(w.store.withdraw(ID, "x", { keepDeclined: true })).rejects.toThrow(`${ID}: the owner chose to be asked for each folder`);
    expect((await w.store.get(ID)).status).toBe("answered");
    // Without the option the store withdraws as before.
    expect((await w.store.withdraw(ID, "x")).status).toBe("withdrawn");
  });

  it("withdraws an ask-each-time answer whose signature no longer verifies, as not-signed, on ask and on revoke", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "ask-each-time");
    // As after the owner replaced the passkey that signed it.
    const json = await w.readJson(ID);
    json.answer.signature.credentialId = "another-key";
    await w.writeJson(ID, json);
    expect(await w.approval()).toMatchObject({ state: "not-signed" });
    expect((await w.klyro("repo-trust", "ask", "o/r")).split("\n")[0]).toBe(`${ID}-2`);
    expect((await w.store.get(ID)).withdrawn?.reason).toBe("asked again");

    await w.sign(`${ID}-2`, "ask-each-time");
    const second = await w.readJson(`${ID}-2`);
    second.answer.signature.credentialId = "another-key";
    await w.writeJson(`${ID}-2`, second);
    expect(await w.klyro("repo-trust", "revoke", "o/r")).toBe(`Revoked ${ID}-2. The clerk asks you for each new worker folder of o/r again.\n`);
  });

  it("never withdraws an answer given after the caller read the decision", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    const read = await w.store.get(ID);
    await w.sign(ID, "ask-each-time");
    await expect(w.store.withdraw(ID, "asked again", { answerAt: read.answer?.at })).rejects.toThrow(`${ID} was answered since it was read; run the command again`);
    expect((await w.store.get(ID)).status).toBe("answered");
  });

  it("finds an id's base", () => {
    expect(repoTrustBase(ID)).toBe(ID);
    expect(repoTrustBase(`${ID}-12`)).toBe(ID);
    expect(repoTrustBase(`${ID}x`)).toBeUndefined();
    expect(repoTrustBase("trust-0123456789abcdef")).toBeUndefined();
  });
});

describe("never acted on", () => {
  it("refuses store.acted and klyro decision acted", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "standing");
    await expect(w.store.acted(ID, "standing")).rejects.toThrow(`${ID} is a standing folder-trust approval; it is never marked acted on`);
    await expect(w.klyro("decision", "acted", ID, "standing")).rejects.toThrow(/never marked acted on/);
    expect((await w.store.get(ID)).acted).toBeUndefined();
    expect(isRepoTrustDecision(await w.store.get(ID))).toBe(true);
  });
});

describe("klyro repo-trust list", () => {
  it("lists each repository's state", async () => {
    const w = await world();
    expect(await w.klyro("repo-trust", "list")).toBe("No standing folder-trust approvals.\n");
    await w.klyro("repo-trust", "ask", "o/r");
    await w.sign(ID, "standing");
    const expiresAt = new Date(w.clock.now() + REPO_TRUST_MS).toISOString();
    const active = await w.klyro("repo-trust", "list");
    expect(active.startsWith(`o/r  ACTIVE  ${ID}`)).toBe(true);
    expect(active).toContain(`expires ${expiresAt}`);
    await w.klyro("repo-trust", "revoke", "o/r");
    expect(await w.klyro("repo-trust", "list")).toMatch(new RegExp(`^o/r  REVOKED  ${ID}  `));
  });
});

describe("the answer's event", () => {
  it("tells the manager there is nothing to do", async () => {
    const w = await world();
    await w.klyro("repo-trust", "ask", "o/r");
    const appended: Array<{ detail?: string }> = [];
    const passkeys = new PasskeyStore(klyroFiles.passkey(w.paths.stateDir));
    const inbox = new Inbox({
      store: w.store,
      passkeys,
      registry: w.tracks,
      events: { append: async (_ref: unknown, events: readonly { detail?: string }[]) => void appended.push(...events) } as never,
      blindPick: async () => ({ state: "failed", error: "off" }),
      url: "http://localhost:6767/inbox",
      now: () => w.clock.now(),
    });
    const decision = await w.store.get(ID);
    const options = await w.signer.answerOptions(decision, "standing", "");
    await inbox.answer(ID, { chosen: "standing", by: "page", assertion: w.key.sign(options) as never }, w.signer);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.detail).toContain("for the standing folder-trust approval of o/r");
    expect(appended[0]?.detail).toContain("nothing to do");
  });
});

describe("who may run it", () => {
  it("denies it to a worker, in its settings and its guard", () => {
    expect(WORKER_DENY).toContain("klyro repo-trust *");
    for (const command of ["klyro repo-trust ask o/r", "klyro repo-trust revoke o/r", "klyro repo-trust list"]) {
      expect(guardBash(command, "worker")).toBeDefined();
    }
  });

  it("lets the manager run it", () => {
    expect(guardBash("klyro repo-trust ask o/r", "manager")).toBeUndefined();
  });

  it("is in the manager playbook as the owner's to end", async () => {
    const skill = await readFile(join(import.meta.dirname, "..", "plugin", "skills", "manager", "SKILL.md"), "utf8");
    expect(skill).toContain("A `repo-trust-` decision is the owner's standing approval: never withdraw it or mark it acted on.");
  });

  it("writes no file of its own", async () => {
    for (const path of ["src/pipeline/repo-trust.ts", "src/commands/repo-trust.ts"]) {
      const text = await readFile(join(import.meta.dirname, "..", path), "utf8");
      expect(text).not.toMatch(/writeFile|appendFile|mkdir|symlink|rename|copyFile|\.claude\.json/);
    }
  });
});
