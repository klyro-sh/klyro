/** The titles of pushes: what Apple and Google may read of an item, and what gives way to fixed words. */
import { describe, expect, it } from "vitest";
import { createOutgoingCheck } from "../src/secret-store/outgoing.js";
import { FIXED_TITLES, groupTitle, itemTitle, type TitleSource } from "../src/push/title.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock } from "./helpers.js";
import { IOS, pushWorld } from "./push-world.js";

const VALUE = "fake-stored-value-0123456789";
const asked = (question: string, change: Partial<Extract<TitleSource, { question: string }>> = {}): TitleSource => ({ kind: "decision", question, trustFolder: false, ...change });

async function titles() {
  const store = new FakeSecretStore();
  await store.write("some-key", VALUE);
  const { look } = createOutgoingCheck({ store, clock: new FakeClock() });
  return { store, title: (source: TitleSource) => itemTitle(source, look) };
}

describe("the title of one item", () => {
  it("is the question of a decision or a merge, and words with the ref for the other kinds", async () => {
    const { title } = await titles();
    expect(await title(asked("Which port should it use?"))).toBe("Which port should it use?");
    expect(await title(asked("Merge o/r#3?", { kind: "merge" }))).toBe("Merge o/r#3?");
    expect(await title({ kind: "question", ticket: "o/r#12" })).toBe("A worker asks about o/r#12");
    expect(await title({ kind: "failed-checks", ticket: "o/r#12", pr: "o/r#34" })).toBe("Checks failed on o/r#34");
    expect(await title({ kind: "failed-checks", ticket: "o/r#12" })).toBe("Checks failed on o/r#12");
    expect(await title({ kind: "question", ticket: "https://github.com/o/r/issues/12" })).toBe("A worker asks about o/r#12");
  });

  it("has fixed words for a ref that does not parse, a missing one, a folder's trust and an empty text", async () => {
    const { title } = await titles();
    expect(await title({ kind: "question", ticket: "marker text" })).toBe(FIXED_TITLES.question);
    expect(await title({ kind: "question" })).toBe("A worker has a question");
    expect(await title({ kind: "failed-checks", ticket: "o/r#12", pr: "marker text" })).toBe("Checks failed on a pull request");
    expect(await title(asked("Trust the folder work?", { trustFolder: true }))).toBe("A decision waits for you");
    expect(await title(asked("\u200b\u001b\n", { kind: "merge" }))).toBe("A merge waits for you");
  });

  it.each([
    ["300 characters", "x".repeat(300), `${"x".repeat(199)}…`],
    ["an emoji at the cut", `${"x".repeat(198)}😀${"y".repeat(50)}`, `${"x".repeat(198)}…`],
    ["line ends and tabs", "  one\r\ntwo\t\u2028three\u0085 ", "one two three"],
    ["an escape character", "a\u001b[31mb", "a[31mb"],
    ["a right-to-left override", "a\u202eb", "ab"],
    ["half a surrogate pair", "a\ud83db\ude00c", "abc"],
    ["two halves with a joiner between", "a\ud83d\u200d\ude00c", "ac"],
    ["a whole emoji", "done 😀", "done 😀"],
  ])("takes %s into a title that a push can carry", async (_name, question, expected) => {
    const { title } = await titles();
    const made = await title(asked(question));
    expect(made).toBe(expected);
    const w = await pushWorld();
    expect(await w.send(await w.phone(IOS()), { title: made })).toEqual({ state: "delivered" });
  });

  const middle = (between: string) => `${VALUE.slice(0, 9)}${between}${VALUE.slice(9)}`;
  it.each([
    ["plain", VALUE],
    ["in base64", Buffer.from(VALUE).toString("base64")],
    ["across the cut", `${"x".repeat(185)} ${VALUE}`],
    ["with a line end inside", middle("\n")],
    ["with a line separator inside", middle("\u2028")],
    ["with a soft hyphen inside", middle("\u00ad")],
    ["with a variation selector inside", middle("\ufe0f")],
    ["with a zero-width space inside", middle("\u200b")],
    ["with a control character inside", middle("\u0007")],
    ["with half a surrogate pair inside", middle("\ud83d")],
    ["as a token's start", "is ghp_ right?"],
    ["as a token's start with a joiner inside", "is gh\u200dp_ right?"],
    ["as a private key", "-----BEGIN PRIVATE KEY-----"],
  ])("gives way to fixed words for a secret %s", async (_name, text) => {
    const { title } = await titles();
    expect(await title(asked(`Use ${text} here?`))).toBe(FIXED_TITLES.decision);
  });

  it("gives way to fixed words when the check cannot read the store, but not for a text too short to hold a value", async () => {
    const { store, title } = await titles();
    store.data.listFailure = "locked";
    expect(await title(asked("Which port should it use?"))).toBe(FIXED_TITLES.decision);
    expect(await title(asked("Ship it?"))).toBe("Ship it?");
  });

  it("holds no path of this machine and no credentials of a URL, also with an invisible character inside", async () => {
    const { title } = await titles();
    expect(await title(asked("Delete /Users/name/notes.md now?"))).toBe("Delete <path> now?");
    expect(await title(asked("Delete /Us\u200bers/na\u00adme/notes.md now?"))).toBe("Delete <path> now?");
    expect(await title(asked("Clone https://me:fake-word@example.com/x?"))).toBe("Clone https://***@example.com/x?");
    expect(await title(asked("Clone https:/\u2060/me:fake-word\ufe0f@example.com/x?"))).toBe("Clone https://***@example.com/x?");
  });
});

describe("the title of several items", () => {
  it("counts each kind in one order, singular or plural, and leaves out a kind without any", () => {
    expect(groupTitle({ "failed-checks": 3, question: 1, merge: 1, decision: 2 })).toBe("Klyro: 2 decisions, 1 merge, 1 question, 3 failed checks");
    expect(groupTitle({ decision: 1, merge: 2, question: 2, "failed-checks": 1 })).toBe("Klyro: 1 decision, 2 merges, 2 questions, 1 failed check");
    expect(groupTitle({ decision: 0, "failed-checks": 2 })).toBe("Klyro: 2 failed checks");
  });
});
