/**
 * The tracker's marks (src/tracker/marks.ts): GitHub's label names, how a
 * ticket's marks are read, the clerk's checks on closed tickets that use
 * them, and that no label name is spelt outside src/github/ (klyro-sh/klyro#274).
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { KLYRO_LABELS } from "../src/github/labels.js";
import { isFinished, needsClerk } from "../src/pipeline/clerk.js";
import { parseTicketRef } from "../src/refs.js";
import type { Ticket } from "../src/tickets/model.js";
import { STATUSES } from "../src/tickets/status.js";
import { marksFor } from "../src/tracker/marks.js";

function ticket(labels: readonly string[], closed = true): Ticket {
  return {
    ref: parseTicketRef("o/r#2"),
    title: "Two",
    url: "https://github.com/o/r/issues/2",
    closed,
    status: closed ? "done" : "new",
    labels,
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
  };
}

describe("GitHub's marks", () => {
  const marks = marksFor("github");

  it("reads a status mark in any case", () => {
    expect(marks.marked(ticket(["Klyro:Done"]))).toEqual(["done"]);
  });

  it("reads every status mark, in STATUSES order", () => {
    expect(marks.marked(ticket(["klyro:done", "klyro:review"]))).toEqual(["review", "done"]);
  });

  it("reads no status from no labels", () => {
    expect(marks.marked(ticket([]))).toEqual([]);
  });

  it("never counts a prefix, another mark or a bare status", () => {
    expect(marks.marked(ticket(["klyro:reviewed", "klyro:done-old", "klyro:track", "klyro:ask-before-merge", "done"]))).toEqual([]);
  });

  it("reads the mark a closed ticket still carries", () => {
    expect(marks.marked(ticket(["klyro:working"], true))).toEqual(["working"]);
  });

  it("names GitHub's labels", () => {
    expect(marks.track).toBe("klyro:track");
    expect(marks.askBeforeMerge).toBe("klyro:ask-before-merge");
    expect(marks.urgent).toBe("klyro:urgent");
    expect(marks.triage).toBe("klyro:triage");
    expect(marksFor("linear").triage).toBe("klyro:triage");
    expect(STATUSES.map((s) => marks.status(s))).toEqual(["klyro:new", "klyro:ready", "klyro:working", "klyro:review", "klyro:held", "klyro:done"]);
  });
});

describe("the clerk's checks on closed tickets", () => {
  it("finds a ticket finished only when closed and still marked done", () => {
    expect(isFinished(ticket(["Klyro:Done"]))).toBe(true);
    expect(isFinished(ticket(["klyro:done", "klyro:review"]))).toBe(true);
    expect(isFinished(ticket(["klyro:review"]))).toBe(false);
    expect(isFinished(ticket([]))).toBe(false);
    expect(isFinished(ticket(["klyro:done"], false))).toBe(false);
  });

  it("follows a closed ticket only while it is marked working, review or held", () => {
    for (const labels of [["klyro:working"], ["klyro:held"], ["Klyro:Review"], ["klyro:done", "klyro:held"]]) expect(needsClerk(ticket(labels))).toBe(true);
    for (const labels of [[], ["klyro:done"], ["klyro:ready"], ["klyro:reviewed"], ["klyro:held-old"]]) expect(needsClerk(ticket(labels))).toBe(false);
  });
});

const SRC = join(import.meta.dirname, "..", "src");
const LABEL = /klyro:(new|ready|working|review|held|done|track|ask-before-merge|urgent)(?![\w-])/;
/** The triage's label is also the name of its skill, so it has a check of its own. `klyro:triage-issue` is a marker. */
const TRIAGE = /klyro:triage(?!-)/;
const TEMPLATE = /klyro:\$\{/;
const PREFIX = /(["'`])klyro:\1/;
/** `klyro:${...}` that names no label: a skill name and the quality report's comment markers. */
const TEMPLATE_ALLOWED = new Set(["plugin/hooks.ts", "quality/report.ts"]);

/** The rules a line breaks, given the file it is in (relative to src/, with `/`). */
function broken(file: string, text: string): string[] {
  const rules: string[] = [];
  if (LABEL.test(text)) rules.push("label name");
  if (TEMPLATE.test(text) && !TEMPLATE_ALLOWED.has(file)) rules.push("klyro:${ template");
  if (PREFIX.test(text)) rules.push('"klyro:" literal');
  return rules;
}

async function sources(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sources(path)));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

describe("label names outside src/github", () => {
  it("flags what it must", () => {
    for (const text of ['"klyro:done"', "`klyro:${s}`", '"klyro:"', "is labelled klyro:ask-before-merge", "`klyro:track`", "klyro:urgent"]) {
      expect(broken("x.ts", text), text).not.toEqual([]);
    }
  });

  it("leaves markers, skill names and the result marker alone", () => {
    for (const text of ["<!-- klyro:reviewed sha256=abc -->", "`<!-- klyro:finding ${finding.id} -->`", "klyro:brief", "klyro:result", "the klyro:worker skill"]) {
      expect(broken("x.ts", text), text).toEqual([]);
    }
  });

  it("finds none in src outside src/github", async () => {
    const found: string[] = [];
    for (const path of await sources(SRC)) {
      const file = relative(SRC, path).split(sep).join("/");
      if (file.startsWith("github/")) continue;
      const lines = (await readFile(path, "utf8")).split("\n");
      lines.forEach((line, i) => {
        for (const rule of broken(file, line)) found.push(`src/${file}:${i + 1}: ${rule}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("spells the triage's label only in the start prompt, which names the skill", async () => {
    for (const text of ['"klyro:triage"', "the label klyro:triage.", "`klyro:triage`"]) expect(TRIAGE.test(text), text).toBe(true);
    expect(TRIAGE.test("<!-- klyro:triage-issue abc -->")).toBe(false);
    const found: string[] = [];
    for (const path of await sources(SRC)) {
      const file = relative(SRC, path).split(sep).join("/");
      if (file.startsWith("github/")) continue;
      for (const line of (await readFile(path, "utf8")).split("\n")) for (const _ of line.matchAll(new RegExp(TRIAGE, "g"))) found.push(`${file}: ${line.trim()}`);
    }
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^triage-start\.ts: export const TRIAGE_PROMPT = "You are the Klyro triage session\. Load the klyro:triage skill and follow it\."/);
  });

  it("gives a track's repo no triage label", () => {
    expect(KLYRO_LABELS.map((label) => label.name)).toEqual([...STATUSES.map((s) => `klyro:${s}`), "klyro:track", "klyro:ask-before-merge", "klyro:urgent"]);
  });

  it("leaves src/tickets/status.ts with no label text", async () => {
    expect(await readFile(join(SRC, "tickets", "status.ts"), "utf8")).not.toContain("klyro:");
  });
});
