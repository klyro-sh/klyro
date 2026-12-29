/** The merge question about a pull request of the triage, which is on no track (SPEC "Decision inbox"). */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { formatDecision } from "../src/commands/decisions.js";
import { triageMergeRulesReader } from "../src/config.js";
import { trackRegistry } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { isTriageQuestion, parseDecision, postProblems } from "../src/decisions/model.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { isAnyClerkMergeQuestion, isTicketMergeQuestion } from "../src/pipeline/merge-hold.js";
import { parseTicketRef } from "../src/refs.js";
import { clerkAfterMergeAnswer } from "../src/web/merge-answer.js";
import { withdraw } from "../src/web/server.js";
import { sampleDecision, sampleTriageDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ID = "merge-triage-10-x";

/** An inbox over real files, the owner's passkey, and `klyro` over the same files. `track`: o/r#10 is registered with `requireSignature` off. `passkey`: the Mac has one. */
async function world({ track = false, config = {}, passkey = true }: { track?: boolean; config?: Record<string, unknown>; passkey?: boolean } = {}) {
  const paths = await tempPaths();
  const clock = new FakeClock();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify(config));
  const registry = trackRegistry(paths);
  await registry.add(parseTicketRef("o/r#1"), new Date(clock.now()));
  if (track) {
    await registry.add(parseTicketRef("o/r#10"), new Date(clock.now()));
    await registry.setSwitch(parseTicketRef("o/r#10"), "requireSignature", "false");
  }
  const dir = join(paths.stateDir, "decisions");
  const eventsDir = join(paths.stateDir, "events");
  const store = new DecisionStore({ dir, clock });
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const events = new EventBus({ dir: eventsDir, clock });
  const inbox = new Inbox({ store, passkeys, registry, triageMergeRules: triageMergeRulesReader(paths.configFile), events, blindPick: async () => ({ state: "failed", error: "off" }), url: "http://localhost/inbox", now: () => clock.now() });
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  if (passkey) await signer.register(key.register(await signer.registrationOptions()) as never);
  const signed = async (id: string, chosen = "merge") => {
    const decision = await store.get(id);
    const assertion = key.sign(await signer.answerOptions(decision, chosen, "")) as never;
    return inbox.answer(id, { chosen, by: "page", digest: decision.digest, assertion }, signer);
  };
  let failed = false;
  const klyro = async (...argv: string[]) => {
    let output = "";
    failed = false;
    const program = buildProgram({
      env: {},
      paths,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      out: (text) => void (output += text),
      fail: () => void (failed = true),
      interactive: async () => 0,
      clock,
      stdin: async () => "",
      untilStopped: async () => {},
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  /** Every line of every file under `events/`. */
  const eventLines = async () => {
    const names = await readdir(eventsDir).catch((): string[] => []);
    const texts = await Promise.all(names.filter((n) => n.endsWith(".jsonl")).map((n) => readFile(join(eventsDir, n), "utf8")));
    return texts.flatMap((text) => text.split("\n").filter((line) => line !== ""));
  };
  return { paths, dir, store, inbox, signer, signed, klyro, failed: () => failed, eventLines, file: (id = ID) => readFile(join(dir, `${id}.json`), "utf8") };
}

describe("the schema", () => {
  it("takes a complete one, also with its refs in another letter case", () => {
    expect(postProblems(sampleTriageDecision())).toEqual([]);
    expect(postProblems(sampleTriageDecision({ track: "O/R#10" }))).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["another session", { session: "klyro-triage" }, /^session: .*posted by "clerk"/],
    ["another kind", { kind: "decision" }, /^kind: /],
    ["no pr", { pr: undefined }, /^pr: .*names its pr/],
    ["a track that is another ref than its pr", { track: "o/r#1" }, /^track: .*is its pr/],
    ["a ticket", { ticket: "o/r#2" }, /^ticket: .*names no ticket/],
    ["another askFirst", { askFirst: "production" }, /^askFirst: /],
    ["no askFirst", { askFirst: undefined }, /^askFirst: /],
    ["an id without the prefix", { id: "merge-10-x" }, /^id: .*starts with "merge-triage-"/],
    ["no id", { id: undefined }, /^id: .*starts with "merge-triage-"/],
    ["the prefix without the mark", { triage: undefined }, /^triage: /],
  ])("refuses %s", (_name, change, problem) => {
    expect(postProblems(sampleTriageDecision(change))).toEqual([expect.stringMatching(problem)]);
  });

  it("refuses a mark that is not true", () => {
    expect(postProblems(sampleTriageDecision({ triage: false }))).not.toEqual([]);
  });
});

describe("posting one", () => {
  it.each<[string, Record<string, unknown>]>([
    ["the whole question", sampleTriageDecision()],
    ["the mark on its own", sampleDecision({ id: "cache", triage: true })],
    ["the mark with another value", sampleDecision({ id: "cache", triage: false })],
    ["the id", sampleDecision({ id: "merge-triage-x" })],
    ["the id in another letter case", sampleDecision({ id: "Merge-Triage-x" })],
  ])("is refused to a session with %s, and writes no file", async (_name, input) => {
    const w = await world();
    await expect(w.inbox.post(input)).rejects.toThrow("only Klyro's clerk asks the owner to merge a pull request of the triage");
    await expect(readdir(w.dir)).rejects.toThrow(/ENOENT/);
  });

  it("is refused from the command line, and open to the clerk", async () => {
    const w = await world();
    const file = join(dirname(w.paths.configFile), "posted.json");
    await writeFile(file, JSON.stringify(sampleTriageDecision()));
    await expect(w.klyro("decision", "post", "--file", file)).rejects.toThrow("only Klyro's clerk asks the owner to merge a pull request of the triage");
    const { decision, created } = await w.inbox.post(sampleTriageDecision(), { clerk: true });
    expect([created, isTriageQuestion(decision), isAnyClerkMergeQuestion(decision)]).toEqual([true, true, true]);
  });

  it("is a merge question of the clerk, but never one about a ticket's pull request", async () => {
    const w = await world();
    const { decision } = await w.inbox.post(sampleTriageDecision(), { clerk: true });
    const { triage: _mark, ...posted } = decision.posted;
    const ofTicket = { posted: { ...posted, id: "merge-7-abc" } };
    expect([isAnyClerkMergeQuestion(decision), isTicketMergeQuestion(decision)]).toEqual([true, false]);
    expect([isAnyClerkMergeQuestion(ofTicket), isTicketMergeQuestion(ofTicket)]).toEqual([true, true]);
    expect(isTicketMergeQuestion({ posted: { ...ofTicket.posted, session: "klyro-manager-x" } })).toBe(false);
  });
});

describe("its answer", () => {
  it.each<[string, Parameters<typeof world>[0]]>([
    ["a track of the same ref with requireSignature off", { track: true }],
    ["gates.requireSignature off", { config: { gates: { requireSignature: false } } }],
    ["both", { track: true, config: { gates: { requireSignature: false } } }],
    ["no track", {}],
  ])("counts only signed, with %s", async (_name, options) => {
    const w = await world(options);
    await w.inbox.post(sampleTriageDecision(), { clerk: true });
    await expect(w.klyro("decision", "answer", ID, "merge")).rejects.toThrow(/answer it on the inbox page/);
    await expect(w.inbox.answer(ID, { chosen: "merge", by: "page" }, w.signer)).rejects.toThrow(/where your passkey signs it/);
    expect((await w.store.get(ID)).status).toBe("open");
    // Put into the file with no check, as by hand.
    await w.store.answer(ID, { chosen: "merge", by: "page" });
    expect(await w.inbox.view(ID)).toMatchObject({ needsSignature: true, signOnPage: true, settled: false, signature: { state: "unsigned" } });
    expect(await w.signed(ID)).toMatchObject({ gateSkipped: false, view: { settled: true, signature: { state: "signed" } } });
  });

  it("writes no event and says that nobody was missed, while a ticket's merge question writes the one of before", async () => {
    const w = await world({ track: true });
    await w.inbox.post(sampleTriageDecision(), { clerk: true });
    for (const chosen of ["hold", "merge"]) expect((await w.signed(ID, chosen)).told).toBe(true);
    expect(await w.eventLines()).toEqual([]);

    await w.inbox.post(sampleTriageDecision({ id: "merge-10-x", track: "o/r#1", ticket: "o/r#2", triage: undefined }), { clerk: true });
    expect((await w.signed("merge-10-x")).told).toBe(true);
    const lines = await w.eventLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      type: "decision-answered",
      ticket: "o/r#2",
      pr: "o/r#10",
      detail:
        'merge-10-x: the owner chose "merge" (Merge it); signed with the owner\'s passkey. Read it with `klyro decision show merge-10-x`; mark it with `klyro decision acted merge-10-x merge` once done.',
    });
  });

  it("starts the clerk once", async () => {
    let runs = 0;
    const file = { version: 1, status: "answered", postedAt: "2026-12-26T12:00:00.000Z", digest: "d", posted: sampleTriageDecision() };
    clerkAfterMergeAnswer(async () => void runs++, () => {})(parseDecision(file));
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toBe(1);
  });
});

describe("its answer with selfImprovement.requireSignature off", () => {
  const OFF = { selfImprovement: { requireSignature: false } };
  const asked = async (options: Parameters<typeof world>[0] = {}) => {
    const w = await world({ config: OFF, ...options });
    const { decision } = await w.inbox.post(sampleTriageDecision(), { clerk: true });
    return { ...w, decision };
  };

  it("counts unsigned from the terminal, and writes no event", async () => {
    const w = await asked();
    await w.klyro("decision", "answer", ID, "merge");
    expect(await w.inbox.view(ID)).toMatchObject({ needsSignature: false, signOnPage: true, settled: true, signature: { state: "unsigned" } });
    expect(await w.klyro("decision", "verify", ID)).toContain('ANSWERED "merge"');
    expect(w.failed()).toBe(false);
    expect(await w.eventLines()).toEqual([]);
  });

  it("says that it counted only because the setting is off", async () => {
    const w = await asked();
    expect(await w.inbox.answer(ID, { chosen: "hold", by: "cli" })).toMatchObject({ told: true, gateSkipped: true, view: { settled: true } });
    expect(await w.signed(ID)).toMatchObject({ gateSkipped: false, view: { settled: true, signature: { state: "signed" } } });
  });

  it("is still signed on the page once the Mac has a passkey", async () => {
    const w = await asked();
    await expect(w.inbox.answer(ID, { chosen: "merge", by: "page" }, w.signer)).rejects.toThrow(/is a merge question; answer it on the inbox page/);
    expect((await w.store.get(ID)).status).toBe("open");
  });

  it("counts unsigned from the page while the Mac has no passkey, but not from another device", async () => {
    const w = await asked({ passkey: false });
    expect(await w.inbox.view(ID)).toMatchObject({ needsSignature: false, signOnPage: false });
    expect(await w.inbox.viewOf(w.decision, "remote")).toMatchObject({ needsSignature: false, signOnPage: true });
    expect(await w.inbox.viewsOf([w.decision], "remote")).toMatchObject([{ needsSignature: false, signOnPage: true }]);
    await expect(w.inbox.answer(ID, { chosen: "merge", by: "remote" })).rejects.toThrow(/sign the answer with a passkey registered for this page/);
    await expect(w.inbox.answer(ID, { chosen: "merge", by: "remote" }, w.signer, "client-1")).rejects.toThrow(/sign the answer in the app/);
    expect((await w.store.get(ID)).status).toBe("open");
    // Put into the file with no check, as by hand.
    await w.store.answer(ID, { chosen: "merge", by: "remote" });
    expect((await w.inbox.view(ID)).settled).toBe(false);
    expect(await w.inbox.answer(ID, { chosen: "merge", by: "page" }, w.signer)).toMatchObject({ gateSkipped: true, view: { settled: true, signature: { state: "unsigned" } } });
  });

  it("never counts with a signature that does not verify, and is shown as not signed", async () => {
    const w = await asked();
    await w.signed(ID, "hold");
    const file = JSON.parse(await w.file());
    file.answer.chosen = "merge";
    await writeFile(join(w.dir, `${ID}.json`), JSON.stringify(file));
    expect(await w.inbox.view(ID)).toMatchObject({ needsSignature: false, settled: false, signature: { state: "invalid" } });
    expect(await w.klyro("decision", "show", ID)).toMatch(/^NOT SIGNED "merge" .*: .+; do not act on it$/m);
    await w.klyro("decision", "verify", ID);
    expect(w.failed()).toBe(true);
  });

  it.each([["on again", "{}"], ["in a config that cannot be read", "{"]])("does not count unsigned with the setting %s, and counts signed", async (_name, text) => {
    const w = await asked();
    await w.inbox.answer(ID, { chosen: "merge", by: "cli" });
    await writeFile(w.paths.configFile, text);
    expect(await w.inbox.view(ID)).toMatchObject({ needsSignature: true, settled: false });
    expect((await w.inbox.viewsOf([await w.store.get(ID)]))[0]?.settled).toBe(false);
    await expect(w.inbox.answer(ID, { chosen: "merge", by: "cli" })).rejects.toThrow(/answer it on the inbox page/);
    expect((await w.signed(ID)).view.settled).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a ticket's merge question", sampleTriageDecision({ id: "merge-10-x", track: "o/r#1", ticket: "o/r#2", triage: undefined })],
    ["a folder-trust decision", sampleTrustDecision()],
    ["a held finding", sampleDecision({ id: "finding-x-0123456789", session: "clerk", kind: "approval", askFirst: "merge" })],
  ])("leaves %s as it is", async (_name, input) => {
    const w = await world({ config: OFF });
    const { decision } = await w.inbox.post(input, { clerk: true });
    const { id, options } = decision.posted;
    const chosen = options[0]?.id ?? "";
    await expect(w.inbox.answer(id, { chosen, by: "cli" })).rejects.toThrow(/answer it on the inbox page/);
    await w.store.answer(id, { chosen, by: "cli" });
    expect(await w.inbox.view(id)).toMatchObject({ needsSignature: true, settled: false });
  });
});

describe("who may touch it", () => {
  it("is not marked acted on or withdrawn from the command line, open or signed", async () => {
    const w = await world();
    await w.inbox.post(sampleTriageDecision(), { clerk: true });
    const refused = async () => {
      const before = await w.file();
      await expect(w.klyro("decision", "acted", ID, "merge")).rejects.toThrow("only Klyro's clerk acts on it");
      await expect(w.klyro("decision", "withdraw", ID, "--reason", "x")).rejects.toThrow("only the owner in the Inbox, or Klyro's clerk, withdraws it");
      expect(await w.file()).toBe(before);
    };
    await refused();
    await w.signed(ID);
    await refused();
  });

  it("is withdrawn by the owner in the Inbox, which names no command for it", async () => {
    const w = await world();
    await w.inbox.post(sampleTriageDecision(), { clerk: true });
    const result = await withdraw(w.inbox, ID, "x");
    expect(result.command).toContain("Withdraw in the Inbox (no CLI command");
    expect(result.command).not.toContain("klyro decision withdraw");
    expect((await w.store.get(ID)).status).toBe("withdrawn");
  });
});

it("is shown in the terminal with the triage in place of a track", async () => {
  const w = await world();
  await w.inbox.post(sampleTriageDecision(), { clerk: true });
  expect((await w.klyro("decision", "show", ID)).split("\n")).toContain("Triage, PR o/r#10; asked by clerk.");
  await w.inbox.post(sampleDecision({ id: "cache", pr: "o/r#9" }));
  expect(formatDecision(await w.inbox.view("cache")).split("\n")).toContain("Track o/r#1, ticket o/r#2, PR o/r#9; asked by klyro-manager-o-r-1.");
});
