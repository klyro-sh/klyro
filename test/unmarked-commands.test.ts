/** The warning of `klyro decision post` about a command that is not marked (src/decisions/unmarked-commands.ts). */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { decisionStore, trackRegistry } from "../src/context.js";
import { digestOf, postSchema } from "../src/decisions/model.js";
import { unmarkedCommandFields, unmarkedCommandWarning } from "../src/decisions/unmarked-commands.js";
import { parseTicketRef } from "../src/refs.js";
import { launchRecordFile } from "../src/sessions/service.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const COMMANDS = new Set(["session", "doctor", "check", "track"]);
const MARKER = "zz-marker";

interface Texts {
  why?: string;
  effect?: string;
  example?: string;
  recommendedBecause?: string;
  fact?: string;
  meanwhile?: string;
}

/** A decision whose first option is `ran-it`, with these texts and plain ones elsewhere. */
function decision({ why = "Only you can.", effect = "The session starts again.", example = "It asks you.", recommendedBecause = "Nothing else helps.", fact = "It is refused.", meanwhile = "I go on." }: Texts = {}) {
  return sampleDecision({
    id: "d1",
    why,
    evidence: [{ fact, source: "src/a.ts:1" }],
    options: [
      { id: "ran-it", label: "I ran it", effect, example },
      { id: "not-now", label: "Leave it", effect: "It waits.", example: "Nothing changes." },
    ],
    recommended: "ran-it",
    recommendedBecause,
    meanwhile,
  });
}

const fieldsOf = (texts: Texts) => unmarkedCommandFields(postSchema.parse(decision(texts)), COMMANDS);

/** Each field the check reads, by its name in the warning, in the order it names them. */
const FIELDS = [
  ["why", "why"],
  ["effect", "options.ran-it.effect"],
  ["example", "options.ran-it.example"],
  ["recommendedBecause", "recommendedBecause"],
  ["fact", "evidence.0.fact"],
  ["meanwhile", "meanwhile"],
] as const;

/** One of each kind of warning. */
const KINDS: ReadonlyArray<readonly [kind: string, texts: Texts, field: string]> = [
  ["a klyro command in a sentence", { why: `Run klyro session stop a now. ${MARKER}` }, "why"],
  ["a tool on a line of its own", { example: `Then ${MARKER}:\ngit push` }, "options.ran-it.example"],
  ["a tool after an item's mark", { fact: `1. npm install x ${MARKER}` }, "evidence.0.fact"],
  ["a ran-it with its command in the middle of a line", { effect: `Run \`klyro session stop a\` now. ${MARKER}` }, "options.ran-it.effect"],
];

describe("unmarkedCommandFields", () => {
  it.each(KINDS)("names the field with %s", (_kind, texts, field) => {
    expect(fieldsOf(texts)).toEqual([field]);
  });

  it.each(FIELDS)("reads %s", (key, name) => {
    expect(fieldsOf({ [key]: "Run klyro session stop a now." })).toEqual([name]);
    expect(fieldsOf({ [key]: "First:\n- git push" })).toEqual([name]);
  });

  it("names all fields in the order of the page's texts, each once", () => {
    const text = "git push\ngit pull and klyro doctor";
    expect(fieldsOf(Object.fromEntries(FIELDS.map(([key]) => [key, text])))).toEqual(FIELDS.map(([, name]) => name));
  });

  it("names a later option and a later fact by their own id and place", () => {
    const posted = postSchema.parse({
      ...decision(),
      evidence: [{ fact: "One.", source: "a" }, { fact: "klyro doctor", source: "b" }],
      options: [...decision().options.slice(0, 1), { id: "not-now", label: "Leave it", effect: "npx x", example: "It waits." }],
    });
    expect(unmarkedCommandFields(posted, COMMANDS)).toEqual(["options.not-now.effect", "evidence.1.fact"]);
  });

  it.each(["git", "gh", "npm", "npx", "brew", "sudo", "cd", "curl", "docker"])("knows the tool %s at a line's start, in lower case and with a further word", (tool) => {
    for (const line of [`${tool} x`, `  ${tool} -x`, `- ${tool} x`, `12. ${tool} x`]) expect(fieldsOf({ why: `Do:\n${line}` }), line).toEqual(["why"]);
    for (const line of [tool, `${tool.toUpperCase()} x`, `${tool}x y`, `Use ${tool} x`, `\`${tool} x\``, `${tool} \`x\``]) expect(fieldsOf({ why: `Do:\n${line}` }), line).toEqual([]);
  });

  it.each(["klyro doctor", "(klyro doctor)", "Run: klyro doctor.", "`x`klyro doctor", "klyro klyro doctor", "the klyro session is idle"])("takes %j for a klyro command", (why) => {
    expect(fieldsOf({ why })).toEqual(["why"]);
  });

  it.each([
    "the klyro page is idle",
    "Git is not installed",
    "git",
    "klyro checks are green",
    "my-klyro session",
    "my_klyro session",
    "x/klyro session",
    "x.klyro session",
    "éklyro session",
    "klyro session-x",
    "Klyro session",
    "klyro\nsession",
    "klyro `session`",
    "Run `klyro doctor` to see it.",
    "No command here.",
  ])("takes %j for no command", (why) => {
    expect(fieldsOf({ why })).toEqual([]);
  });

  it("is content with the same commands once they are marked", () => {
    expect(
      fieldsOf({
        why: "Run this now:\n`klyro session stop a`",
        example: "Then:\n`git push`",
        fact: "1. `npm install x`",
        effect: "Run:\n1. `klyro session stop a`\n2. `klyro session start manager o/r#1`\n\nThen `current-state.md` is read.",
      }),
    ).toEqual([]);
  });

  it("holds only the effect of ran-it to a command alone on its line, and only when it has code", () => {
    const inline = "Run `klyro doctor` now.";
    expect(fieldsOf({ effect: inline })).toEqual(["options.ran-it.effect"]);
    expect(fieldsOf({ effect: `- ${inline}` })).toEqual(["options.ran-it.effect"]);
    expect(fieldsOf({ example: inline })).toEqual([]);
    expect(fieldsOf({ effect: "You install Docker on this machine." })).toEqual([]);
    const posted = postSchema.parse({ ...decision(), options: [...decision().options.slice(0, 1), { id: "other", label: "Do it", effect: inline, example: "x" }] });
    expect(unmarkedCommandFields(posted, COMMANDS)).toEqual([]);
  });
});

/** `klyro decision post` on folders of its own. */
async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const clock = new FakeClock();
  const secretStore = new FakeSecretStore();
  const env: Record<string, string> = {};
  const program = (seen: { out: string; err: string; failed: boolean }, stdin: string) =>
    buildProgram({
      env,
      paths,
      clock,
      secretStore,
      run: fakeRunner(() => undefined).run,
      out: (text) => void (seen.out += text),
      err: (text) => void (seen.err += text),
      fail: () => void (seen.failed = true),
      interactive: async () => 0,
      stdin: async () => stdin,
    }).exitOverride();
  const post = async (stdin: unknown, change: (built: ReturnType<typeof program>) => void = () => {}) => {
    const seen = { out: "", err: "", failed: false };
    const built = program(seen, typeof stdin === "string" ? stdin : JSON.stringify(stdin));
    change(built);
    const error = await built.parseAsync(["node", "klyro", "decision", "post", "--file", "-"]).then(() => undefined, (e: Error) => e.message);
    return { ...seen, error };
  };
  const folder = join(paths.stateDir, "decisions");
  const files = async () => (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
  const stored = async () => JSON.parse(await readFile(join(folder, "d1.json"), "utf8")) as { digest: string; posted: unknown };
  return { paths, clock, env, secretStore, post, files, stored, store: decisionStore({ paths, clock }) };
}

const WAIT = "Wait for the answer in the background with `klyro decision wait d1`.\n";
const POSTED = `d1\nPosted. The owner answers at http://localhost:6767/inbox\n${WAIT}`;
const ALREADY = `d1\nAlready posted with this content; nothing changed.\n${WAIT}`;
const warning = (fields: string) =>
  `Warning: a command seems to be unmarked in ${fields}. Put each command the owner is to run alone on its line, in backticks, so that the page offers Copy; put one that is only named in backticks. To correct it, withdraw this decision and post it again (klyro:decision-brief).\n`;

describe("klyro decision post", () => {
  it.each(KINDS)("posts %s all the same, and warns on standard error, again when it is posted again", async (_kind, texts, field) => {
    const w = await world();
    const posted = decision(texts);
    expect(await w.post(posted)).toEqual({ out: POSTED, err: warning(field), failed: false, error: undefined });
    expect(warning(field)).not.toContain(MARKER);
    const stored = await w.stored();
    expect(stored.digest).toBe(digestOf(postSchema.parse(posted)));
    expect(stored.posted).toEqual(postSchema.parse(posted));
    expect(await w.post(posted)).toEqual({ out: ALREADY, err: warning(field), failed: false, error: undefined });
  });

  it("takes the corrected decision under the same id once the first is withdrawn, and prints the new id", async () => {
    const w = await world();
    expect((await w.post(decision({ why: "Run klyro doctor now." }))).err).toBe(warning("why"));
    await w.store.withdraw("d1", "a command was not marked");
    const again = await w.post(decision({ why: "Run this now:\n`klyro doctor`" }));
    expect(again).toMatchObject({ err: "", error: undefined });
    expect(again.out).toMatch(/^d1-2\nPosted\. /);
  });

  it("names several fields in one line", async () => {
    const w = await world();
    expect((await w.post(decision({ meanwhile: "git push", why: "klyro doctor" }))).err).toBe(warning("why, meanwhile"));
    expect(unmarkedCommandWarning(["why", "meanwhile"])).toBe(warning("why, meanwhile").trimEnd());
  });

  it("says nothing about a decision without an unmarked command", async () => {
    const w = await world();
    expect(await w.post(decision({ why: "See `klyro doctor` for it." }))).toEqual({ out: POSTED, err: "", failed: false, error: undefined });
  });

  it("knows a command that was registered after its own", async () => {
    const w = await world();
    const posted = decision({ why: "Run klyro brandnew now." });
    expect((await w.post(posted)).err).toBe("");
    expect((await w.post(posted, (program) => void program.command("brandnew"))).err).toBe(warning("why"));
  });

  it("gives no warning for a decision that a gate lets the manager take", async () => {
    const w = await world();
    await writeFile(w.paths.configFile, JSON.stringify({ gates: { messagePeople: "decide" } }));
    await trackRegistry(w.paths).add(parseTicketRef("o/r#1"), new Date(w.clock.now()));
    Object.assign(w.env, { KLYRO_ROLE: "manager", KLYRO_SESSION: "m1", KLYRO_REF: "o/r#1" });
    const file = launchRecordFile(w.paths.stateDir, "m1");
    await mkdir(join(file, ".."), { recursive: true });
    const env = { ...w.env, KLYRO_CONFIG_DIR: w.paths.configDir, KLYRO_STATE_DIR: w.paths.stateDir };
    await writeFile(file, JSON.stringify({ version: 1, argv: ["claude"], env, cwd: "/m", sandbox: false, settingsSha256: "a".repeat(64) }));
    const result = await w.post({ ...decision({ why: "Run klyro doctor now." }), session: "m1", askFirst: "message-people" });
    expect(result).toMatchObject({ err: "", error: undefined });
    expect(result.out).toMatch(/^Not asked: /);
    expect(await w.files()).toEqual([]);
  });

  it("gives a refused decision its error alone", async () => {
    const w = await world();
    await w.secretStore.write("openai", "made-up-value-0001");
    const why = "Run klyro doctor now.";
    for (const [input, error] of [
      [`klyro doctor ${MARKER}`, /^the decision is not JSON$/],
      [{ ...decision({ why }), evidence: [] }, /^the decision is not complete:\n- evidence: /],
      [decision({ why: `${why} made-up-value-0001` }), /^Nothing was recorded or sent: it holds the stored secret openai/],
    ] as const) {
      const result = await w.post(input);
      expect(result).toMatchObject({ out: "", err: "" });
      expect(result.error).toMatch(error);
    }
    expect(await w.files()).toEqual([]);
  });
});
