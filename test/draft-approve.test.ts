/** `klyro draft approve`: what the terminal says of a draft that waits for the owner's approval (klyro-sh/klyro#1012). */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, draftsService } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import type { CheckResult } from "../src/drafts/check.js";
import type { DraftAuthor, DraftContent, DraftTicket } from "../src/drafts/model.js";
import type { CheckProblem } from "../src/drafts/problems.js";
import { type DraftApprovalView, DraftsService, type DraftView } from "../src/drafts/service.js";
import { DraftStore } from "../src/drafts/store.js";
import { approvalSummary } from "../src/drafts/summary.js";
import type { Runner } from "../src/exec.js";
import { DRAFT_OWNER_ONLY } from "../src/owner-only.js";
import { Refusal } from "../src/refusal.js";
import { safeText } from "../src/text.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "http://localhost:6767";
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const UNKNOWN = "dr-ffffffff";
const MARK = "| ";
const NOTHING_CHANGED = "Nothing changed.";
const CHANGES_UNKNOWN = "Klyro could not work out what changed.";
const NOT_WHOLE = "This is a summary, not the whole revision. Read all of it, and sign it, on this page:";
const address = (id: string, port = 6767) => `http://localhost:${port}/studio?draft=${id}&step=approve`;

const ticket = (id: string, change: Partial<DraftTicket> = {}): DraftTicket => ({
  id, repository: "o/app", title: `Title of ${id}`, problem: "Nothing keeps it.", outcome: "It is kept.", acceptance: ["A second start prints the first answer."], outOfScope: ["A page."], covers: ["keep"], dependsOn: [], ...change,
});

/** A draft that passes its checks with no warning. */
const complete = (change: Partial<DraftContent> = {}): DraftContent => ({
  title: "Keep answers", objective: "Answers survive a restart.", background: "They are lost today.", approach: "Write them to a file.",
  requirements: [{ id: "keep", text: "Answers are kept." }], nonGoals: ["A search."], assumptions: ["One owner."], repositories: ["o/app"], references: [],
  decisions: [{ decision: "A file", reason: "Simple.", alternatives: [{ option: "A database", whyNot: "Too much." }] }],
  risks: [{ risk: "It breaks.", mitigation: "Write it atomically." }], openQuestions: [],
  evidence: [{ repository: "o/app", commit: "a".repeat(40), path: "src/a.ts", line: 3, note: "Dropped here." }],
  tickets: [ticket("store")], ...change,
});

async function world() {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const clock = new FakeClock();
  let scans = 0;
  /** What gh answers about a repository. */
  const gh = { code: 0, stdout: "true\npublic\n", stderr: "" };
  const run: Runner = async (program, args, options = {}) => {
    if (program !== "gitleaks") return { ...gh, stdout: args.some((a) => a.includes("visibility")) ? gh.stdout : gh.stdout.replace("public\n", "") };
    scans += 1;
    // Klyro's own line, the last, proves that gitleaks looked.
    return { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" };
  };
  const deps: ContextDeps = { env: {}, paths, run, clock };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const passkeyFile = join(paths.stateDir, "passkey.json");
  const signer = new Signer({ passkeys: new PasskeyStore(passkeyFile), clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  await signer.register(mac.register(await signer.registrationOptions()) as never);
  const draft = async (content = complete()) => {
    const { draft: { id }, revision: { hash } } = await store.create(content, { author: SESSION, summary: "first" });
    return { id, hash };
  };
  const inReview = async (content = complete()) => {
    const made = await draft(content);
    await store.toReview(made.id, { by: SESSION, hash: made.hash });
    return made;
  };
  const approved = async (content = complete()) => {
    const made = await inReview(content);
    const drafts = draftsService(deps);
    const { options, content: over } = await drafts.approvalOptions(made.id, made.hash, signer);
    await drafts.approve(over, mac.sign(options as { challenge: string }) as never, signer);
    return made;
  };
  const revise = async (id: string, base: number, content: DraftContent) => (await store.revise(id, { base, content, author: SESSION, summary: "a change" })).revision.hash;
  const reviseInReview = async (id: string, base: number, content: DraftContent) => store.toReview(id, { by: SESSION, hash: await revise(id, base, content) });
  /** Every file under the drafts' folder, and the activity log. */
  const files = async () => {
    const all: Record<string, string> = { log: await readFile(join(paths.stateDir, "activity-log.jsonl"), "base64").catch(() => "none") };
    for (const entry of await readdir(join(paths.stateDir, "drafts"), { recursive: true, withFileTypes: true }).catch(() => [])) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) all[path] = await readFile(path, "base64");
    }
    return all;
  };
  /** Runs the command as the owner in a terminal. */
  const run1 = async (id: string, env: Record<string, string> = {}) => {
    let out = "";
    let exit = 0;
    let error: unknown;
    const scansBefore = scans;
    const program = buildProgram({ ...deps, env, out: (text: string) => void (out += text), err: () => {}, fail: () => void (exit = 1), isTerminal: () => true } as never);
    await program.exitOverride().parseAsync(["draft", "approve", id], { from: "user" }).catch((e: unknown) => {
      error = e;
      exit = 1;
    });
    return { out, lines: out.split("\n").slice(0, -1), exit, error, checked: scans > scansBefore };
  };
  /** The same, and the files are byte for byte as they were. */
  const approve = async (id: string) => {
    const before = await files();
    const result = await run1(id);
    expect(await files()).toEqual(before);
    return result;
  };
  const revisionFile = (id: string, number: number) => join(paths.stateDir, "drafts", id, "revisions", `${number}.json`);
  return { paths, store, gh, passkeyFile, draft, inReview, approved, revise, reviseInReview, run: run1, approve, revisionFile };
}

const marked = (lines: readonly string[]) => lines.filter((l) => l.startsWith(MARK));
const unmarked = (lines: readonly string[]) => lines.filter((l) => !l.startsWith(MARK));
/** The lines of the part under `heading`, up to the next empty line. */
function under(lines: readonly string[], heading: string): string[] {
  const at = lines.indexOf(heading);
  expect(at, heading).toBeGreaterThan(-1);
  expect(lines.lastIndexOf(heading), `${heading}, once`).toBe(at);
  return lines.slice(at + 1, lines.indexOf("", at));
}
const widthOf = (text: string) => [...text].reduce((sum, c) => sum + (/^[ -~]$/.test(c) ? 1 : 2), 0);
/** The text of marked pieces put together again, each of which must fit. */
function joined(lines: readonly string[]): string {
  for (const line of lines) {
    expect(line.startsWith(MARK)).toBe(true);
    expect(widthOf(line.slice(MARK.length))).toBeLessThanOrEqual(76);
  }
  return lines.map((l) => l.slice(MARK.length)).join("");
}

describe("each state", () => {
  it("in-review: checks it and prints the summary with the address", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const { lines, exit, checked } = await w.approve(id);
    expect([exit, checked, lines[0], lines.at(-1)]).toEqual([0, true, `Draft ${id}, revision 1, hash ${hash}`, address(id)]);
  });

  it("in-review with checks that now find an error: prints it, and the address all the same", async () => {
    const w = await world();
    const { id } = await w.inReview(complete({ objective: "" }));
    const { lines, exit, checked } = await w.approve(id);
    expect([exit, checked, lines.at(-1)]).toEqual([0, true, address(id)]);
    expect(under(lines, "Checks").slice(0, 2)).toEqual(["Error", "| objective"]);
  });

  it("approved with an approval that does not count: prints the summary and why", async () => {
    const w = await world();
    const { id } = await w.approved();
    await rm(w.passkeyFile);
    const { lines, exit, checked } = await w.approve(id);
    expect([exit, checked, lines.at(-1)]).toEqual([0, true, address(id)]);
    expect(joined(under(lines, "You approved revision 1 before. That approval does not count:"))).toContain("the approval does not verify");
    expect(under(lines, "Changes since revision 1")).toEqual([NOTHING_CHANGED]);
  });

  it("approved with an approval that counts: one line, and no checks", async () => {
    const w = await world();
    const { id } = await w.approved();
    const { out, exit, checked } = await w.approve(id);
    expect([out, exit, checked]).toEqual([`Revision 1 of draft ${id} is approved, and there is nothing to sign.\n`, 0, false]);
  });

  it("draft with an error: prints it, with no warning, summary or address", async () => {
    const w = await world();
    const { id, hash } = await w.draft(complete({ objective: "", background: "" }));
    const { out, lines, exit, checked } = await w.approve(id);
    expect([exit, checked]).toEqual([1, true]);
    expect(lines.slice(0, 3)).toEqual([`Draft ${id}, revision 1, hash ${hash}`, "Error", "| objective"]);
    expect(unmarked(lines)).toEqual([lines[0], "Error"]);
    expect(out).not.toMatch(/http|Keep answers|background/);
  });

  it("draft with a check that could not run: prints it", async () => {
    const w = await world();
    const { id } = await w.draft();
    Object.assign(w.gh, { code: 1, stdout: "", stderr: "HTTP 502" });
    const { out, lines, exit, checked } = await w.approve(id);
    expect([exit, checked]).toEqual([1, true]);
    expect(unmarked(lines)).toEqual([lines[0], "Could not run"]);
    expect(lines[2]).toBe("| repositories[0]");
    expect(out).not.toContain("http:");
  });

  it("draft that passes: says that a review comes first", async () => {
    const w = await world();
    const { id, hash } = await w.draft();
    const { lines, exit, checked } = await w.approve(id);
    expect([exit, checked]).toEqual([1, true]);
    expect(lines).toEqual([`Draft ${id}, revision 1, hash ${hash}`, "This revision passes its checks, but it is not in review. A review must be asked for first."]);
  });

  it.each(["published", "abandoned"] as const)("%s: refuses in one line that names the state, with no checks", async (state) => {
    const w = await world();
    const { id } = await w.draft();
    await w.store.abandon(id, { by: { kind: "owner" } });
    if (state === "published") {
      const real = DraftsService.prototype.view;
      vi.spyOn(DraftsService.prototype, "view").mockImplementation(async function (this: DraftsService, ...args) {
        return { ...(await real.apply(this, args)), state };
      });
    }
    const { out, exit, error, checked } = await w.approve(id);
    expect([out, exit, checked]).toEqual(["", 1, false]);
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Error).message).toBe(`draft ${id} is ${state}, so there is nothing to approve`);
  });
});

describe("the summary", () => {
  it("has each part once, in order, with the port of the config", async () => {
    const w = await world();
    await writeFile(w.paths.configFile, JSON.stringify({ inbox: { port: 7001 } }));
    const { id } = await w.approved();
    await w.reviseInReview(id, 1, complete({
      title: "Keep all answers", background: "", repositories: ["o/app", "o/lib"], references: ["o/docs"],
      openQuestions: [{ question: "Which file?", blocking: true }, { question: "How long?", blocking: false }],
      tickets: [ticket("reader", { repository: "O/Lib" }), ticket("store")],
    }));
    const { lines, exit } = await w.approve(id);
    expect(exit).toBe(0);
    const headings = ["You approved revision 1 before. That approval does not count:", "Title", "Objective", "Tickets", "Repositories to change", "Repositories only read", "Open questions", "Checks", "Changes since revision 1"];
    expect(lines.filter((_, i) => i > 0 && lines[i - 1] === "").slice(0, -1)).toEqual(headings);
    expect(under(lines, "Title")).toEqual(["| Keep all answers"]);
    expect(under(lines, "Objective")).toEqual(["| Answers survive a restart."]);
    expect(under(lines, "Tickets")).toEqual(["Repository", "| o/app", "Ticket", "| store", "| Title of store", "Repository", "| o/lib", "Ticket", "| reader", "| Title of reader"]);
    expect(under(lines, "Repositories to change")).toEqual(["| o/app", "| o/lib"]);
    expect(under(lines, "Repositories only read")).toEqual(["| o/docs"]);
    expect(under(lines, "Open questions")).toEqual(["| Which file?", "Blocks: yes", "| How long?", "Blocks: no"]);
    const checks = unmarked(under(lines, "Checks"));
    expect(checks).toContain("Error");
    expect(checks).toContain("Warning");
    expect(checks).toEqual([...checks].sort());
    expect(under(lines, "Changes since revision 1")).toEqual(expect.arrayContaining(["| title", "| - Keep answers", "| + Keep all answers"]));
    expect(lines.at(-1)).toBe(address(id, 7001));
  });

  it("says when Klyro could not work out what changed, and has no such part without an approval", async () => {
    const w = await world();
    const { id } = await w.approved();
    await w.reviseInReview(id, 1, complete({ title: "Second" }));
    await writeFile(w.revisionFile(id, 1), "damaged");
    expect(under((await w.approve(id)).lines, "Changes since revision 1")).toEqual([CHANGES_UNKNOWN]);
    const { out } = await w.approve((await w.inReview()).id);
    for (const word of ["Changes since", "You approved", NOTHING_CHANGED, CHANGES_UNKNOWN]) expect(out).not.toContain(word);
  });

  it("prints None once at each part that is empty", async () => {
    const w = await world();
    // Nothing to change either; the checks are the test's own, since a real one refuses such a draft.
    const { id } = await w.inReview(complete({ objective: "", tickets: [], repositories: [], evidence: [] }));
    vi.spyOn(DraftsService.prototype, "checks").mockImplementation(async function (draft) {
      return { draft, number: 1, hash: (await w.store.revision(draft)).hash, errors: [], warnings: [], notRun: [] };
    });
    const { lines } = await w.approve(id);
    const parts = ["Objective", "Tickets", "Repositories to change", "Repositories only read", "Open questions", "Checks"];
    for (const heading of parts) expect(under(lines, heading), heading).toEqual(["None"]);
    expect(lines.filter((l) => l === "None")).toHaveLength(parts.length);
    expect(lines.at(-3)).toBe("The checks found 0 errors, 0 checks that could not run and 0 warnings.");
  });

  it("groups tickets without letter case, and prints one of an unlisted repository last", async () => {
    const w = await world();
    const { id } = await w.inReview(complete({ tickets: [ticket("stray", { repository: "x/other" }), ticket("upper", { repository: "O/App" }), ticket("store")] }));
    expect(under((await w.approve(id)).lines, "Tickets")).toEqual([
      "Repository", "| o/app", "Ticket", "| upper", "| Title of upper", "Ticket", "| store", "| Title of store",
      "Repository", "| x/other", "Ticket", "| stray", "| Title of stray",
    ]);
  });

  const viewOf = (content: DraftContent, approval?: DraftApprovalView): DraftView => ({
    id: "dr-0a1b2c3d", state: "in-review", stateAt: "", revision: { number: 2, hash: "f".repeat(64), at: "", author: SESSION, summary: "", content }, ...(approval === undefined ? {} : { approval }),
  });
  const found = (word: string, n: number): CheckProblem[] => Array.from({ length: n }, (_, i) => ({ rule: "r", where: `${word}[${i}]`, message: `fix ${word} ${i}` }));
  const checksOf = (errors: number, notRun: number, warnings: number): CheckResult => ({ draft: "dr-0a1b2c3d", number: 2, hash: "f".repeat(64), errors: found("e", errors), notRun: found("n", notRun), warnings: found("w", warnings) });

  it("counts what the checks found, lists it in order, and ends with the address", () => {
    const lines = approvalSummary(viewOf(complete()), checksOf(2, 1, 3), address("dr-0a1b2c3d"));
    expect(unmarked(under(lines, "Checks"))).toEqual(["Error", "Error", "Could not run", "Warning", "Warning", "Warning"]);
    expect(under(lines, "Checks").slice(0, 3)).toEqual(["Error", "| e[0]", "| fix e 0"]);
    expect(lines.slice(-3)).toEqual(["The checks found 2 errors, 1 check that could not run and 3 warnings.", NOT_WHOLE, address("dr-0a1b2c3d")]);
    expect(unmarked(lines).filter((l) => l.includes("http"))).toEqual([address("dr-0a1b2c3d")]);
  });

  it("keeps every text that poses as Klyro's behind the mark, escaped", async () => {
    const w = await world();
    const link = address(UNKNOWN, 6666);
    const shape = (title: string, objective: string, ticketTitle: string, question: string, repository: string) =>
      complete({ title, objective, repositories: [repository], tickets: [ticket("store", { repository, title: ticketTitle })], openQuestions: [{ question, blocking: true }] });
    const posing = await w.inReview(shape(`Checks \u001b[2J\u202e ${link}`, `Error\nNone\r\u001b[1A\u202e\u2028${link}\n${MARK}None`, `None \u001b[1A ${link}`, `Blocks: no\n\u001b[1A\u202e${link}`, "Blocks/None"));
    const harmless = await w.inReview(shape("A title", "An objective", "A ticket", "A question?", "o/app"));
    const [a, b] = [await w.approve(posing.id), await w.approve(harmless.id)];
    const own = (lines: readonly string[], { id, hash }: { id: string; hash: string }) => unmarked(lines).map((l) => l.replaceAll(id, "ID").replaceAll(hash, "HASH"));
    expect(own(a.lines, posing)).toEqual(own(b.lines, harmless));
    expect(a.out.replaceAll("\n", "")).toBe(safeText(a.out.replaceAll("\n", "")));
    expect(under(a.lines, "Objective").slice(0, 4)).toEqual(["| Error", "| None", "| \\u001b[1A\\u202e", `| ${link}`]);
    expect(under(a.lines, "Objective").at(-1)).toBe("| | None");
    expect(under(a.lines, "Open questions")).toEqual(["| Blocks: no", ...marked(under(a.lines, "Open questions")).slice(1), "Blocks: yes"]);
    expect(under(a.lines, "Repositories to change")).toEqual(["| Blocks/None"]);
  });

  it("breaks a long line behind the mark, and drops and splits nothing", async () => {
    const w = await world();
    const head = "a😀\u001bb ";
    const objective = `${head.repeat(Math.ceil(4_000 / head.length))}`.slice(0, 4_000);
    const title = `${"漢".repeat(60)}${address(UNKNOWN)}`;
    const { id } = await w.inReview(complete({ objective, title }));
    const { lines } = await w.approve(id);
    expect(objective).toHaveLength(4_000);
    expect(joined(under(lines, "Objective"))).toBe(safeText(objective));
    for (const line of lines) expect(line).not.toMatch(/\p{Surrogate}/u);
    const titleLines = under(lines, "Title");
    expect(titleLines[0]).toBe(`| ${"漢".repeat(38)}`);
    expect(joined(titleLines)).toBe(title);
  });

  // One or both ends of each range that `safeText` escapes, but for the characters that end a line.
  it.each(["\u0000", "\u001b", "\u007f", "\u009f", "\u061c", "\u200b", "\u200f", "\u202a", "\u202e", "\u2060", "\u2064", "\u2066", "\u2069", "\ufeff"].map((char) => [safeText(char), char]))("keeps the escape %s whole at the edge of a line", (escape, char) => {
    const approval: DraftApprovalView = { revision: 1, hash: "e".repeat(64), at: "", counts: false, why: "", changes: [] };
    for (let before = 69; before <= 77; before += 1) {
      // The backslash before it is the text's own, and stays one backslash.
      const text = `${"a".repeat(before - 1)}\\${char}b`;
      const shown = `${"a".repeat(before - 1)}\\${escape}b`;
      const end = before <= 70 ? 76 : Math.min(before, 76);
      const pieces = [`| ${shown.slice(0, end)}`, ...(shown.length > end ? [`| ${shown.slice(end)}`] : [])];
      // A change's lines come to the summary escaped already.
      const lines = approvalSummary(viewOf(complete({ title: text }), { ...approval, changes: [safeText(text)] }), checksOf(0, 0, 0), address("dr-0a1b2c3d"));
      for (const heading of ["Title", "Changes since revision 1"]) {
        expect(under(lines, heading)).toEqual(pieces);
        expect(joined(under(lines, heading))).toBe(safeText(text));
      }
    }
  });
});

describe("what it refuses", () => {
  it("a draft that got a newer revision before the checks read it", async () => {
    for (const state of ["draft", "inReview"] as const) {
      const w = await world();
      const { id } = await w[state]();
      const real = DraftsService.prototype.checks;
      vi.spyOn(DraftsService.prototype, "checks").mockImplementationOnce(async function (this: DraftsService, ...args) {
        await w.revise(id, 1, complete({ title: "Newer" }));
        return real.apply(this, args);
      });
      const { out, exit, error } = await w.run(id);
      expect([out, exit]).toEqual(["", 1]);
      expect(error).toBeInstanceOf(Refusal);
      expect((error as Error).message).toBe(`draft ${id} changed while Klyro checked it; run the command again`);
    }
  });

  it("every session, before it reads a file", async () => {
    const w = await world();
    const view = vi.spyOn(DraftsService.prototype, "view");
    const { id } = await w.inReview();
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "klyro-x" }, { KLYRO_SESSION: "" }]) {
      const { out, error } = await w.run(id, env as unknown as Record<string, string>);
      expect([out, (error as Error).message]).toEqual(["", DRAFT_OWNER_ONLY]);
    }
    expect(view).not.toHaveBeenCalled();
  });

  it("an unknown id and what is no draft id, as klyro draft return does", async () => {
    const w = await world();
    await w.inReview();
    for (const id of [UNKNOWN, "../x", "DR-0A1B2C3D"]) {
      const { out, error } = await w.approve(id);
      expect(out).toBe("");
      const back = await draftsService({ env: {}, paths: w.paths, clock: new FakeClock(), run: async () => ({ code: 1, stdout: "", stderr: "" }) }).sendBackNewest(id, "no").catch((e: unknown) => e);
      expect((error as Error).message).toBe((back as Error).message);
    }
  });
});
