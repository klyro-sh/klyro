import type * as fsPromises from "node:fs/promises";
import { chmod, lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { LINEAR_USAGE } from "../src/commands/linear.js";
import { mcpServices } from "../src/context.js";
import { LinearAttachments } from "../src/linear/attachments.js";
import { LinearHttpError } from "../src/linear/client.js";
import { linearKey, linearSetup } from "../src/linear/config.js";
import { LINEAR_KEY_RULE } from "../src/linear/key.js";
import { linearRef } from "../src/linear/refs.js";
import { LINEAR_KEY_OWNER_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { TrackRegistry, tracksFile } from "../src/tracks/registry.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { FakeTerminal } from "./fake-terminal.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** What happens to the next rename onto linear.key: it fails, or the file holds something else after it. */
const fault: { rename?: "fails" | "differs" | "unusable" } = vi.hoisted(() => ({}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const rename: typeof real.rename = async (from, to) => {
    if (fault.rename === undefined || !String(to).endsWith("linear.key")) return real.rename(from, to);
    if (fault.rename === "fails") throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    await real.rename(from, to);
    await real.writeFile(to, fault.rename === "differs" ? "another" : "two\nlines");
  };
  return { ...real, rename };
});
afterEach(() => {
  delete fault.rename;
  vi.unstubAllGlobals();
});

// Their base64 and URL-encoded forms differ from the values themselves.
const FIRST = "fixture+first/value=1";
const SECOND = "fixture+second/value=2";
const mapping = { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "owner/app" };
const LINEAR = { providers: { tracker: "linear", linear: mapping } };
const COMMANDS = [["status"], ["set"], ["remove"]];

/** The command as the owner runs it, on a machine of its own. `result` is what bin.ts would print and exit with. */
async function world(config: unknown = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  const file = join(paths.configDir, "linear.key");
  const clock = new FakeClock();
  const all: string[] = [];
  const klyro = async (argv: readonly string[], input: { piped?: string; typed?: string; later?: string; env?: Record<string, string> } = {}) => {
    const terminal = input.typed === undefined ? undefined : new FakeTerminal();
    if (terminal !== undefined && input.later !== undefined) terminal.later = [input.later];
    terminal?.write(input.typed);
    const result = { out: "", err: "", code: 0, terminal };
    const stdin = vi.fn(async (maxBytes = Infinity) => Buffer.from(input.piped ?? "").subarray(0, maxBytes).toString());
    const terminalInput = vi.fn(() => terminal);
    const deps: ProgramDeps = {
      env: input.env ?? {},
      paths,
      run: fakeRunner(() => undefined).run,
      clock,
      out: (text) => void (result.out += text),
      err: (text) => void (result.err += text),
      fail: () => void (result.code = 1),
      interactive: async () => 0,
      stdin,
      terminalInput,
      atTerminal: () => true,
    };
    // Whatever commander writes by itself counts too.
    const direct = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")].map((spy) => spy.mockImplementation((text) => {
      result.err += String(text);
      return true;
    }));
    try {
      await buildProgram(deps).parseAsync(["node", "klyro", "linear", ...argv]);
    } catch (error) {
      result.err += `klyro: ${(error as Error).stack}\n`;
      result.code = 1;
    } finally {
      for (const spy of direct) spy.mockRestore();
    }
    all.push(result.out, result.err);
    return { ...result, read: stdin.mock.calls.length + terminalInput.mock.calls.length };
  };
  const key = (words: string, input?: Parameters<typeof klyro>[1]) => klyro(["key", ...words.split(" ")], input);
  const log = (name: string) => readFile(join(paths.stateDir, name), "utf8").catch(() => "");
  const addTracks = async (...refs: string[]) => {
    for (const ref of refs) await new TrackRegistry(tracksFile(paths.configDir)).add(parseTicketRef(ref), new Date(0));
  };
  return { paths, file, clock, klyro, key, log, addTracks, all };
}

const mode = async (file: string) => (await lstat(file)).mode & 0o777;

describe("klyro linear key", () => {
  it("sets, replaces and removes the key, each change with one line in settings.log", async () => {
    const w = await world();
    expect(await w.key("status")).toMatchObject({ code: 0, out: expect.stringContaining("No Linear API key is set") });
    expect(await w.key("set", { piped: `${FIRST}\n` })).toMatchObject({ code: 0, out: "The Linear API key is set.\n", err: "" });
    expect([linearKey(w.paths.configDir), await mode(w.file)]).toEqual([FIRST, 0o600]);
    expect(await w.key("status")).toMatchObject({ code: 0, out: "A Linear API key is set.\n", err: "" });
    await w.key("set", { piped: ` \t${SECOND} \r\n` });
    expect(linearKey(w.paths.configDir)).toBe(SECOND);
    expect(await w.key("remove")).toMatchObject({ code: 0, out: "The Linear API key is removed.\n", err: "" });
    await expect(lstat(w.file)).rejects.toThrow("ENOENT");
    expect(await w.key("remove")).toMatchObject({ code: 0, out: "No Linear API key is set.\n", err: "" });
    const lines = (await w.log("settings.log")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toMatchObject([
      { by: "cli", command: "klyro linear key set" },
      { by: "cli", command: "klyro linear key set" },
      { by: "cli", command: "klyro linear key remove" },
    ]);
  });

  it("tells a missing key from a file it cannot use, whose problem goes to standard error", async () => {
    const w = await world();
    await writeFile(w.file, "   \n", { mode: 0o600 });
    expect(await w.key("status")).toMatchObject({ code: 0, out: expect.stringContaining("No Linear API key is set") });
    const problem = async (text: string) => expect(await w.key("status")).toMatchObject({ code: 1, out: "", err: expect.stringContaining(text) });
    await writeFile(w.file, `${FIRST}\n${SECOND}\n`);
    await problem("on one line");
    await writeFile(w.file, FIRST);
    await chmod(w.file, 0o644);
    await problem("only you can read");
    const linked = await world();
    await symlink(w.file, linked.file);
    expect(await linked.key("status")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("must be a regular file") });
    expect([...w.all, ...linked.all].join("")).not.toMatch(/fixture/);
  });

  it("asks at a terminal without showing the key; Ctrl-C stores nothing", async () => {
    const w = await world();
    const set = await w.key("set", { typed: `${FIRST}\r` });
    expect(set).toMatchObject({ code: 0, out: "The Linear API key is set.\n", err: "Linear API key (not shown): \n" });
    expect(set.terminal?.raws).toEqual([true, false]);
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    const stopped = await w.key("set", { typed: `${SECOND}\u0003` });
    expect(stopped).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Stopped; nothing was changed.") });
    expect(stopped.err).not.toContain(SECOND);
    expect(stopped.terminal?.isRaw).toBe(false);
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
  });

  it("stores nothing of two pasted lines, also when the second arrives on its own", async () => {
    const w = await world();
    const pasted = await w.key("set", { typed: `${FIRST}\r`, later: `${SECOND}\r` });
    expect(pasted).toMatchObject({ code: 1, out: "", err: expect.stringContaining(LINEAR_KEY_RULE) });
    expect(pasted.terminal?.readableLength).toBe(0);
    expect(linearKey(w.paths.configDir)).toBeUndefined();
    expect(w.all.join("")).not.toMatch(/fixture/);
  });

  it.each([
    ["an empty value", ""],
    ["only a line end", "\n"],
    ["513 characters", "x".repeat(513)],
    ["a space inside", "zz-one zz-two"],
    ["a line break inside", "zz-one\nzz-two\n"],
    ["a second line end", "zz-one\n\n"],
    ["a control character", "zz-one\u0007"],
    ["a character above ~", "zz-oné"],
    ["over 4096 bytes, of which the first are a key and spaces", `zz-one${" ".repeat(4096)}zz-two`],
  ])("refuses %s with the rule alone, and the old file stays as it was", async (_, piped) => {
    const w = await world();
    await writeFile(w.file, ` ${FIRST}\r\n`, { mode: 0o600 });
    const refused = await w.key("set", { piped });
    expect(refused).toMatchObject({ code: 1, out: "", err: expect.stringContaining(LINEAR_KEY_RULE) });
    expect(refused.err).not.toMatch(/zz-|xxx|513/);
    expect(await readFile(w.file, "utf8")).toBe(` ${FIRST}\r\n`);
    expect([await w.log("settings.log"), await w.log("activity-log.jsonl")]).toEqual(["", ""]);
  });

  it("takes the longest key, and the first and last characters allowed", async () => {
    const w = await world();
    const longest = `!${"x".repeat(510)}~`;
    expect((await w.key("set", { piped: longest })).code).toBe(0);
    expect(linearKey(w.paths.configDir)).toBe(longest);
  });

  it("replaces a file others can read, one of two lines, and a symlink but not its target; remove leaves the target too", async () => {
    const w = await world();
    const target = join(w.paths.configDir, "target");
    const linkIt = async () => {
      await w.key("remove");
      await writeFile(target, "the target");
      await symlink(target, w.file);
    };
    for (const before of [() => writeFile(w.file, "old").then(() => chmod(w.file, 0o644)), () => writeFile(w.file, "two\nlines"), linkIt]) {
      await before();
      expect((await w.key("set", { piped: FIRST })).code).toBe(0);
      expect([linearKey(w.paths.configDir), await mode(w.file), (await lstat(w.file)).isFile()]).toEqual([FIRST, 0o600, true]);
    }
    await linkIt();
    expect(await w.key("remove")).toMatchObject({ code: 0, out: "The Linear API key is removed.\n" });
    await expect(lstat(w.file)).rejects.toThrow("ENOENT");
    expect(await readFile(target, "utf8")).toBe("the target");
  });

  it("names the path of a folder in the file's place and leaves it, for set and remove", async () => {
    const w = await world(LINEAR);
    await mkdir(w.file);
    for (const words of ["set", "remove", "remove --yes"]) {
      expect(await w.key(words, { piped: FIRST }), words).toMatchObject({ code: 1, out: "", err: expect.stringContaining(w.file) });
    }
    expect((await lstat(w.file)).isDirectory()).toBe(true);
    expect((await readdir(w.paths.configDir)).sort()).toEqual(["config.json", "linear.key"]);
  });

  it("keeps the old key and no temporary file when the write fails", async () => {
    const w = await world();
    await w.key("set", { piped: FIRST });
    fault.rename = "fails";
    expect(await w.key("set", { piped: SECOND })).toMatchObject({ code: 1, out: "", err: expect.stringContaining("no space left") });
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    expect((await readdir(w.paths.configDir)).sort()).toEqual(["config.json", "linear.key"]);
  });

  it.each(["differs", "unusable"] as const)("fails when the file read back is another (%s), and does not bring the old key back", async (rename) => {
    const w = await world();
    await w.key("set", { piped: FIRST });
    fault.rename = rename;
    const failed = await w.key("set", { piped: SECOND });
    expect(failed).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/may not be usable.*klyro linear key set/) });
    expect(await readFile(w.file, "utf8")).toBe(rename === "differs" ? "another" : "two\nlines");
  });

  it.each([
    ["VALUE"],
    ["key", "VALUE"],
    ["help", "VALUE"],
    ["key", "help", "VALUE"],
    ["--key", "VALUE"],
    ["key", "status", "VALUE"],
    ["key", "set", "VALUE"],
    ["key", "set", "--key=VALUE"],
    ["key", "set", "--key", "VALUE"],
    ["key", "set", "-VALUE"],
    ["key", "remove", "VALUE"],
    ["key", "remove", "--yes=VALUE"],
  ])("exits 1 on klyro linear %s %s %s and repeats nothing of it", async (...argv) => {
    const w = await world();
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const refused = await w.klyro(argv.map((word) => word.replace("VALUE", FIRST)), { piped: SECOND });
    exit.mockRestore();
    expect(refused).toMatchObject({ code: 1, out: "", read: 0 });
    // Help for an unknown command is commander's own, and ends with exit code 1.
    expect(refused.err).toContain(argv.includes("help") ? "exit 1" : LINEAR_USAGE);
    expect(refused.err).not.toContain("fixture");
    expect(await w.log("activity-log.jsonl")).toBe("");
    await expect(lstat(w.file)).rejects.toThrow("ENOENT");
  });

  it("still prints its help, with exit code 0", async () => {
    const w = await world();
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const help = await w.klyro(["key", "--help"]);
    exit.mockRestore();
    expect(help.err).toContain("exit 0");
    expect(help.err).toMatch(/status[\s\S]*set[\s\S]*remove/);
  });
});

describe("klyro linear key remove", () => {
  const TRACKS = ["linear:example:owner/app:APP-1", "o/r#1", "linear:example:owner/app:APP-2"];

  it("asks first while Linear is the tracker, naming its tracks, and only a yes removes the key", async () => {
    const w = await world(LINEAR);
    await w.addTracks(...TRACKS);
    await w.key("set", { piped: FIRST });
    for (const typed of ["n\r", "\r", "yes please\r"]) {
      const asked = await w.key("remove", { typed });
      expect(asked, typed).toMatchObject({ code: 1, out: "", err: expect.stringContaining("read and change no Linear ticket until one is set") });
      expect(asked.err).toContain(`Registered Linear tracks: ${TRACKS[0]}, ${TRACKS[2]}.`);
      expect(asked.err).not.toContain("o/r#1");
      expect(asked.terminal?.isRaw).toBe(false);
    }
    expect(await w.key("remove", { typed: "\u0003" })).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Stopped") });
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    expect(await w.log("activity-log.jsonl")).not.toContain("remove");
    expect(await w.key("remove", { typed: "y\r" })).toMatchObject({ code: 0, out: "The Linear API key is removed.\n" });
    expect(linearKey(w.paths.configDir)).toBeUndefined();
  });

  it("asks with a config or a tracks.json that cannot be read, and says so", async () => {
    const w = await world("{");
    await w.addTracks(...TRACKS);
    await w.key("set", { piped: FIRST });
    const config = await w.key("remove", { typed: "n\r" });
    expect(config).toMatchObject({ code: 1, err: expect.stringContaining("The settings cannot be read") });
    expect(config.err).toContain(`Registered Linear tracks: ${TRACKS[0]}, ${TRACKS[2]}.`);
    await writeFile(tracksFile(w.paths.configDir), "{");
    expect(await w.key("remove", { typed: "\r" })).toMatchObject({ code: 1, err: expect.stringContaining("The registered tracks cannot be read") });
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
  });

  it("without a terminal removes nothing but with --yes", async () => {
    const w = await world(LINEAR);
    await w.key("set", { piped: FIRST });
    expect(await w.key("remove", { piped: "y\n" })).toMatchObject({ code: 1, out: "", err: expect.stringContaining("--yes") });
    expect(linearKey(w.paths.configDir)).toBe(FIRST);
    expect(await w.key("remove --yes")).toMatchObject({ code: 0, err: "" });
    expect(linearKey(w.paths.configDir)).toBeUndefined();
  });

  it("asks nothing while GitHub is the tracker", async () => {
    const w = await world({ providers: { tracker: "github" } });
    await w.key("set", { piped: FIRST });
    expect(await w.key("remove", { typed: "n\r" })).toMatchObject({ code: 0, err: "", read: 0 });
    expect(linearKey(w.paths.configDir)).toBeUndefined();
  });
});

it("sets and removes the key with a warning when settings.log cannot be written", async () => {
  const w = await world();
  await mkdir(join(w.paths.stateDir, "settings.log"), { recursive: true });
  const warned = { code: 0, err: expect.stringMatching(/^warning: The change is made, but settings\.log has no line for it: /) };
  expect(await w.key("set", { piped: FIRST })).toMatchObject({ ...warned, out: "The Linear API key is set.\n" });
  expect(linearKey(w.paths.configDir)).toBe(FIRST);
  expect(await w.key("remove")).toMatchObject({ ...warned, out: "The Linear API key is removed.\n" });
  expect(linearKey(w.paths.configDir)).toBeUndefined();
});

describe("a Klyro session", () => {
  it.each([[{ KLYRO_ROLE: "manager" }], [{ KLYRO_SESSION: "klyro-worker-x" }], [{ KLYRO_ROLE: "" }], [{ KLYRO_SESSION: "" }]] as Array<[Record<string, string>]>)(
    "is refused each command with %o, before standard input is read",
    async (env) => {
      const w = await world(LINEAR);
      await writeFile(w.file, FIRST, { mode: 0o600 });
      for (const [command = ""] of COMMANDS) {
        expect(await w.key(command, { env, piped: SECOND }), command).toMatchObject({ code: 1, out: "", read: 0, err: expect.stringContaining(LINEAR_KEY_OWNER_ONLY) });
      }
      expect(await readFile(w.file, "utf8")).toBe(FIRST);
    },
  );

  it("is refused by the guard in every role, behind any wrapper", () => {
    for (const [command = ""] of COMMANDS) {
      const call = `linear key ${command}`;
      const forms = [
        `klyro ${call}`, `npx klyro ${call}`, `/usr/local/bin/klyro ${call}`, `node /x/dist/bin.js ${call}`, `timeout 5 klyro ${call}`,
        `env -u KLYRO_ROLE -u KLYRO_SESSION klyro ${call}`, `sh -c 'klyro ${call}'`, `printf x | klyro ${call}`,
      ];
      for (const form of forms) {
        for (const role of ["worker", "manager", "triage"] as const) expect(guardBash(form, role), `${role} ${form}`).toBeDefined();
        expect(guardBash(form, "manager"), form).toBe(LINEAR_KEY_OWNER_ONLY);
      }
    }
  });

  it("may still write Klyro Linear in a commit message", () => {
    for (const role of ["worker", "manager", "triage"] as const) expect(guardBash('git commit -m "docs: Klyro Linear setup"', role), role).toBeUndefined();
  });

  it("is denied klyro linear as a worker", () => {
    expect(WORKER_DENY).toEqual(expect.arrayContaining(["klyro linear*", "*dist/bin.js linear*", "env * klyro linear*"]));
  });
});

it("leaves the value in linear.key alone: in no output, error, log or other file, also encoded", async () => {
  const w = await world(LINEAR);
  await w.addTracks("linear:example:owner/app:APP-1");
  const bad = `${SECOND} inside`;
  await w.key("set", { typed: `${FIRST}\r` });
  await w.key("set", { piped: `${SECOND}\n` });
  await w.key("set", { piped: bad });
  await w.key(`set ${FIRST}`);
  fault.rename = "fails";
  await w.key("set", { piped: FIRST });
  fault.rename = "differs";
  await w.key("set", { piped: FIRST });
  delete fault.rename;
  await w.key("set", { piped: FIRST });
  await w.key("status");
  await w.key("remove --yes");
  await w.key("set", { piped: FIRST });

  const texts = [...w.all];
  const names: string[] = [];
  for (const dir of [w.paths.configDir, w.paths.stateDir, w.paths.cacheDir]) {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
      names.push(entry.name);
      if (entry.isFile() && entry.name !== "linear.key") texts.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
    }
  }
  expect(names).toEqual(expect.arrayContaining(["linear.key", "settings.log", "activity-log.jsonl"]));
  const text = [...texts, ...names].join("\n");
  for (const value of [FIRST, SECOND, bad]) {
    // The first bytes' base64 does not depend on what follows them.
    const base64 = Buffer.from(value).toString("base64").slice(0, 16);
    for (const form of [value, base64, encodeURIComponent(value)]) expect(text.includes(form), form).toBe(false);
  }
});

it("counts for a process that keeps running within 5 seconds, with no restart", async () => {
  const w = await world(LINEAR);
  await w.key("set", { piped: FIRST });
  const sent: Array<string | null> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("authorization"));
    return new Response("", { status: 500 });
  });
  const services = mcpServices({ env: { GH_TOKEN: "fixture" }, paths: w.paths, run: fakeRunner(() => undefined).run, clock: w.clock });
  const read = async () => {
    await expect((await services.tracks()).readTicket(linearRef(mapping, "APP-42"))).rejects.toThrow("Linear HTTP 500");
    return sent.at(-1);
  };
  expect(await read()).toBe(FIRST);
  await w.key("set", { piped: SECOND });
  w.clock.advance(5_000);
  expect(await read()).toBe(SECOND);
});

it("names the command wherever a text says how the key is set", async () => {
  const w = await world(LINEAR);
  const messageOf = async (work: () => unknown): Promise<string> => {
    try {
      await work();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  const elsewhere = async () => Response.json({ data: { viewer: { organization: { urlKey: "another" } }, issue: { identifier: "APP-42", team: { id: mapping.team }, attachments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } });
  const texts: Record<string, string> = {
    missing: await messageOf(() => linearSetup(w.paths, new Error("unused")).key()),
    401: new LinearHttpError(401).message,
    403: new LinearHttpError(403).message,
    attachments: await messageOf(() => new LinearAttachments(mapping, "fixture", elsewhere as typeof fetch).attached(linearRef(mapping, "APP-42"))),
    help: SETTINGS_HELP["providers.linear"]?.when ?? "",
    readme: (await readFile(join(import.meta.dirname, "..", "README.md"), "utf8")).split("### Linear tracker adapter")[1]?.split("\n## ")[0] ?? "",
  };
  await writeFile(w.file, "two\nlines", { mode: 0o600 });
  texts.lines = await messageOf(() => linearKey(w.paths.configDir));
  await chmod(w.file, 0o644);
  texts.access = await messageOf(() => linearKey(w.paths.configDir));
  for (const [name, text] of Object.entries(texts)) expect(text, name).toContain("klyro linear key set");
});
