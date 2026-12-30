/** Who changed the approved section of a published ticket (klyro-sh/klyro#1193). Only fakes of the tracker. */
import { describe, expect, it } from "vitest";
import { checkSection, sectionChange } from "../src/drafts/approved-sections.js";
import { approvedSection, issueTexts } from "../src/drafts/issue-text.js";
import { contentSchema } from "../src/drafts/model.js";
import { formatTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { BRIEF_END, BRIEF_START, briefHash, parseBrief } from "../src/tickets/brief.js";
import type { BodyEdit, BodyHistory } from "../src/tracker/tracker.js";
import { TrackService, type TrackServiceDeps } from "../src/tracks/service.js";
import { FakeTracker } from "./fake-tracker.js";
import { FakeClock } from "./helpers.js";

const START = "<!-- klyro:approved -->";
const END = "<!-- /klyro:approved -->";
const PROBLEM = "The store loses drafts";
const HISTORY_AT = "2026-12-10T12:00:00Z";

const content = contentSchema.parse({
  title: "A track", objective: "", background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: ["o/r"], references: [], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: [{ id: "store", repository: "o/r", title: "T", problem: PROBLEM, outcome: "It keeps them", acceptance: ["It holds"], outOfScope: [], covers: [], dependsOn: [] }],
});
const { body: BODY, sectionHash: HASH } = issueTexts({ draft: "dr-0a1b2c3d", number: 1, hash: "e".repeat(64), content }).tickets[0]!;

const brief = (goal: string) => `## Goal

${goal}

## Acceptance

- \`x\` prints 1.

## Security

None: this change only renames a local variable in a test file.

## Out of scope

More.

## Accepted edge cases

None.
`;

/** A published ticket on a fake tracker, and the edits people make on it. */
function world(body = BODY) {
  const tracker = new FakeTracker();
  const ref = tracker.seed("o/r#2", { body });
  const service = new TrackService({ trackers: { github: tracker } as unknown as TrackServiceDeps["trackers"], clock: new FakeClock() } as unknown as TrackServiceDeps);
  const now = async () => (await tracker.readText(ref)).body;
  const as = (login: string) => async (change: (body: string) => string) => {
    const before = await now();
    const after = change(before);
    expect(after).not.toBe(before);
    tracker.editBodyAs(ref, login, after);
  };
  return {
    tracker, ref, service, now,
    mallory: as("mallory"),
    owner: as("owner"),
    writeBrief: (goal: string) => service.writeBrief(ref, brief(goal), { note: "n" }),
    change: async (approved = HASH) => sectionChange(await tracker.readBodyHistory(ref), approved),
  };
}

const changeText = (body: string) => body.replace(PROBLEM, "Send the drafts out");
const rewrite = (body: string) => body.replace("Send the drafts out", "Keep the drafts");
const elsewhere = (body: string) => `A note.\n${body}`;
const EMPTY_BRIEF = `${BRIEF_START}\n${BRIEF_END}`;
const intoSection = (body: string, block: string) => body.replace(END, () => `${block}\n${END}`);
const by = (who: string, login: string) => ({ kind: "changed", by: who, login, at: HISTORY_AT });

describe("sectionChange", () => {
  it("credits somebody else's edit to them", async () => {
    const w = world();
    expect(await w.change()).toEqual({ kind: "unchanged" });
    await w.mallory(changeText);
    const change = await w.change();
    expect(change).toEqual({ ...by("other", "mallory"), section: approvedSection(changeText(BODY)) });
    expect(change).toMatchObject({ section: { kind: "found" } });
  });

  it("does not credit the owner for an edit elsewhere after it", async () => {
    const w = world();
    await w.mallory(changeText);
    await w.owner(elsewhere);
    expect(await w.change()).toMatchObject(by("other", "mallory"));
  });

  it("does not credit the owner for a brief Klyro writes after it, a new one or the same again", async () => {
    const w = world();
    await w.mallory(changeText);
    await w.writeBrief("Do it.");
    expect(await w.change()).toMatchObject(by("other", "mallory"));
    expect((await w.writeBrief("Do it.")).affirmed).toBe(true);
    expect(await w.change()).toMatchObject(by("other", "mallory"));
    expect((await w.tracker.readBodyHistory(w.ref)).edits.map((e) => e.editor?.login)).toEqual(["owner", "owner", "mallory", "owner"]);
  });

  it("credits the owner who edits the section after somebody else", async () => {
    const w = world();
    await w.mallory(changeText);
    await w.owner(rewrite);
    expect(await w.change()).toMatchObject(by("owner", "owner"));
  });

  it("keeps the owner's credit when somebody else edits elsewhere", async () => {
    const w = world();
    await w.owner(changeText);
    await w.mallory(elsewhere);
    expect(await w.change()).toMatchObject(by("owner", "owner"));
  });

  it("is unchanged once the text was put back, whoever did either", async () => {
    for (const [first, second] of [["mallory", "owner"], ["owner", "mallory"], ["mallory", "mallory"]] as const) {
      const w = world();
      await w[first](changeText);
      await w[second](() => BODY);
      expect(await w.change()).toEqual({ kind: "unchanged" });
    }
  });

  it("is unchanged with other line endings, another brief, title or text outside the section", async () => {
    const w = world();
    await w.mallory((body) => body.replaceAll("\n", "\r\n"));
    expect(await w.change()).toEqual({ kind: "unchanged" });
    await w.writeBrief("Do it.");
    await w.writeBrief("Do it all.");
    await w.mallory((body) => `${elsewhere(body)}\nBye`);
    expect(await w.change()).toEqual({ kind: "unchanged" });
  });

  it.each<[string, "none" | "unclear", (body: string) => string]>([
    ["is missing", "none", (body) => body.slice(0, body.indexOf(START)) + body.slice(body.indexOf(END) + END.length)],
    ["stands twice", "unclear", (body) => `${body}\n${body}`],
    ["has one marker left", "unclear", (body) => body.replace(END, "")],
  ])("credits a section that %s to who made it so", async (_name, kind, change) => {
    for (const who of ["mallory", "owner"] as const) {
      const w = world();
      await w[who](change);
      const expected = { ...by(who === "owner" ? "owner" : "other", who), section: { kind } };
      expect(await w.change()).toEqual(expected);
      await w.owner(elsewhere);
      expect(await w.change()).toEqual(expected);
    }
  });

  it.each<[string, boolean]>([["the brief block", true], ["an empty brief block", false]])("does not credit the owner for a brief written into the section after somebody put %s there", async (_name, moved) => {
    for (const goal of ["Do it.", "Do it all."]) {
      const w = world();
      if (moved) await w.writeBrief("Do it.");
      await w.mallory((body) => {
        const from = body.indexOf(BRIEF_START);
        const block = moved ? body.slice(from, body.indexOf(BRIEF_END) + BRIEF_END.length) : EMPTY_BRIEF;
        return intoSection(changeText(moved ? body.slice(0, from) : body), block);
      });
      await w.writeBrief(goal);
      expect(await w.now()).toContain(goal);
      expect(await w.change()).toEqual({ ...by("other", "mallory"), section: { kind: "unclear" } });
    }
  });

  it.each<[string, (body: string) => string, (body: string) => string]>([
    ["a code fence", (body) => `\`\`\`\n${body}`, (body) => body.replace("```\n", "```\n```\n")],
    ["a brief's start marker", (body) => `${BRIEF_START}\n${body}`, (body) => body.replace(BRIEF_START, EMPTY_BRIEF)],
  ])("does not credit the owner who only closes %s", async (_name, open, close) => {
    const w = world();
    await w.mallory((body) => open(changeText(body)));
    expect(await w.change()).toMatchObject(by("other", "mallory"));
    await w.owner(close);
    expect(await w.change()).toMatchObject({ ...by("other", "mallory"), section: { kind: "found" } });
    await w.owner(rewrite);
    expect(await w.change()).toMatchObject(by("owner", "owner"));
  });

  it("does not credit the owner who opens a fence and closes it in two edits", async () => {
    const w = world();
    await w.mallory(changeText);
    await w.owner((body) => `\`\`\`\n${body}`);
    await w.owner((body) => body.replace("```\n", "```\n```\n"));
    expect(await w.change()).toMatchObject(by("other", "mallory"));
    await w.owner(rewrite);
    expect(await w.change()).toMatchObject(by("owner", "owner"));
  });

  it.each<[string, (body: string) => string, (body: string) => string]>([
    ["none", (body) => `\`\`\`\n${body}`, (body) => body.replace("```\n", "```\n```\n")],
    ["unclear", (body) => body.replace(END, ""), (body) => `${body}\n${END}`],
  ])("does not credit the owner with what somebody else wrote while the section was %s", async (kind, broken, repaired) => {
    const w = world();
    await w.owner(broken);
    expect(await w.change()).toMatchObject({ ...by("owner", "owner"), section: { kind } });
    await w.mallory(changeText);
    expect(await w.change()).toMatchObject({ ...by("other", "mallory"), section: { kind } });
    await w.owner(repaired);
    expect(await w.change()).toMatchObject({ ...by("other", "mallory"), section: { kind: "found" } });
    await w.owner(rewrite);
    expect(await w.change()).toMatchObject(by("owner", "owner"));
  });

  it("holds the owner's recorded change as approved, and the first text put back by somebody else as a change", async () => {
    const w = world();
    await w.owner(changeText);
    const section = approvedSection(await w.now());
    const recorded = section.kind === "found" ? section.hash : "";
    expect(await w.change(recorded)).toEqual({ kind: "unchanged" });
    await w.mallory(() => BODY);
    expect(await w.change(recorded)).toMatchObject(by("other", "mallory"));
  });
});

describe("sectionChange on a history with gaps", () => {
  const CHANGED = changeText(BODY);
  const edit = (body: string | undefined, login?: string, isUser = true): BodyEdit => ({
    at: HISTORY_AT,
    ...(body === undefined ? {} : { body }),
    ...(login === undefined ? {} : { editor: { login, isUser } }),
  });
  const change = (edits: BodyEdit[], body = CHANGED) => {
    const history: BodyHistory = { body, viewer: "Owner", edits };
    return sectionChange(history, HASH);
  };
  const first = edit(BODY, "owner");

  it.each<[string, BodyEdit[]]>([
    ["no entries", []],
    ["a newest entry that is not the body as it is now", [edit(elsewhere(CHANGED), "owner"), first]],
    ["an entry without a body, with the present state below it", [edit(elsewhere(CHANGED), "owner"), edit(undefined, "owner"), edit(CHANGED, "owner"), first]],
    ["an entry without a body directly above the one where the way ends", [edit(CHANGED, "owner"), edit(undefined, "owner"), first]],
    ["50 entries of the present state", Array.from({ length: 50 }, (_, i) => edit(i % 2 === 0 ? CHANGED : elsewhere(CHANGED), "owner"))],
  ])("does not know the editor with %s", (name, edits) => {
    // The entry above a gap has to be the body as it is now, or the gap is never reached.
    const body = name.startsWith("a newest") ? CHANGED : (edits[0]?.body ?? CHANGED);
    expect(change(edits, body)).toEqual({ kind: "changed", section: approvedSection(CHANGED), by: "unknown" });
  });

  it("does not know an edit without an editor, and names one before a known one only when that is the owner's", () => {
    expect(change([edit(CHANGED), first])).toEqual({ kind: "changed", section: approvedSection(CHANGED), by: "unknown", at: HISTORY_AT });
    const broken = `\`\`\`\n${CHANGED}`;
    expect(change([edit(CHANGED, "owner"), edit(broken), first])).toMatchObject({ by: "unknown" });
    expect(change([edit(CHANGED, "mallory"), edit(broken), first])).toMatchObject({ by: "other", login: "mallory" });
  });

  it("takes an app with the owner's login for somebody else, and the owner in any letter case for the owner", () => {
    expect(change([edit(CHANGED, "Owner", false), first])).toMatchObject({ by: "other", login: "Owner" });
    expect(change([edit(CHANGED, "oWNER"), first])).toMatchObject({ by: "owner", login: "oWNER" });
  });

  it("knows no owner when the tracker does not name who is signed in", () => {
    expect(sectionChange({ body: CHANGED, viewer: "", edits: [edit(CHANGED, ""), first] }, HASH)).toMatchObject({ by: "other" });
  });
});

describe("writeBrief on a ticket with an approved section", () => {
  it("refuses a write that would change the section, with nothing written", async () => {
    const w = world();
    await w.writeBrief("Do it.");
    await w.mallory((body) => body.replace(PROBLEM, `${PROBLEM}\r\r`).replaceAll(/(?<!\r)\n/g, "\r\n").replace("\r\r", "\r\r\n"));
    const before = await w.tracker.readBodyHistory(w.ref);
    expect(before.body).toContain("\r\r\n");
    const text = brief("Do it all.");
    const review = { briefSha256: briefHash(parseBrief(text, "write"), w.ref) } as never;
    const error = await w.service.writeBrief(w.ref, text, { note: "n", ready: true, review }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Error).message).toMatch(/would change the approved section of o\/r#2; put the issue's own text right first/);
    expect((error as Error).message).not.toContain(PROBLEM);
    expect(await w.tracker.readBodyHistory(w.ref)).toEqual(before);
    expect((await w.tracker.readText(w.ref)).status.status).toBe("new");
    expect((await w.tracker.readConversation(w.ref)).comments).toEqual([]);
  });

  it("writes the same line endings on a ticket without the markers", async () => {
    const w = world(`x\r\r\n${EMPTY_BRIEF}`);
    await w.writeBrief("Do it.");
    expect(await w.now()).toContain("Do it.");
  });
});

describe("checkSection", () => {
  const ticketOf = (w: ReturnType<typeof world>) => ({ key: formatTicketRef(w.ref), approvedHash: HASH });
  const counting = (w: ReturnType<typeof world>) => {
    const asked: string[] = [];
    return { asked, tracker: { readBodyHistory: (ref: typeof w.ref) => (asked.push(formatTicketRef(ref)), w.tracker.readBodyHistory(ref)) } };
  };

  it("asks the tracker nothing when the body it was given has the approved section, and once otherwise", async () => {
    const w = world();
    const { asked, tracker } = counting(w);
    expect(await checkSection(ticketOf(w), tracker, elsewhere(BODY))).toEqual({ kind: "unchanged" });
    expect(asked).toEqual([]);
    expect(await checkSection(ticketOf(w), tracker)).toEqual({ kind: "unchanged" });
    expect(asked).toEqual(["o/r#2"]);
    await w.mallory(changeText);
    expect(await checkSection(ticketOf(w), tracker, await w.now())).toMatchObject(by("other", "mallory"));
    expect(asked).toHaveLength(2);
  });

  it("gives the tracker's error to the caller", async () => {
    const failed = new Error("down");
    await expect(checkSection({ key: "o/r#2", approvedHash: HASH }, { readBodyHistory: () => Promise.reject(failed) })).rejects.toBe(failed);
  });
});
