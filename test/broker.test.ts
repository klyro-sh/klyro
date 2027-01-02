/**
 * `klyro worker run` (klyro-sh/klyro#329): a broker command that the owner
 * signed, run outside a worker's sandbox with stored secrets in its
 * environment. The programs are small scripts in a temp folder, which these
 * tests' own list of roots leaves out; the secret store is one in memory.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BrokerDeps, BrokerParts } from "../src/broker.js";
import type { After } from "../src/clock.js";
import { UNCHECKED_COMMANDS } from "../src/commands/session-texts.js";
import { registerWorkerCommands } from "../src/commands/sessions.js";
import { secretAuditFile } from "../src/egress/audit.js";
import type { EnvironmentCommand } from "../src/environments/store.js";
import type { KlyroPaths } from "../src/paths.js";
import { guardBash } from "../src/plugin/hooks.js";
import { programStarter, type StartProgram } from "../src/program-starter.js";
import { LEFT_OUT } from "../src/secret-store/forms.js";
import { createOutgoingCheck } from "../src/secret-store/outgoing.js";
import type { SecretStore } from "../src/secret-store/store.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { workerSelf } from "../src/sessions/worker-self.js";
import { content, entry, part, put } from "./egress-serve-fakes.js";
import { closedSecretStore, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner } from "./helpers.js";
import { signedEnvironments } from "./signed-environments.js";

const SESSION = "klyro-worker-a";
const OTHER = "klyro-worker-b";
const VALUE = "postgres://app:s3cr%21t-pass@db.example.com/orders";
const API = 'other"stored/value+123';
const SYSTEM = "/usr/bin:/bin";
const ORDERS: Omit<EnvironmentCommand, "program"> = { command: "orders", args: ["--report", { prefix: "id=", kind: "number" }], variables: [{ variable: "DATABASE_URL", secret: "db-url" }] };

type World = Awaited<ReturnType<typeof makeWorld>>;

/** A home with Klyro's default folders, two workers of the track `acme/app#1`, and the environment `prod` bound to it. */
async function makeWorld() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "klyro-broker-")));
  const home = join(root, "home");
  const paths = { stateDir: join(home, ".local", "state", "klyro"), configDir: join(home, ".config", "klyro"), configFile: join(home, ".config", "klyro", "config.json") } as KlyroPaths;
  const safe = join(root, "safe");
  /** The one temp folder a session can write, for these tests. */
  const writable = join(root, "writable");
  for (const dir of [safe, writable]) await mkdir(dir, { recursive: true });
  const owner = await signedEnvironments(paths);
  const registry = new SessionRegistry(join(paths.stateDir, "sessions.json"));
  const worktreeOf = (n: number) => join(paths.stateDir, "worktrees", "acme", "app", String(n));
  const record = async (name: string, n: number, own: Partial<SessionRecord> = {}) => {
    const path = worktreeOf(n);
    await mkdir(join(path, "sub"), { recursive: true });
    await registry.put({ name, role: "worker", ref: `acme/app#${n}`, track: "acme/app#1", cwd: path, worktree: { repoDir: join(paths.stateDir, "repos", "acme", "app"), path, branch: `klyro/${n}` }, startedAt: "2026-12-10T12:00:00.000Z", ...own });
  };
  await record(SESSION, 2);
  await record(OTHER, 3);
  for (const name of [SESSION, OTHER]) await put(paths.stateDir, name, content(name, 26_123));
  for (const name of ["prod", "test"]) await owner.store.create(name);
  await owner.bind("prod");
  const script = async (name: string, body: string, dir = safe): Promise<string> => {
    await mkdir(dir, { recursive: true });
    const file = join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`);
    await chmod(file, 0o755);
    return file;
  };
  const program = await script("orders", `touch '${join(root, "started")}'; exit 0`);
  await owner.putCommand("prod", { ...ORDERS, program });
  return { root, home, paths, safe, writable, owner, record, script, worktreeOf, program };
}

let w: World;
beforeAll(async () => {
  w = await makeWorld();
});
afterAll(async () => {
  if (w !== undefined) await rm(w.root, { recursive: true, force: true });
});

const fullStore = (values: Record<string, string> = { "db-url": VALUE, api: API }): FakeSecretStore => {
  const store = new FakeSecretStore();
  for (const [name, value] of Object.entries(values)) store.data.values.set(name, value);
  return store;
};

interface Call {
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
  readonly session?: string;
  readonly paths?: Partial<KlyroPaths>;
  readonly store?: Pick<SecretStore, "readAll">;
  readonly over?: BrokerParts;
  readonly clock?: FakeClock;
  /** Leaves the listener for signals to this process as the command has it. */
  readonly realSignals?: boolean;
}

/** Runs `klyro worker run` with these words as the CLI does. A refusal is `error`. */
async function run(words: readonly string[], { env = {}, cwd, session = SESSION, paths = {}, store = fullStore(), over = {}, clock = new FakeClock(), realSignals = false }: Call = {}) {
  const seen = { out: "", err: "", code: 0, error: undefined as string | undefined };
  const n = session === SESSION ? 2 : 3;
  const given = { HOME: w.home, PATH: SYSTEM, KLYRO_ROLE: "worker", KLYRO_SESSION: session, KLYRO_REF: `acme/app#${n}`, ...env };
  const cli = new Command().exitOverride();
  registerWorkerCommands(
    cli,
    {
      env: given,
      paths: { ...w.paths, ...paths },
      home: w.home,
      cwd: cwd ?? w.worktreeOf(n),
      run: fakeRunner(() => undefined).run,
      clock,
      secretStore: Object.assign(new FakeSecretStore(), { readAll: () => store.readAll() }),
      broker: { tempRoots: [w.writable], ...(realSignals ? {} : { onSignal: () => () => undefined }), ...over },
    },
    {
      out: (text) => void (seen.out += text),
      err: (text) => void (seen.err += text),
      fail: () => undefined,
      exit: (code) => void (seen.code = code),
      endSoon: () => undefined,
    },
  );
  for (const command of cli.commands) for (const sub of command.commands) sub.exitOverride().configureOutput({ writeOut: (text) => void (seen.out += text), writeErr: () => undefined });
  await cli.parseAsync(["node", "klyro", "worker", "run", ...words]).catch((error: unknown) => {
    seen.error = (error as Error).message;
  });
  return seen;
}

/** The names Klyro's own folder of a run has in the config folder. */
const runFolders = async () => (await readdir(w.paths.configDir)).filter((name) => name.startsWith(".broker-run-"));
/** The program's PATH: these six in this order, without the folders this machine does not have. */
const FOLDERS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"];
const fixedPath = async () => (await Promise.all(FOLDERS.map(async (folder) => ((await exists(folder)) ? [folder] : [])))).flat().join(":");
const exists = (path: string) => stat(path).then(() => true, () => false);

let made = 0;
/** Signs a command that runs `body` with sh, and gives its name. */
async function signed(body: string, own: Partial<EnvironmentCommand> = {}): Promise<string> {
  // The environment holds at most 20 commands, so an old one makes room.
  const command = `report-${(made += 1) % 10}`;
  const program = own.program ?? (await w.script(command, body));
  await w.owner.putCommand("prod", { command, args: [], variables: ORDERS.variables, program, ...own });
  return command;
}

/** Expects a refusal with `text` before anything started or the store was opened, which repeats none of `hidden`. */
async function refuses(words: readonly string[], text: string | RegExp, call: Call = {}, hidden: readonly string[] = words.slice(1)): Promise<void> {
  const closed = closedSecretStore();
  const starts: string[] = [];
  const seen = await run(words, { store: closed.store, ...call, over: { start: (file) => { starts.push(file); throw new Error("started"); }, ...call.over } });
  expect(seen.error, JSON.stringify(words)).toMatch(text);
  expect({ starts, opened: closed.opened, out: seen.out, err: seen.err }).toEqual({ starts: [], opened: [], out: "", err: "" });
  for (const word of hidden) if (word !== "") expect(seen.error).not.toContain(word);
  expect(await runFolders()).toEqual([]);
}

describe("a run", () => {
  it("starts the program with exactly the signed arguments and variables, in an empty closed folder that goes afterwards", async () => {
    const seen = join(w.root, "seen");
    await mkdir(seen, { recursive: true });
    const program = await w.script("look", `
printf '%s\\n' "$@" > '${seen}/args'
/usr/bin/env > '${seen}/env'
pwd > '${seen}/pwd'
ls -A > '${seen}/files'
ls -ld . > '${seen}/mode'
cat > '${seen}/input'
mkdir left; echo x > left/file; echo y > history`);
    await w.owner.putCommand("prod", { ...ORDERS, command: "look", program });
    const hostile = { HTTP_PROXY: "http://x", NODE_OPTIONS: "x", LD_PRELOAD: "x", DYLD_INSERT_LIBRARIES: "x", PGHOST: "evil" };
    expect(await run(["look", "42"], { env: { ...hostile, PATH: `${w.safe}:${w.writable}:relative` } })).toEqual({ out: "", err: "", code: 0, error: undefined });
    const read = (name: string) => readFile(join(seen, name), "utf8");
    expect(await read("args")).toBe("--report\nid=42\n");
    const env = Object.fromEntries((await read("env")).trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    // What sh sets by itself.
    for (const name of ["PWD", "OLDPWD", "SHLVL", "_"]) delete env[name];
    const folder = (await read("pwd")).trim();
    expect(env).toEqual({ PATH: await fixedPath(), HOME: folder, TMPDIR: folder, LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8", DATABASE_URL: VALUE });
    expect(dirname(folder)).toBe(w.paths.configDir);
    expect(await read("files")).toBe("");
    expect(await read("mode")).toMatch(/^drwx------/);
    expect(await read("input")).toBe("");
    expect(await exists(folder)).toBe(false);
  });

  it("lets a command change none of Klyro's own variables, and names the locale of each system", async () => {
    const name = await signed(`echo "$LC_ALL"`, { variables: [{ variable: "LC_ALL", secret: "db-url" }] });
    expect((await run([name], { over: { platform: "darwin" } })).out).toBe("en_US.UTF-8\n");
    expect((await run([name], { over: { platform: "linux" } })).out).toBe("C.UTF-8\n");
  });

  it("ends with the program's exit code, and says so last on standard error", async () => {
    expect(await run([await signed("echo fine; echo note >&2")])).toEqual({ out: "fine\n", err: "note\n", code: 0, error: undefined });
    const three = await signed("mkdir left; echo x > left/file; echo out; printf bad >&2; exit 3");
    expect(await run([three])).toEqual({ out: "out\n", err: `bad\nklyro: ${three} ended with exit code 3\n`, code: 3, error: undefined });
    const killed = await signed("kill -KILL $$");
    expect(await run([killed])).toMatchObject({ err: `klyro: ${killed} ended with exit code 137\n`, code: 137 });
    expect(await runFolders()).toEqual([]);
  });

  it("removes the folders of runs that were killed over an hour ago, and no younger one", async () => {
    const at = (minutes: number) => new Date(new FakeClock().now() - minutes * 60_000);
    for (const [name, minutes] of [["old", 61], ["young", 59]] as const) {
      const folder = join(w.paths.configDir, `.broker-run-${name}`);
      await mkdir(folder);
      await utimes(folder, at(minutes), at(minutes));
    }
    try {
      expect((await run(["orders", "1"])).error).toBeUndefined();
      expect(await runFolders()).toEqual([".broker-run-young"]);
    } finally {
      await rm(join(w.paths.configDir, ".broker-run-young"), { recursive: true });
    }
  });

  it("prints its help and starts nothing for --help and -h alone", async () => {
    for (const flag of ["--help", "-h"]) {
      const closed = closedSecretStore();
      expect((await run([flag], { store: closed.store })).out).toContain("Run a broker command");
      expect(closed.opened).toEqual([]);
    }
  });
});

describe("the output", () => {
  /** What a program that prints these bytes on both streams shows; both must show the same. */
  async function shown(text: string, values?: Record<string, string>): Promise<string> {
    const file = join(w.safe, "text");
    await writeFile(file, text);
    const { out, err, error } = await run([await signed(`cat '${file}'; cat '${file}' >&2`)], { store: fullStore(values) });
    expect(error).toBeUndefined();
    expect(err).toBe(out);
    expect(out).not.toMatch(/[\u001b\u009b]/);
    return out;
  }

  const base64 = Buffer.from(VALUE).toString("base64");
  it.each<[string, string]>([
    ["as it is", VALUE],
    ["in base64", base64],
    ["in hex", Buffer.from(VALUE).toString("hex")],
    ["in a URL", `https://x.example/?q=${encodeURIComponent(VALUE)}`],
    ["in a JSON string", JSON.stringify({ url: VALUE }).replaceAll("/", "\\/")],
    ["of another stored secret", API],
    ["of another stored secret in JSON", JSON.stringify(API)],
    ["with a colour in its middle", `${VALUE.slice(0, 9)}\u001b[31m${VALUE.slice(9)}\u001b[0m`],
    ["right after a lone escape character", `\u001b${VALUE}`],
    ["right after an unfinished sequence", `\u001b[${VALUE}`],
    ["with its password alone, as written", "password is s3cr%21t-pass"],
    ["with its password alone, decoded", "password is s3cr!t-pass"],
  ])("leaves out the line with a value %s, and shows the others", async (_, line) => {
    expect(await shown(`first\n${line}\n\u001b[1mlast\u001b[0m\n`)).toBe(`first\n${LEFT_OUT}\nlast\n`);
    // Another line that holds a value plainly changes nothing for this one.
    expect(await shown(`${VALUE}\n${line}\nlast\n`)).toBe(`${LEFT_OUT}\n${LEFT_OUT}\nlast\n`);
  });

  it("leaves out everything when a value in base64 is wrapped over lines, also with sequences in it", async () => {
    expect(await shown(`first\n${base64.slice(0, 20)}\n${base64.slice(20)}\nlast\n`)).toBe(LEFT_OUT);
    expect(await shown(`first\n${base64.slice(0, 20)}\u001b[0m\n\u001b[1m${base64.slice(20)}\nlast\n`)).toBe(LEFT_OUT);
    expect(await shown(`${VALUE}\n\u001b[${base64.slice(0, 20)}\n${base64.slice(20)}\nlast\n`)).toBe(LEFT_OUT);
  });

  it("leaves out a value that is written in two parts", async () => {
    const name = await signed(`printf '${VALUE.slice(0, 15).replaceAll("%", "%%")}'; sleep 0.2; printf '%s\\n' '${VALUE.slice(15)}'; echo last`);
    expect((await run([name])).out).toBe(`${LEFT_OUT}\nlast\n`);
  });

  it("looks for a password of 8 characters or more, also one with a slash or an at sign, and for no shorter one", async () => {
    expect(await shown("pw is 12345678\n", { "db-url": "postgres://user:12345678@localhost/db" })).toBe(`${LEFT_OUT}\n`);
    expect(await shown("pw is 1234567\n", { "db-url": "postgres://user:1234567@localhost/db" })).toBe("pw is 1234567\n");
    expect(await shown("pw is ab/cd@efgh\n", { "db-url": "postgres://user:ab/cd@efgh@localhost/db" })).toBe(`${LEFT_OUT}\n`);
  });

  it("looks for the password alone here only, and not in what goes to GitHub", async () => {
    const values = { "db-url": "postgres://user:password@localhost/db" };
    expect(await shown("the password\n", values)).toBe(`${LEFT_OUT}\n`);
    await expect(createOutgoingCheck({ store: fullStore(values), clock: new FakeClock() }).check("GitHub", "a text with the word password")).resolves.toBeUndefined();
  });
});

describe("the caller", () => {
  it.each(["HOME", "KLYRO_STATE_DIR", "KLYRO_CONFIG_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME"])("cannot point Klyro at forged files with %s", async (name) => {
    // A whole second home with everything a run needs, but for the owner's say.
    const forged = await makeWorld();
    try {
      const value = { HOME: forged.home, KLYRO_STATE_DIR: forged.paths.stateDir, KLYRO_CONFIG_DIR: forged.paths.configDir, XDG_STATE_HOME: dirname(forged.paths.stateDir), XDG_CONFIG_HOME: dirname(forged.paths.configDir) }[name] ?? "";
      const moved = { stateDir: name.includes("STATE") || name === "HOME" ? forged.paths.stateDir : w.paths.stateDir, configDir: name.includes("CONFIG") || name === "HOME" ? forged.paths.configDir : w.paths.configDir };
      await refuses(["orders", "42"], `${name} must be `, { env: { [name]: value }, paths: moved });
      expect(await exists(join(forged.root, "started"))).toBe(false);
    } finally {
      await rm(forged.root, { recursive: true, force: true });
    }
  });

  it("must be the worker of the ticket, in its worktree's top folder", async () => {
    await refuses(["orders", "42"], "runs only inside a Klyro worker session", { env: { KLYRO_SESSION: undefined, KLYRO_ROLE: undefined } });
    await refuses(["orders", "42"], "runs only inside a Klyro worker session", { env: { KLYRO_ROLE: "manager" } });
    await refuses(["orders", "42"], "is not this session's ticket", { env: { KLYRO_REF: "acme/app#3" } });
    await refuses(["orders", "42"], "in its top folder", { cwd: join(w.worktreeOf(2), "sub") });
  });

  it("must be behind Klyro's proxy", async () => {
    const file = await put(w.paths.stateDir, SESSION, "MARKER");
    try {
      await refuses(["orders", "42"], "egress file is bad (not-json)", {}, ["42", "MARKER"]);
      await rm(file);
      await refuses(["orders", "42"], "does not go through Klyro's proxy");
    } finally {
      await put(w.paths.stateDir, SESSION, content(SESSION, 26_123));
    }
  });
});

describe("the environment", () => {
  it("cannot be found by a track on record that is no ref, which stops no other command of the worker", async () => {
    onTestFinished(() => w.record(SESSION, 2));
    await w.record(SESSION, 2, { track: "not a ref" });
    await refuses(["orders", "42"], "the track on this session's record cannot be read", {}, ["not a ref"]);
    const env = { KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION };
    expect(await workerSelf({ env, stateDir: w.paths.stateDir, cwd: w.worktreeOf(2) }, "klyro worker report")).toMatchObject({ session: SESSION, track: "not a ref" });
  });

  it("must be the one that the track or the repo has now", async () => {
    const file = w.owner.store.file;
    const before = await readFile(file, "utf8");
    try {
      await w.record(SESSION, 2, { track: undefined });
      await refuses(["orders", "42"], "has no environment");
      await w.record(SESSION, 2);
      await w.owner.edit((json) => (json.tracks = {}));
      await refuses(["orders", "42"], "has no environment");
      await w.owner.edit((json) => (json.tracks = { "acme/app#1": { environment: null } }));
      await refuses(["orders", "42"], "has no environment");
      await writeFile(file, before);
      await w.owner.edit((json) => (json.tracks["acme/app#1"].environment = "test"));
      await refuses(["orders", "42"], /the binding of track acme\/app#1 does not count/);
      await writeFile(file, "MARKER");
      await refuses(["orders", "42"], "is not a file Klyro wrote", {}, ["42", "MARKER"]);
    } finally {
      await w.record(SESSION, 2);
      await writeFile(file, before);
    }
  });

  it("must be the one that the session started with, when it started with one", async () => {
    try {
      await put(w.paths.stateDir, SESSION, content(SESSION, 26_123, { secrets: part({ environment: "test" }) }));
      await refuses(["orders", "42"], "started with another environment");
      await put(w.paths.stateDir, SESSION, content(SESSION, 26_123, { secrets: part() }));
      expect((await run(["orders", "42"])).error).toBeUndefined();
    } finally {
      await put(w.paths.stateDir, SESSION, content(SESSION, 26_123));
    }
  });

  it("must have the command, signed as it stands", async () => {
    const file = w.owner.store.file;
    const before = await readFile(file, "utf8");
    try {
      await w.owner.putCommand("test", { ...ORDERS, command: "elsewhere", program: w.program });
      await w.owner.put("prod", entry("db-url"));
      for (const name of ["nothing", "elsewhere", "db-url", "constructor", "--orders", "$(id)", "MARKER 1"]) await refuses([name, "42"], "has no broker command of that name", {}, [name, "42"]);
      await w.owner.edit((json) => (json.environments.prod.commands.orders.args[0] = "--all"));
      await refuses(["orders", "42"], "the broker command orders is not usable now");
      await writeFile(file, before);
      await w.owner.edit((json) => delete json.environments.prod.commands.orders.signature);
      await refuses(["orders", "42"], "the broker command orders is not usable now: it is not signed");
    } finally {
      await writeFile(file, before);
    }
  });
});

describe("the arguments", () => {
  it("must be as many as the command has places", async () => {
    await refuses(["orders"], "orders takes 1 argument, and 0 were given");
    await refuses(["orders", "4242", "4343"], "orders takes 1 argument, and 2 were given");
  });

  const HOSTILE = ["--host=x", "-h/etc/passwd", "../x", "a b", "$(id)", ""];
  it.each([
    ["number", "007", "42"],
    ["word", "a.b", "orders_2"],
    ["date", "2026-02-30", "2026-02-28"],
    ["uuid", "0123", "01234567-89ab-cdef-0123-456789abcdef"],
  ])("must fit a place of the kind %s", async (kind, wrong, right) => {
    const name = await signed(`printf '%s' "$1"`, { args: [{ prefix: "x:", kind }] });
    for (const text of [wrong, ...HOSTILE]) await refuses([name, text], `argument 1 of ${name} does not fit`);
    expect((await run([name, right])).out).toBe(`x:${right}`);
  });
});

describe("the program", () => {
  const withProgram = (program: string) => signed("", { program });

  it("is not started where a session can write, behind a link through there, or when it cannot be executed", async () => {
    const refusal = "is not an executable file, or it is where a session can write";
    const planted = await w.script("planted", "exit 0", w.writable);
    await refuses([await withProgram(planted)], refusal);
    await refuses([await withProgram(await w.script("inside", "exit 0", join(w.worktreeOf(2), "bin")))], refusal);
    await symlink(w.program, join(w.writable, "hop"));
    await symlink(join(w.writable, "hop"), join(w.safe, "hops"));
    await refuses([await withProgram(join(w.safe, "hops"))], refusal);
    const plain = await w.script("plain", "exit 0");
    await chmod(plain, 0o644);
    await refuses([await withProgram(plain)], refusal);
    await refuses([await withProgram(join(w.safe, "gone"))], refusal);
  });

  it("is started by its signed path, and not when the file is another one after the checks", async () => {
    const link = join(w.safe, "changing");
    await symlink(await w.script("checked", 'echo "$0"'), link);
    const name = await withProgram(link);
    expect(await run([name])).toMatchObject({ out: `${link}\n`, error: undefined });
    const ran = join(w.root, "other-ran");
    const other = await w.script("other", `touch "${ran}"`);
    const changes: (() => Promise<void>)[] = [
      // Another file in the place of the one the link leads to, that file written to, and the link pointed elsewhere.
      async () => rename(await w.script("moved", `touch "${ran}"`), join(w.safe, "checked")),
      async () => writeFile(join(w.safe, "checked"), `#!/bin/sh\ntouch "${ran}"\n`),
      async () => rm(link).then(() => symlink(other, link)),
    ];
    for (const change of changes) {
      const readAll = () => change().then(() => fullStore().readAll());
      const { out, error } = await run([name], { store: { readAll } });
      expect(out).toBe("");
      expect(error).toContain("the program changed while Klyro checked it, so it was not started");
      expect(await exists(ran)).toBe(false);
    }
  });

  it("is not started after a file error in a check, and the refusal does not repeat it", async () => {
    const { error } = await run(["orders", "42"], { cwd: join(w.safe, "no such folder") });
    expect(error).toContain("Klyro cannot use a file that it needs for a broker command");
    expect(error).not.toContain("no such folder");
  });

  it.each(["bash", "python3.13"])("is not started when its real name is %s", async (name) => {
    const real = await w.script(name, "exit 0", join(w.safe, "real"));
    const link = join(w.safe, `report-${name}`);
    await symlink(real, link);
    await refuses([await withProgram(link)], "is a link to a shell, an interpreter");
  });

  it("gets Klyro's own PATH, whatever the caller's is", async () => {
    // A folder that no session can write, with a program of a name that the signed one starts.
    const own = join(w.safe, "own");
    await w.script("date", "echo planted", own);
    const name = await signed(`echo "$PATH"; command -v date; date`);
    for (const PATH of [`${own}:${SYSTEM}:${own}`, "/sbin:/bin", w.writable, "", ".", undefined]) {
      const { out, error } = await run([name], { env: { PATH } });
      expect(error).toBeUndefined();
      expect(out.split("\n")[0]).toBe(await fixedPath());
      expect(out.split("\n")[1]).toMatch(/^(\/usr)?\/bin\/date$/);
      expect(out).not.toContain("planted");
    }
  });

  it("does not see NODE_V8_COVERAGE of klyro's own process, which Node would hand on", async () => {
    vi.stubEnv("NODE_V8_COVERAGE", join(w.writable, "coverage"));
    try {
      expect((await run([await signed('echo "[$NODE_V8_COVERAGE]"')])).out).toBe("[]\n");
      // Without the key in the environment it is given, a program does see it.
      let seen = "";
      await programStarter()("/bin/sh", ["-c", "echo $NODE_V8_COVERAGE"], { cwd: w.safe, env: {}, output: (chunk) => (seen += String(chunk)) }).done;
      expect(seen).toBe(`${join(w.writable, "coverage")}\n`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gets no folder of that PATH that a session can write, and is not started when none is left", async () => {
    const writable = (folders: string[]) => writeFile(w.paths.configFile, JSON.stringify({ sessions: { sandbox: { writable: folders } } }));
    const name = await signed(`echo "$PATH"`);
    onTestFinished(() => rm(w.paths.configFile, { force: true }));
    await writable(["/usr/local"]);
    const { out } = await run([name]);
    expect(out).toBe(`${(await fixedPath()).split(":").filter((folder) => folder !== "/usr/local/bin").join(":")}\n`);
    await writable(["/usr", "/bin", "/sbin", "/opt"]);
    await refuses(["orders", "42"], "a session can write every folder of the PATH");
  });

  it("is not started with an argument that names a path where a session can write", async () => {
    const at = (args: EnvironmentCommand["args"]) => signed("exit 0", { args });
    const refusal = /^argument 1 of the program of \S+ names a path where a session can write/;
    await symlink(w.writable, join(w.safe, "through"));
    for (const arg of [`${w.writable}/x.sql`, `--file=${w.writable}/x.sql`, `${w.safe}/through/x.sql`, `${w.safe}/../writable/x.sql`]) await refuses([await at([arg])], refusal, {}, [arg]);
    await refuses([await at([{ prefix: `${w.writable}/`, kind: "word" }]), "monthly"], refusal);
    await symlink(join(w.writable, "monthly"), join(w.safe, "monthly"));
    const places = await at([{ prefix: `${w.safe}/`, kind: "word" }]);
    await refuses([places, "monthly"], refusal);
    expect((await run([places, "other"])).error).toBeUndefined();
    expect((await run([await at([`--file=${w.safe}/x.sql`, "a=b", "relative/x"])])).error).toBeUndefined();
  });
});

describe("the secret store", () => {
  const SAYS = "Klyro cannot read its secret store";
  const started = () => join(w.root, "started");

  async function refusesValues(store: Pick<SecretStore, "readAll">, text: string, over: BrokerParts = {}): Promise<void> {
    await rm(started(), { force: true });
    const seen = await run(["orders", "42"], { store, over });
    expect(seen.error).toContain(text);
    expect(JSON.stringify(seen)).not.toContain(VALUE);
    expect(await exists(started())).toBe(false);
    expect(await runFolders()).toEqual([]);
  }

  it("must open, in 30 seconds, and have a value for each variable", async () => {
    await refusesValues({ readAll: async () => { throw new Error(`failed on ${VALUE}`); } }, SAYS);
    const limits: number[] = [];
    const late: After = (ms, fn) => {
      limits.push(ms);
      setImmediate(fn);
      return () => undefined;
    };
    await refusesValues({ readAll: () => new Promise(() => undefined) }, SAYS, { after: late });
    expect(limits).toEqual([30_000]);
    await refusesValues(fullStore({ api: API }), "the secret db-url has no value");
  });

  it("is read once for each run", async () => {
    const readAll = vi.fn(async () => new Map([["db-url", VALUE]]));
    expect((await run(["orders", "42"], { store: { readAll } })).error).toBeUndefined();
    expect(readAll).toHaveBeenCalledTimes(1);
  });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a program that runs", () => {
  /** A command that waits, and its pid and its child's once both run. The child ignores SIGTERM. The command runs `then` only after that. */
  async function waiting(then = "") {
    const file = join(w.root, `pids-${made}`);
    const name = await signed(`/bin/sh -c 'trap "" TERM; echo "$PPID $$" > "$0.new"; mv "$0.new" "$0"; while :; do sleep 1; done' '${file}' &
while [ ! -e '${file}' ]; do sleep 0.05; done
echo "shown?"
${then}
wait`);
    const pids = async () => (await vi.waitFor(() => readFile(file, "utf8"), { timeout: 15_000, interval: 20 })).trim().split(" ").map(Number);
    return { name, pids };
  }

  /** The grace time before SIGKILL is a real 50 ms here. */
  const start = programStarter((ms, fn) => {
    const timer = setTimeout(fn, Math.min(ms, 50));
    return () => clearTimeout(timer);
  });

  /** A signal to `klyro`, sent by the test. */
  function signals() {
    const handlers = new Set<() => void>();
    const onSignal: BrokerDeps["onSignal"] = (handler) => {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    };
    return { onSignal, handlers, send: () => { for (const handler of handlers) handler(); } };
  }

  it("holds back a second run of its session, and none of another", async () => {
    const { name, pids } = await waiting();
    const first = run([name]);
    const of = await pids();
    expect((await run(["orders", "42"])).error).toContain("runs a broker command already");
    expect((await run(["orders", "42"], { session: OTHER })).error).toBeUndefined();
    process.kill(-(of[0] ?? 0), "SIGKILL");
    expect((await first).code).toBe(137);
    expect((await run(["orders", "42"])).error).toBeUndefined();
  });

  it("holds back none once the process of the run before was killed", async () => {
    const dead = spawn("/bin/sh", ["-c", "exit 0"]);
    await new Promise((resolve) => dead.once("exit", resolve));
    await writeFile(join(w.paths.stateDir, "sessions", SESSION, "broker.lock"), `${dead.pid}\n`);
    expect((await run(["orders", "42"])).error).toBeUndefined();
  });

  it("does not wait without end for a group that never goes", async () => {
    const start: StartProgram = () => ({ done: Promise.resolve(0), gone: new Promise(() => undefined), end: () => undefined });
    expect(await run(["orders", "42"], { over: { start, goneWaitMs: 1 } })).toEqual({ out: "", err: "", code: 0, error: undefined });
  });

  // Root can read and write a folder whatever its mode is.
  it.skipIf(process.getuid?.() === 0).each([["listed", 0o300], ["written to", 0o500]])("is not started when the config folder cannot be %s, and the refusal names no path", async (_, mode) => {
    await chmod(w.paths.configDir, mode);
    try {
      const { error } = await run(["orders", "42"]);
      expect(error).toContain("Klyro cannot make the folder that the program runs in, so nothing was started");
      expect(error).not.toContain(w.paths.configDir);
    } finally {
      await chmod(w.paths.configDir, 0o700);
    }
  });

  it("is ended with its children after 5 minutes, and nothing of its output is shown", async () => {
    const { name, pids } = await waiting();
    const timers: { ms: number; fn: () => void }[] = [];
    const after: After = (ms, fn) => {
      timers.push({ ms, fn });
      return () => undefined;
    };
    const running = run([name], { over: { after, start } });
    const of = await pids();
    expect(timers.map(({ ms }) => ms)).toEqual([30_000, 300_000]);
    timers[1]?.fn();
    expect(await running).toEqual({ out: "", err: "", code: 0, error: expect.stringContaining("more than 5 minutes") });
    expect(of.filter(alive)).toEqual([]);
    expect(await runFolders()).toEqual([]);
  });

  it("is ended with its children past 1 MiB on both streams together, and not at it", async () => {
    const print = (more: string) => `head -c 1000000 /dev/zero | tr '\\0' a; head -c 48576 /dev/zero | tr '\\0' b >&2; ${more}`;
    const whole = await run([await signed(print("exit 0"))]);
    expect([whole.out.length, whole.err.length, whole.error]).toEqual([1_000_000, 48_576, undefined]);
    const { name, pids } = await waiting("head -c 1048569 /dev/zero | tr '\\0' a; printf c >&2");
    // With the 7 bytes of "shown?" and its line feed that is 1 MiB and one byte.
    expect(await run([name], { over: { start } })).toEqual({ out: "", err: "", code: 0, error: expect.stringContaining("more than 1 MiB") });
    const of = await pids();
    expect(of).toHaveLength(2);
    expect(of.filter(alive)).toEqual([]);
  });

  it("is ended with its children when klyro gets a signal, and nothing of its output is shown", async () => {
    const { name, pids } = await waiting();
    const { onSignal, handlers, send } = signals();
    const running = run([name], { over: { onSignal, start } });
    const of = await pids();
    send();
    expect(await running).toEqual({ out: "", err: "", code: 0, error: expect.stringContaining("was stopped") });
    expect(of.filter(alive)).toEqual([]);
    expect(await runFolders()).toEqual([]);
    expect(handlers.size).toBe(0);
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("is ended by the command's own listener for %s, which goes with the run", async (signal) => {
    const before = process.listeners(signal);
    const { name, pids } = await waiting();
    const running = run([name], { over: { start }, realSignals: true });
    const of = await pids();
    const added = process.listeners(signal).filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    // Called directly: a real signal would reach the test runner's own listeners too.
    (added[0] as (() => void) | undefined)?.();
    expect((await running).error).toContain("was stopped");
    expect(of.filter(alive)).toEqual([]);
    expect(process.listeners(signal)).toEqual(before);
  });

  it("does not start after a signal during the checks or the read of the store, and leaves no folder and no lock", async () => {
    const starts: string[] = [];
    const never: StartProgram = (file) => { starts.push(file); throw new Error("started"); };
    for (const at of ["checks", "store"] as const) {
      const { onSignal, send } = signals();
      const store = { readAll: async () => { if (at === "store") send(); return new Map([["db-url", VALUE]]); } };
      // The first moment the checks wait for something.
      const early: BrokerDeps["onSignal"] = (handler) => { const release = onSignal(handler); if (at === "checks") queueMicrotask(send); return release; };
      expect((await run(["orders", "42"], { store, over: { onSignal: early, start: never } })).error, at).toContain("was stopped");
      expect(await runFolders()).toEqual([]);
      expect(await exists(join(w.paths.stateDir, "sessions", SESSION, "broker.lock"))).toBe(false);
    }
    expect(starts).toEqual([]);
  });
});

describe("the log of used secrets", () => {
  const log = () => secretAuditFile(w.paths.stateDir);
  const text = () => readFile(log(), "utf8").catch(() => "");
  const lines = async () => (await text()).split("\n").slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
  const AT = new Date(new FakeClock().now()).toISOString();
  const ID = expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown;
  const REFUSED = "Klyro cannot write to its log of used secrets, so nothing was started";
  const empty = () => rm(log(), { recursive: true, force: true });
  beforeEach(async () => {
    await empty();
    onTestFinished(empty);
  });

  /** The one run of the log, whose two lines must have the same id, by how it ended. */
  async function outcome(): Promise<unknown> {
    const [first, last, ...rest] = await lines();
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ kind: "run", session: SESSION });
    expect(last).toEqual({ kind: "end", at: AT, run: first?.run, session: SESSION, outcome: expect.anything() });
    return last?.outcome;
  }

  it("has the run's line when the program starts, and its end with the exit code", async () => {
    const copy = join(w.root, "log-at-start");
    const variables = [{ variable: "A", secret: "db-url" }, { variable: "B", secret: "api" }, { variable: "C", secret: "db-url" }];
    const name = await signed(`cp '${log()}' '${copy}'; exit 3`, { variables });
    expect((await run([name])).code).toBe(3);
    const started = { kind: "run", at: AT, run: ID, session: SESSION, ticket: "acme/app#2", command: name, secrets: ["db-url", "api"] };
    expect(JSON.parse(await readFile(copy, "utf8"))).toEqual(started);
    expect((await lines())[0]).toEqual(started);
    expect(await outcome()).toBe(3);
  });

  it("has the full key of a Linear ticket", async () => {
    const ref = "linear:acme:acme/app:APP-123";
    onTestFinished(() => w.record(SESSION, 2));
    await w.record(SESSION, 2, { ref });
    expect((await run(["orders", "42"], { env: { KLYRO_REF: ref } })).error).toBeUndefined();
    expect((await lines())[0]?.ticket).toBe(ref);
  });

  it("says that Klyro ended a program at a limit or for a signal", async () => {
    const endings: [string, (program: Parameters<StartProgram>[2], limit: () => void, signal: () => void) => void][] = [
      ["more than 5 minutes", (_, limit) => limit()],
      ["more than 1 MiB", ({ output }) => output(Buffer.alloc(1024 * 1024 + 1))],
      ["was stopped", (_, __, signal) => signal()],
    ];
    for (const [says, happens] of endings) {
      await empty();
      let limit = (): void => undefined;
      let signal = (): void => undefined;
      const start: StartProgram = (_, __, options) => {
        let over = (_code: number): void => undefined;
        const done = new Promise<number>((resolve) => (over = resolve));
        // Once the run listens for both.
        setImmediate(() => happens(options, limit, signal));
        return { done, gone: Promise.resolve(), end: () => over(143) };
      };
      const after: After = (_, fn) => { limit = fn; return () => undefined; };
      const onSignal: BrokerDeps["onSignal"] = (handler) => { signal = handler; return () => undefined; };
      expect((await run(["orders", "42"], { over: { start, after, onSignal } })).error).toContain(says);
      expect(await outcome(), says).toBe("ended");
    }
  });

  it("says that a program did not start: one that changed or cannot be started, and after a signal that came in between", async () => {
    const script = await w.script("log-changes", "exit 0");
    const name = await signed("", { program: script });
    const readAll = async () => { await writeFile(script, "#!/bin/sh\nexit 1\n"); return new Map([["db-url", VALUE]]); };
    expect((await run([name], { store: { readAll } })).error).toContain("the program changed");
    expect(await outcome()).toBe("not-started");

    await empty();
    const start: StartProgram = () => ({ done: Promise.resolve(undefined), gone: Promise.resolve(), end: () => undefined });
    expect((await run(["orders", "42"], { over: { start } })).error).toContain("could not be started");
    expect(await outcome()).toBe("not-started");

    await empty();
    let signal = (): void => undefined;
    const onSignal: BrokerDeps["onSignal"] = (handler) => { signal = handler; return () => undefined; };
    const starts: string[] = [];
    const never: StartProgram = (file) => { starts.push(file); throw new Error("started"); };
    // The signal comes while the run waits for the log's lock, which then goes.
    const lock = `${log()}.lock`;
    await writeFile(lock, "1\n");
    const clock = new FakeClock();
    clock.sleep = async () => { signal(); await rm(lock, { force: true }); };
    expect((await run(["orders", "42"], { clock, over: { onSignal, start: never } })).error).toContain("was stopped");
    expect(starts).toEqual([]);
    expect(await outcome()).toBe("not-started");
  });

  it("holds no argument, output or value", async () => {
    const name = await signed(`echo "out-MARKER $1"; echo err-MARKER >&2`, { args: [{ prefix: "fixed-MARKER:", kind: "word" }] });
    expect((await run([name, "given_MARKER"], { store: fullStore({ "db-url": "postgres://MARKER-value" }) })).out).toContain("out-MARKER");
    expect(await outcome()).toBe(0);
    expect(await text()).not.toContain("MARKER");
    expect(await text()).not.toContain(w.root);
  });

  it("keeps a program from starting when the run's line cannot be written, and names no path", async () => {
    const starts: string[] = [];
    const start: StartProgram = (file) => { starts.push(file); throw new Error("started"); };
    const refusedRun = async (clock = new FakeClock()) => {
      const { error, out } = await run(["orders", "42"], { clock, over: { start } });
      expect(error).toContain(REFUSED);
      expect(error).not.toMatch(/secrets-audit|\/(?!klyro)/);
      expect({ starts, out }).toEqual({ starts: [], out: "" });
      expect(await runFolders()).toEqual([]);
    };
    await mkdir(log());
    await refusedRun();
    await empty();
    // A live process that is not this one holds the lock.
    await writeFile(`${log()}.lock`, "1\n");
    onTestFinished(() => rm(`${log()}.lock`, { force: true }));
    const clock = new FakeClock();
    const before = clock.now();
    await refusedRun(clock);
    expect(clock.now() - before).toBe(2_000);
    expect(await text()).toBe("");
  });

  it("changes nothing for the worker when only the end cannot be written", async () => {
    // The program puts a folder in the log's place.
    const spoil = `rm '${log()}'; mkdir '${log()}'`;
    const name = await signed(`${spoil}; echo fine; exit 3`);
    expect(await run([name])).toMatchObject({ out: "fine\n", code: 3, error: undefined });
    await empty();
    const loud = await signed(`${spoil}; head -c 1048577 /dev/zero`);
    expect((await run([loud])).error).toContain("more than 1 MiB");
  });

  it("has no line of a call that is refused before a program could get a secret", async () => {
    await refuses(["orders"], "orders takes 1 argument");
    await refuses(["nothing"], "has no broker command of that name");
    expect((await run(["orders", "42"], { store: fullStore({ api: API }) })).error).toContain("has no value");
    expect((await run(["orders", "42"], { store: { readAll: async () => { throw new Error("closed"); } } })).error).toContain("cannot read its secret store");
    expect(await exists(log())).toBe(false);
  });
});

describe("the call", () => {
  it("passes the guard for a worker only on its own and with plain words", () => {
    expect(guardBash("klyro worker run orders 42", "worker")).toBeUndefined();
    for (const command of ["klyro worker run orders 42 | cat", "X=1 klyro worker run orders 42", "klyro worker run orders $(id)", "klyro worker run orders 42; ls"]) expect(guardBash(command, "worker"), command).toBeDefined();
  });

  it("is listed among the commands without free text", () => {
    expect(UNCHECKED_COMMANDS["worker run"]).toBe(UNCHECKED_COMMANDS["worker fetch"]);
  });
});
