/** The texts sessions hand to Klyro's commands (src/commands/session-texts.ts), and a session's screen, against the values of the secret store. */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { CHECKED_COMMANDS, UNCHECKED_COMMANDS } from "../src/commands/session-texts.js";
import type { Runner } from "../src/exec.js";
import { peekText } from "../src/runtimes/claude-code/screen.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import { LEFT_OUT } from "../src/secret-store/forms.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { INPUT_BOX } from "../src/sessions/screen-redact.js";
import { SessionService } from "../src/sessions/service.js";
import { RECORDED_COMMANDS } from "../src/terminal-activity.js";
import { portalActions } from "../src/web/actions.js";
import { sampleDecision } from "./decision-fixtures.js";
import { content, part, put } from "./egress-serve-fakes.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { EMPTY_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const VALUE = 'made-up "value" 0001';
const TEXT = `zz-before ${VALUE} zz-after`;
const CLEAN = "a text with no secret in it";
const S = "klyro-worker-o-r-2-abcdef";
const WORKER = { KLYRO_SESSION: S, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", KLYRO_TRACK: "o/r#1" };

/** A store that counts what it was asked, and whose parts a test can break with any error. */
class Store extends FakeSecretStore {
  lists = 0;
  listError: Error | undefined;
  readError: Error | undefined;
  override async list(): Promise<string[]> {
    this.lists += 1;
    if (this.listError !== undefined) throw this.listError;
    return super.list();
  }
  override async readAll(): Promise<ReadonlyMap<string, string>> {
    if (this.readError !== undefined) throw this.readError;
    return super.readAll();
  }
}

/** Track o/r#1 with ticket o/r#2, a running worker session on it, and a store that holds VALUE unless `empty`. */
async function world({ empty = false, screen = EMPTY_SCREEN } = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ janitor: { enabled: false } }));
  const cwd = await tempDir();
  const gh = new FakeGitHub();
  gh.addIssue("o/r#1", { title: "Track", labels: ["klyro:track"], subIssues: ["o/r#2"] });
  gh.addIssue("o/r#2", { title: "Two", labels: ["klyro:new"] });
  const clock = new FakeClock();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: S, role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(clock.now()).toISOString(), track: "o/r#1" });
  const secretStore = new Store();
  if (!empty) await secretStore.write("openai", VALUE);
  const tmux: string[][] = [];
  const typed: string[] = [];
  const run: Runner = async (program, args) => {
    if (program !== "tmux") return { code: 127, stdout: "", stderr: `${program}: not found` };
    tmux.push([...args]);
    if (args.includes("set-buffer")) typed.push(args.at(-1) ?? "");
    if (args.includes("list-panes")) return { code: 0, stdout: `${S}|0||0\n`, stderr: "" };
    return { code: 0, stdout: args.includes("capture-pane") ? screen : "", stderr: "" };
  };
  const seen = { out: "", err: "", failed: 0, stdin: "" };
  const deps: ProgramDeps = {
    env: { GITHUB_TOKEN: "t" },
    paths,
    cwd,
    clock,
    run,
    secretStore,
    out: (text) => void (seen.out += text),
    err: (text) => void (seen.err += text),
    fail: () => void (seen.failed += 1),
    interactive: async () => 0,
    github: { fetch: gh.fetch, throttle: false },
    stdin: async () => seen.stdin,
  };
  const klyro = async (argv: readonly string[], env: Record<string, string> = {}): Promise<void> => {
    Object.assign(seen, { out: "", err: "" });
    await buildProgram({ ...deps, env: { ...deps.env, ...env } }).parseAsync(["node", "klyro", ...argv]);
  };
  const file = async (text: string): Promise<string> => {
    const path = join(cwd, "text.md");
    await writeFile(path, text);
    return path;
  };
  /** Every file of the config and state folders with what it holds. */
  const kept = async (): Promise<Record<string, string>> => {
    const files: Record<string, string> = {};
    for (const dir of [paths.configDir, paths.stateDir]) {
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        files[path] = entry.isFile() ? await readFile(path, "base64") : "folder";
      }
    }
    return files;
  };
  return { klyro, file, kept, seen, secretStore, gh, tmux, typed, deps };
}

type World = Awaited<ReturnType<typeof world>>;

/** Runs a command that must be refused for the value, and changes nothing. */
async function refused(w: World, argv: readonly string[], env?: Record<string, string>, form = "plain"): Promise<void> {
  const before = await w.kept();
  const error: unknown = await w.klyro(argv, env).then(() => undefined, (e: unknown) => e);
  const label = argv.slice(0, 2).join(" ");
  expect(error, label).toBeInstanceOf(Error);
  const { message, stack, cause } = error as Error;
  expect(message, label).toBe(
    `Nothing was recorded or sent: it holds the stored secret openai (${form}). Take the value out of the text. The owner has to revoke the secret where it was made and replace it with \`klyro secret set\``,
  );
  expect(cause).toBeUndefined();
  for (const part of [VALUE, "zz-"]) expect(`${stack}${w.seen.out}${w.seen.err}`, label).not.toContain(part);
  expect(await w.kept(), label).toEqual(before);
}

/** Each checked command with the text in one of its places. */
const WITH_TEXT: Readonly<Record<string, (text: string) => readonly string[]>> = {
  "friction add": (t) => ["friction", "add", "--what", t],
  "friction handle": (t) => ["friction", "handle", "F-abc123", "--outcome", "pr", "--detail", t],
  "finding add": (t) => ["finding", "add", "o/r", t, "--priority", "low", "--where", "src/a.ts:1"],
  "finding dismiss": (t) => ["finding", "dismiss", "N-abc123", "--reason", t],
  remember: (t) => ["remember", "o/r", t],
  forget: (t) => ["forget", "o/r", "M-abc123", "--reason", t],
  "worker ask": (t) => ["worker", "ask", t],
  "worker need-secret": (t) => ["worker", "need-secret", "stripe", "--host", "api.example.com", "--why", t],
  "decision ask-again": (t) => ["decision", "ask-again", "d1", "--reason", t],
  "decision ask-finding": (t) => ["decision", "ask-finding", "o/r#2", "9k2m", "--reason", t],
  "decision withdraw": (t) => ["decision", "withdraw", "d1", "--reason", t],
  "overlaps accept": (t) => ["overlaps", "accept", "o/r#2", "o/r#3", "--reason", t],
  "track name": (t) => ["track", "name", "o/r#1", t],
  "ticket status": (t) => ["ticket", "status", "o/r#2", "held", "--reason", t],
  "config set": (t) => ["config", "set", "timeZone", t],
  "session start": (t) => ["session", "start", "worker", "o/r#2", "--prompt", t],
  "session send": (t) => ["session", "send", S, t],
};
const envOf = (name: string) => (name.startsWith("worker ") ? WORKER : {});

describe("a text that holds a stored secret", () => {
  it("has a sample for every checked command", () => {
    expect(Object.keys(WITH_TEXT)).toEqual(CHECKED_COMMANDS);
  });

  it.each(CHECKED_COMMANDS)("is refused by klyro %s, and nothing changes", async (name) => {
    const w = await world();
    await refused(w, WITH_TEXT[name]!(TEXT), envOf(name));
    await refused(w, WITH_TEXT[name]!(Buffer.from(TEXT).toString("hex")), envOf(name), "hex");
    expect(w.tmux).toEqual([]);
    expect(w.gh.requests).toEqual([]);
  });

  it("is found in an option like in an argument", async () => {
    const w = await world();
    await refused(w, ["friction", "add", "--what", CLEAN, "--cause", TEXT]);
    await refused(w, ["friction", "add", "--what", CLEAN, "--workaround", TEXT]);
    await refused(w, ["finding", "add", "o/r", CLEAN, "--priority", "low", "--where", TEXT]);
    await refused(w, ["finding", "dismiss", "N-abc123", "--reason", TEXT]);
  });

  it("is found when the words of a message hold it only together", async () => {
    const w = await world();
    const words = VALUE.split(" ");
    expect(words).toHaveLength(3);
    await refused(w, ["worker", "ask", "why", ...words, "now"], WORKER);
    await refused(w, ["session", "send", S, "use", ...words]);
    expect(w.tmux).toEqual([]);
  });

  it("is refused by klyro decision post, from a file and from standard input", async () => {
    const w = await world();
    const decision = JSON.stringify(sampleDecision({ evidence: [{ fact: TEXT, source: "src/a.ts:1" }] }));
    await refused(w, ["decision", "post", "--file", await w.file(decision)]);
    w.seen.stdin = decision;
    await refused(w, ["decision", "post", "--file", "-"]);
  });

  it("is refused by klyro ticket close, and the ticket stays open", async () => {
    const w = await world();
    await w.klyro(["track", "add", "o/r#1"]);
    const asked = w.gh.requests.length;
    await refused(w, ["ticket", "close", "o/r#2", "--body-file", await w.file(TEXT)]);
    expect(w.gh.requests).toHaveLength(asked);
    expect(w.gh.issue("o/r#2")).toMatchObject({ state: "OPEN", labels: ["klyro:new"] });
  });

  it("is not in the error for a decision that is not JSON", async () => {
    const w = await world();
    for (const text of [TEXT, `{"question": ${VALUE}}`]) {
      const error = await w.klyro(["decision", "post", "--file", await w.file(text)]).then(() => undefined, (e: unknown) => e as Error);
      expect(error?.message).toBe("the decision is not JSON");
      expect(error?.cause).toBeUndefined();
    }
  });
});

/** The commands a session must still be able to run, and how each shows it did its work. */
const WORK: ReadonlyArray<readonly [name: string, run: (w: World) => Promise<void>, done: (w: World) => Promise<void> | void]> = [
  ["worker ask", (w) => w.klyro(["worker", "ask", CLEAN], WORKER), (w) => expect(w.seen.out).toMatch(/^Asked the manager of o\/r#1 \(event \d/)],
  ["friction add", (w) => w.klyro(["friction", "add", "--what", CLEAN]), async (w) => {
    await w.klyro(["friction", "list"]);
    expect(w.seen.out).toContain(CLEAN);
  }],
  ["session send", (w) => w.klyro(["session", "send", S, CLEAN]), (w) => expect(w.typed).toEqual([CLEAN])],
  ["decision post with a file", async (w) => w.klyro(["decision", "post", "--file", await w.file(JSON.stringify(sampleDecision()))]), (w) => expect(w.seen.out).toContain("Posted.")],
  ["decision post with standard input", (w) => {
    w.seen.stdin = JSON.stringify(sampleDecision());
    return w.klyro(["decision", "post", "--file", "-"]);
  }, (w) => expect(w.seen.out).toContain("Posted.")],
];

describe("a store that cannot be read", () => {
  it.each(WORK.flatMap(([name, run, done]) => (["listError", "readError"] as const).map((part) => [name, part, run, done] as const)))("lets klyro %s do its work, with one line that says so (%s)", async (_name, part, run, done) => {
    const w = await world();
    w.secretStore[part] = new Error(`broke on ${VALUE}\nand more`);
    await run(w);
    expect(w.seen.err).toBe("klyro: the text was not checked for stored secrets: the secret store could not be read\n");
    expect(w.seen.failed).toBe(0);
    await done(w);
  });
});

describe("a text without a stored secret", () => {
  it("may hold a placeholder of the session, so that a worker can say which one does not work", async () => {
    const w = await world();
    await put(w.deps.paths.stateDir, S, content(S, 26_001, { secrets: part() }));
    await w.klyro(["worker", "ask", "klyro-secret:openai gets a 403"], WORKER);
    expect(w.seen.out).toMatch(/^Asked the manager of o\/r#1 \(event \d/);
    const files = Object.values(await w.kept()).map((text) => Buffer.from(text, "base64").toString());
    expect(files.some((text) => text.includes("klyro-secret:openai gets a 403"))).toBe(true);
  });

  it.each(WORK)("works as before, and an empty store decrypts nothing: %s", async (_name, run, done) => {
    for (const empty of [false, true]) {
      const w = await world({ empty });
      await run(w);
      expect(w.seen.err).toBe("");
      expect(w.secretStore.lists).toBe(1);
      expect(w.secretStore.data.reads).toBe(empty ? 0 : 1);
      await done(w);
    }
  });

  it("is what the commands that only read never ask about", async () => {
    const w = await world();
    await w.klyro(["worker", "ask", CLEAN], WORKER);
    const lists = w.secretStore.lists;
    for (const argv of [["friction", "list"], ["recall", "o/r", VALUE], ["events", "wait", "o/r#1"], ["session", "list"]]) await w.klyro(argv);
    expect(w.secretStore.lists).toBe(lists);
  });
});

describe("a session's screen", () => {
  /** A screen with an empty input box, and these rows below its first one. */
  const withRows = (...rows: string[]) => {
    const [first = "", ...rest] = EMPTY_SCREEN.split("\n");
    return [first, ...rows, ...rest].join("\n");
  };
  const SCREEN = withRows(`the answer: ${VALUE}`, "another line");
  const LAST = peekText(SCREEN).split("\n").at(-1)!;

  it("is printed with the lines that hold a value left out, and Klyro's own last line as it is", async () => {
    const w = await world({ screen: SCREEN });
    await w.klyro(["session", "peek", S]);
    const expected = peekText(SCREEN).split("\n").map((line) => (line.includes(VALUE) ? LEFT_OUT : line));
    expect(expected.filter((line) => line === LEFT_OUT)).toHaveLength(1);
    expect(w.seen.out).toBe(`${expected.join("\n")}\n`);
    expect(w.seen.out.endsWith(`\n${LAST}\n`)).toBe(true);
    expect(w.seen.err).toBe("");
  });

  it("keeps its last line when a value over several rows leaves out all the others", async () => {
    const encoded = Buffer.from(VALUE).toString("base64");
    const w = await world({ screen: withRows(encoded.slice(0, 12), encoded.slice(12)) });
    await w.klyro(["session", "peek", S]);
    expect(w.seen.out).toBe(`${LEFT_OUT}\n${LAST}\n`);
  });

  it("is cleaned the same way for a session on Codex, whose last line is Klyro's too", async () => {
    const screen = `the answer: ${VALUE}\n${codex.EMPTY}`;
    const reader = vi.spyOn(SessionService.prototype, "screenReaderOf").mockResolvedValue(CODEX_SCREEN);
    onTestFinished(() => reader.mockRestore());
    const w = await world({ screen });
    await w.klyro(["session", "peek", S]);
    const [first, ...rest] = CODEX_SCREEN.peek(screen).split("\n");
    expect(first).toContain(VALUE);
    expect(rest.at(-1)).toBe(INPUT_BOX.empty);
    expect(w.seen.out).toBe(`${[LEFT_OUT, ...rest].join("\n")}\n`);
  });

  it("is cleaned to its last line when a reader ends with text of the session", async () => {
    const reader = vi.spyOn(SessionService.prototype, "screenReaderOf").mockResolvedValue({ ...CODEX_SCREEN, peek: (screen) => screen });
    onTestFinished(() => reader.mockRestore());
    for (const last of [VALUE, `${INPUT_BOX.typed} ${VALUE}`]) {
      const w = await world({ screen: `a line\n${last}` });
      await w.klyro(["session", "peek", S]);
      expect(w.seen.out).toBe(`a line\n${LEFT_OUT}\n`);
    }
  });

  it("is cleaned for the web app too", async () => {
    const w = await world({ screen: SCREEN });
    const { screen } = await portalActions(w.deps).peekSession(S, 40);
    expect(screen).toBe(SCREEN.split("\n").map((line) => (line.includes(VALUE) ? LEFT_OUT : line)).join("\n"));
  });

  it("is shown as it is while the store cannot be read, and the command says so", async () => {
    const w = await world({ screen: SCREEN });
    w.secretStore.listError = new Error(`broke on ${VALUE}`);
    await w.klyro(["session", "peek", S]);
    expect(w.seen.out).toBe(`${peekText(SCREEN)}\n`);
    expect(w.seen.err).toBe("klyro: the screen was not checked for stored secrets: the secret store could not be read\n");
    expect((await portalActions(w.deps).peekSession(S, 40)).screen).toBe(SCREEN);
  });
});

describe("the two lists", () => {
  const below = (command: Command, above = ""): string[] =>
    command.commands.flatMap((c) => {
      const path = `${above}${c.name()}`;
      return [path, ...below(c, `${path} `)];
    });

  it("name only commands of the program, and each that is recorded or a worker's exactly once", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    const paths = below(program);
    const listed = [...CHECKED_COMMANDS, ...Object.keys(UNCHECKED_COMMANDS)];
    expect(listed.filter((path) => !paths.includes(path))).toEqual([]);
    const needed = [...Object.keys(RECORDED_COMMANDS), ...paths.filter((path) => path.startsWith("worker "))];
    expect(needed.length).toBeGreaterThan(70);
    for (const path of needed) expect(listed.filter((other) => other === path), path).toHaveLength(1);
    expect(listed.filter((path) => !needed.includes(path))).toEqual([]);
  });
});
