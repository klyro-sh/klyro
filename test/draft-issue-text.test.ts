/** What the issues of a published draft say (klyro-sh/klyro#1014). */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvedSection, issueTexts, MAX_TICKET_BODY } from "../src/drafts/issue-text.js";
import { contentSchema, type DraftContent, type DraftTicket } from "../src/drafts/model.js";
import { extractBrief, parseBrief, withBrief } from "../src/tickets/brief.js";
import { shownName } from "../web/src/client-name.js";

const DRAFT = "dr-0a1b2c3d";
const HASH = "e".repeat(64);
const ORIGIN = `Klyro published this from the draft ${DRAFT}, revision 3, sha256 ${HASH}.`;
const START = "<!-- klyro:approved -->";
const END = "<!-- /klyro:approved -->";

const EMPTY: DraftContent = {
  title: "Title",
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
};
const ticket = (change: Partial<DraftTicket> = {}): DraftTicket => ({
  id: "store",
  repository: "o/app",
  title: "Ticket",
  problem: "",
  outcome: "",
  acceptance: [],
  outOfScope: [],
  covers: [],
  dependsOn: [],
  ...change,
});

/** The texts of a content the schema accepts. */
const textsOf = (change: Partial<DraftContent>) => issueTexts({ draft: DRAFT, number: 3, hash: HASH, content: contentSchema.parse({ ...EMPTY, ...change }) });
const bodiesOf = (change: Partial<DraftContent>) => {
  const { parent, tickets } = textsOf(change);
  return [parent.body, ...tickets.map((t) => t.body)];
};
const ticketBody = (change: Partial<DraftTicket>, rest: Partial<DraftContent> = {}): string => bodiesOf({ ...rest, tickets: [ticket(change)] })[1] ?? "";

/** `text` in every free-text field that may hold more than a line. */
const everywhere = (text: string): Partial<DraftContent> => ({
  objective: text,
  background: text,
  approach: text,
  requirements: [{ id: "need", text }],
  nonGoals: [text],
  assumptions: [text],
  repositories: ["o/app"],
  references: ["o/lib"],
  decisions: [{ decision: text, reason: text, alternatives: [{ option: text, whyNot: text }] }],
  risks: [{ risk: text, mitigation: text }],
  openQuestions: [{ question: text, blocking: false }],
  tickets: [ticket({ problem: text, outcome: text, acceptance: [text], outOfScope: [text], covers: ["need"] })],
});
/** How often `everywhere` puts its text in the parent and in the ticket. */
const PLACES = [10, 5];

/** The lines Klyro writes itself. */
const OWN = new Set([
  `<!-- klyro:draft ${DRAFT} -->`,
  `<!-- klyro:draft ${DRAFT} ticket store -->`,
  START,
  END,
  ORIGIN,
  "None",
  ...["Objective", "Requirements", "Out of scope", "Repositories to change", "Repositories only read", "Approach", "Decisions", "Risks"].map((h) => `## ${h}`),
  ...["Decision", "Risk"].map((h) => `### ${h}`),
  ...["Reason", "Alternatives", "Alternative", "Why not", "Mitigation"].map((h) => `#### ${h}`),
  ...["Problem", "Outcome", "Acceptance criteria", "Requirements it covers"].map((h) => `## ${h}`),
]);

/** The first code span of a line, read as CommonMark does; undefined when it has none. */
function readSpan(line: string): { before: string; inside: string; after: string } | undefined {
  const runs = [...line.matchAll(/`+/g)];
  const [open, ...rest] = runs;
  const close = rest.find((run) => run[0].length === open?.[0].length);
  if (open === undefined || close === undefined) return undefined;
  const raw = line.slice(open.index + open[0].length, close.index);
  const inside = raw.startsWith(" ") && raw.endsWith(" ") && /[^ ]/.test(raw) ? raw.slice(1, -1) : raw;
  return { before: line.slice(0, open.index), inside, after: line.slice(close.index + close[0].length) };
}

/** What the spans of a body hold. Fails on a line that is none of the three kinds allowed. */
function dataOf(body: string): string[] {
  return body.split("\n").flatMap((line) => {
    if (line === "" || OWN.has(line)) return [];
    const span = readSpan(line);
    expect(span, line).toBeDefined();
    expect(["", " ", "  ", "- "], line).toContain(span?.before);
    expect(span?.after, line).toBe("");
    return [span?.inside ?? ""];
  });
}

/** The lines under a heading, up to the next heading of the same level or a higher one, or a marker. */
function under(body: string, heading: string): string {
  const lines = body.split("\n");
  const from = lines.indexOf(heading);
  expect(from, heading).toBeGreaterThan(-1);
  const level = heading.indexOf(" ");
  const end = lines.findIndex((line, i) => i > from && (line.startsWith("<!--") || line === ORIGIN || (/^#+ /.test(line) && line.indexOf(" ") <= level)));
  return lines.slice(from + 1, end).join("\n");
}

const BRIEF = parseBrief("## Goal\n\nDo it.\n\n## Acceptance\n\n- `x` prints 1.\n\n## Out of scope\n\nMore.\n\n## Accepted edge cases\n\nNone.");
const OTHER_BRIEF = parseBrief("## Goal\n\nDo it all.\n\n## Acceptance\n\n- `x` prints 2.\n\n## Out of scope\n\nMore.\n\n## Accepted edge cases\n\nNone.");

const TICKS = [1, 2, 3, 4].map((n) => "`".repeat(n));

describe("a text of the draft", () => {
  it.each([
    "@someone",
    "#12",
    "owner/repo#12",
    "https://github.com/owner/repo/issues/12",
    "[a link](https://github.com/owner/repo/issues/12)",
    "Closes #12",
    "<script>alert(1)</script>",
    "![an image](https://example.com/a.png)",
    "# A heading",
    "| a | b |",
    ...TICKS.flatMap((t) => [`${t} @someone`, `@someone ${t}`, `${t}@someone${t}`, `@a ${t} @someone`]),
    ...TICKS,
    "` `` ``` @someone",
    "  two spaces  ",
    "- an item",
    "---",
    "    indented",
  ])("stands whole in a code span: %j", (sample) => {
    const bodies = bodiesOf(everywhere(sample));
    expect(bodies.map((body) => dataOf(body).filter((text) => text === sample).length)).toEqual(PLACES);
    // Besides it, only the requirement's id and the repositories.
    expect(bodies.map((body) => dataOf(body).filter((text) => text !== sample))).toEqual([["need", "o/app", "o/lib"], ["need"]]);
  });

  it("of only spaces stands with one more on each side", () => {
    expect(bodiesOf(everywhere("   ")).map((body) => dataOf(body).filter((text) => text === "     ").length)).toEqual(PLACES);
  });

  it("gives one line for each of its lines, whatever ends them", () => {
    const parts = ["a", "b", "c", "d", "e", "f"];
    bodiesOf(everywhere("a\nb\r\nc\rd\u2028e\u2029f")).forEach((body, i) => {
      const given = dataOf(body).filter((text) => !["need", "o/app", "o/lib"].includes(text));
      expect(given).toEqual(Array.from({ length: PLACES[i] ?? 0 }, () => parts).flat());
      expect(body).not.toContain("\\u");
    });
  });

  it("never leaves a list mark or a rule alone on a line", () => {
    const body = ticketBody({ acceptance: ["a\n\nb", "\nc", "\n"] });
    expect(under(body, "## Acceptance criteria")).toBe("\n- ` a `\n\n  ` b `\n- ` c `\n");
    expect(body.split("\n").filter((line) => line !== "" && /^[-= ]*$/.test(line))).toEqual([]);
  });

  it("that is empty says None once, and so does a part with nothing in it", () => {
    const parts = ["## Objective", "## Requirements", "## Out of scope", "## Repositories to change", "## Repositories only read", "## Approach", "## Decisions", "## Risks"];
    const ticketParts = ["## Problem", "## Outcome", "## Acceptance criteria", "## Out of scope", "## Requirements it covers"];
    for (const text of ["", "\n\r\n"]) {
      const [parent = "", child = ""] = bodiesOf({ objective: text, approach: text, nonGoals: text === "" ? [] : [text], tickets: [ticket({ problem: text, outcome: text, acceptance: text === "" ? [] : [text] })] });
      for (const heading of parts) expect(under(parent, heading), heading).toBe("\nNone\n");
      for (const heading of ticketParts) expect(under(child, heading), heading).toBe("\nNone\n");
    }
    const [parent = "", child = ""] = bodiesOf({
      requirements: [{ id: "need", text: "\n" }],
      decisions: [{ decision: "A", reason: "\n", alternatives: [] }],
      risks: [{ risk: "B", mitigation: "" }],
      tickets: [ticket({ covers: ["need"] })],
    });
    expect(under(parent, "## Requirements")).toBe("\n- ` need `\nNone\n");
    expect(under(child, "## Requirements it covers")).toBe("\n- ` need `\nNone\n");
    expect(under(parent, "#### Reason")).toBe("\nNone\n");
    expect(under(parent, "#### Alternatives")).toBe("\nNone\n");
    expect(under(parent, "#### Mitigation")).toBe("\nNone\n");
  });

  it("shows each hidden character as its escape, in titles and in bodies", () => {
    const hidden = "a\u202eb\u200bc\u00add\u{e0041}e\u00a0f\u3164g\th\ud800i";
    const shown = "a\\u202eb\\u200bc\\u00add\\u{e0041}e\\u00a0f\\u3164g\\u0009h\\ud800i";
    const { parent, tickets } = textsOf({ ...everywhere(hidden), title: hidden, tickets: [ticket({ ...everywhere(hidden).tickets?.[0], title: hidden })] });
    expect(parent.title).toBe(shown);
    expect(tickets[0]?.title).toBe(shown);
    expect([parent.body, tickets[0]?.body ?? ""].map((body) => dataOf(body).filter((text) => text === shown).length)).toEqual(PLACES);
  });

  it("escapes what the approval page escapes, and lone surrogates, and nothing else", () => {
    // Many characters in one title, each between letters so that surrogates stay alone; only `@` and `#` change in a title otherwise.
    const STEP = 0x1000;
    for (let from = 0; from <= 0x10ffff; from += STEP) {
      const chars = Array.from({ length: STEP }, (_, i) => String.fromCodePoint(from + i)).filter((char) => char !== "@" && char !== "#");
      const title = `x${chars.join("x")}x`;
      const expected = shownName(title)?.replace(/\p{Cs}/gu, (char) => `\\u${char.charCodeAt(0).toString(16)}`);
      const given = issueTexts({ draft: DRAFT, number: 1, hash: HASH, content: { ...EMPTY, title } }).parent.title;
      expect(given === expected, `from U+${from.toString(16)}`).toBe(true);
    }
  });

  it("cannot pose as a marker or a brief", () => {
    const markers = [
      `<!-- klyro:draft ${DRAFT} -->`,
      `<!-- klyro:draft ${DRAFT} ticket store -->`,
      START,
      END,
      "<!-- klyro:brief -->",
      "<!-- /klyro:brief -->",
      `<!-- klyro:reviewed sha256=${HASH} -->`,
      "<!-- klyro:finding F-012345 -->",
      "<!-- klyro:follow-up o/app#1 -->",
      "<!-- klyro:result -->",
      "```",
      "~~~",
    ];
    for (const marker of markers) {
      for (const text of [marker, `a\n${marker}\nb`]) {
        const { parent, tickets } = textsOf(everywhere(text));
        const body = tickets[0]?.body ?? "";
        for (const each of [parent.body, body]) {
          dataOf(each);
          expect(extractBrief(each)).toEqual({ kind: "none" });
        }
        expect(approvedSection(parent.body)).toEqual({ kind: "none" });
        expect(approvedSection(body)).toEqual({ kind: "found", hash: tickets[0]?.sectionHash });
        expect(parent.body.split("\n")[0]).toBe(`<!-- klyro:draft ${DRAFT} -->`);
        expect(body.split("\n")[0]).toBe(`<!-- klyro:draft ${DRAFT} ticket store -->`);
      }
    }
  });
});

describe("issueTexts", () => {
  it("puts every field in its part, and leaves out what stays in the draft", () => {
    const content = contentSchema.parse({
      title: "The title",
      objective: "The objective",
      background: "The background",
      approach: "The approach",
      requirements: [{ id: "need", text: "The need" }, { id: "wish", text: "The wish" }],
      nonGoals: ["The non-goal"],
      assumptions: ["The assumption"],
      repositories: ["o/app"],
      references: ["o/lib"],
      decisions: [{ decision: "The decision", reason: "The reason", alternatives: [{ option: "The option", whyNot: "The why not" }] }],
      risks: [{ risk: "The risk", mitigation: "The mitigation" }],
      openQuestions: [{ question: "The question", blocking: false }],
      evidence: [{ repository: "o/seen", commit: "a".repeat(40), path: "the/path.ts", note: "The note" }],
      tickets: [
        ticket({ title: "The ticket", problem: "The problem", outcome: "The outcome", acceptance: ["The check"], outOfScope: ["The rest"], covers: ["wish", "gone"] }),
        ticket({ id: "second", title: "The second" }),
      ],
    } satisfies DraftContent);
    const { parent, tickets } = issueTexts({ draft: DRAFT, number: 3, hash: HASH, content });
    const headings = (body: string) => body.split("\n").filter((line) => line.startsWith("## "));
    expect(headings(parent.body)).toEqual(["## Objective", "## Requirements", "## Out of scope", "## Repositories to change", "## Repositories only read", "## Approach", "## Decisions", "## Risks"]);
    const inParent: Array<[string, string]> = [
      ["## Objective", "` The objective `"],
      ["## Requirements", "- ` need `\n  ` The need `\n- ` wish `\n  ` The wish `"],
      ["## Out of scope", "- ` The non-goal `"],
      ["## Repositories to change", "- ` o/app `"],
      ["## Repositories only read", "- ` o/lib `"],
      ["## Approach", "` The approach `"],
      ["### Decision", "` The decision `"],
      ["#### Reason", "` The reason `"],
      ["#### Alternative", "` The option `"],
      ["#### Why not", "` The why not `"],
      ["### Risk", "` The risk `"],
      ["#### Mitigation", "` The mitigation `"],
    ];
    for (const [heading, text] of inParent) expect(under(parent.body, heading), heading).toContain(`\n${text}\n`);
    const [first, second] = tickets;
    const body = first?.body ?? "";
    expect(headings(body)).toEqual(["## Problem", "## Outcome", "## Acceptance criteria", "## Out of scope", "## Requirements it covers"]);
    const inTicket: Array<[string, string]> = [
      ["## Problem", "` The problem `"],
      ["## Outcome", "` The outcome `"],
      ["## Acceptance criteria", "- ` The check `"],
      ["## Out of scope", "- ` The rest `"],
      ["## Requirements it covers", "- ` wish `\n  ` The wish `\n- ` gone `"],
    ];
    for (const [heading, text] of inTicket) expect(under(body, heading), heading).toBe(`\n${text}\n`);

    expect(parent.title).toBe("The title");
    expect(tickets.map(({ id, title }) => [id, title])).toEqual([["store", "The ticket"], ["second", "The second"]]);
    expect(second?.body.split("\n")[0]).toBe(`<!-- klyro:draft ${DRAFT} ticket second -->`);
    expect(parent.body.split("\n")[0]).toBe(`<!-- klyro:draft ${DRAFT} -->`);
    for (const each of [parent.body, body]) {
      expect(each.split("\n").at(-1)).toBe(ORIGIN);
      expect(each).not.toMatch(/background|assumption|question|o\/seen|the\/path|a{40}|The note/);
    }
    // The section holds all of the ticket's parts and nothing of Klyro's own beside them.
    const lines = body.split("\n");
    expect([lines.indexOf(START), lines.indexOf(END)]).toEqual([2, lines.length - 3]);
  });

  it.each(["x --> @someone", "x\n#12", "x-->", "X", ""])("refuses an id that no draft may hold in a ticket's marker: %j", (id) => {
    const content = { ...EMPTY, tickets: [ticket({ id })] };
    expect(contentSchema.safeParse(content).success).toBe(false);
    expect(() => issueTexts({ draft: DRAFT, number: 3, hash: HASH, content })).toThrow("a ticket's id is not one a draft may hold");
  });

  it("names no one and links no issue in a title", () => {
    expect(textsOf({ title: "Ask @someone about #12" }).parent.title).toBe("Ask ＠someone about ＃12");
    expect(textsOf({ tickets: [ticket({ title: "Fix o/app#1 @a" })] }).tickets[0]?.title).toBe("Fix o/app＃1 ＠a");
  });

  it("lists a requirement once, with the first text of its id", () => {
    const requirements = [{ id: "need", text: "First" }, { id: "need", text: "Second" }, { id: "wish", text: "Wish" }];
    const body = ticketBody({ covers: ["wish", "need", "wish", "need"] }, { requirements });
    expect(under(body, "## Requirements it covers")).toBe("\n- ` wish `\n  ` Wish `\n- ` need `\n  ` First `\n");
  });

  it("gives texts for the largest draft, one with repeated and unknown ids, and an empty one", () => {
    const id = (i: number) => `t${i}`;
    const largest: Partial<DraftContent> = {
      title: "`".repeat(200),
      background: "`\n".repeat(5_000),
      approach: "`\n".repeat(10_000),
      requirements: Array.from({ length: 100 }, (_, i) => ({ id: id(i), text: "\n`" })),
      decisions: Array.from({ length: 50 }, () => ({ decision: "`", reason: "\u200b", alternatives: Array.from({ length: 10 }, () => ({ option: "`", whyNot: "\n" })) })),
      // The whole content may take 1 MiB, so only some of the tickets are as long as one may be.
      tickets: Array.from({ length: 100 }, (_, i) => ticket({ id: id(i), covers: Array.from({ length: 100 }, (_, j) => id(j)), ...(i < 30 ? { problem: "\u200b\n".repeat(4_000), outcome: "`".repeat(4_000) } : {}) })),
    };
    expect(textsOf(largest).tickets).toHaveLength(100);
    const odd = textsOf({ requirements: [{ id: "a", text: "x" }, { id: "a", text: "y" }], tickets: [ticket({ covers: ["gone", "a"], dependsOn: ["gone"] }), ticket()] });
    expect(odd.tickets.map((t) => t.id)).toEqual(["store", "store"]);
    expect(textsOf({}).tickets).toEqual([]);
    expect(MAX_TICKET_BODY).toBe(45_536);
  });
});

describe("approvedSection", () => {
  const { tickets } = textsOf(everywhere("One\n\ntwo"));
  const body = tickets[0]?.body ?? "";
  const hash = tickets[0]?.sectionHash ?? "";
  const found = { kind: "found", hash };
  const windows = (text: string) => text.replaceAll("\n", "\r\n");

  it("gives the hash of the lines between the markers", () => {
    const inner = body.slice(body.indexOf(START) + START.length + 1, body.indexOf(END) - 1);
    expect(hash).toBe(createHash("sha256").update(inner).digest("hex"));
    expect(approvedSection(body)).toEqual(found);
    expect(approvedSection(windows(body))).toEqual(found);
  });

  it("gives the same hash once a brief was added and changed", () => {
    for (const start of [body, windows(body)]) {
      const added = withBrief(start, BRIEF);
      const changed = withBrief(added, OTHER_BRIEF, HASH);
      expect(extractBrief(changed)).toMatchObject({ kind: "found", reviewed: HASH });
      for (const text of [added, changed, windows(changed), withBrief(windows(changed), BRIEF)]) expect(approvedSection(text)).toEqual(found);
    }
  });

  it("gives another hash for one changed character, and the same for a change outside", () => {
    const other = approvedSection(body.replace("One", "Ona"));
    expect(other.kind).toBe("found");
    expect(other).not.toEqual(found);
    expect(approvedSection(`Hello\n${body}\nBye`)).toEqual(found);
  });

  const FENCED = `\`\`\`\n${START}\nx\n${END}\n\`\`\``;
  const BLOCK = `<!-- klyro:brief -->\n${START}\nx\n${END}\n<!-- /klyro:brief -->`;
  it.each<[string, string, "none" | "unclear"]>([
    ["no markers", "Some text", "none"],
    ["an empty body", "", "none"],
    ["markers within a line", `a ${START}\nx\n${END} b`, "none"],
    ["markers in a code fence only", FENCED, "none"],
    ["the only section in the brief", BLOCK, "none"],
    ["no end", `${START}\nx`, "unclear"],
    ["no start", `x\n${END}`, "unclear"],
    ["the start twice", `${START}\n${START}\nx\n${END}`, "unclear"],
    ["the end twice", `${START}\nx\n${END}\n${END}`, "unclear"],
    ["two sections", `${START}\nx\n${END}\n${START}\nx\n${END}`, "unclear"],
    ["the end first", `${END}\nx\n${START}`, "unclear"],
    ["an end in the brief only", `${START}\nx\n<!-- klyro:brief -->\n${END}\n<!-- /klyro:brief -->`, "unclear"],
    ["a brief that does not end", `${START}\nx\n${END}\n<!-- klyro:brief -->\ny`, "unclear"],
    ["a brief that does not end, and no section", "<!-- klyro:brief -->\ny", "unclear"],
    ["a brief in the section", `${START}\nx\n<!-- klyro:brief -->\ny\n<!-- /klyro:brief -->\n${END}`, "unclear"],
    ["an empty brief in the section", `${START}\n<!-- klyro:brief -->\n<!-- /klyro:brief -->\n${END}`, "unclear"],
    ["a second brief in the section", `${BLOCK}\n${START}\n<!-- klyro:brief -->\n<!-- /klyro:brief -->\n${END}`, "unclear"],
  ])("does not take for a section: %s", (_name, text, kind) => {
    expect(approvedSection(text)).toEqual({ kind });
    expect(approvedSection(windows(text))).toEqual({ kind });
  });

  it("counts no marker in a code fence or in the brief beside the section", () => {
    for (const extra of [FENCED, BLOCK]) {
      expect(approvedSection(`${body}\n\n${extra}`)).toEqual(found);
      expect(approvedSection(`${extra}\n\n${body}`)).toEqual(found);
    }
  });
});
