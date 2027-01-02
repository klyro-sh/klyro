/**
 * `klyro worker secrets` (klyro-sh/klyro#328, klyro-sh/klyro#1196): what a
 * worker is told of its secrets and its broker commands, from its own record
 * and egress file and the owner's signed environments. A secret store that no
 * code may open stands behind every test of the list.
 */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type EnvironmentCommand, type EnvironmentSecret, EnvironmentStore } from "../src/environments/store.js";
import { ENV_OWNER_ONLY, SECRET_OWNER_ONLY } from "../src/owner-only.js";
import { resolvePaths } from "../src/paths.js";
import { guardBash } from "../src/plugin/hooks.js";
import type { StartProgram } from "../src/program-starter.js";
import { parseTicketRef } from "../src/refs.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { content, entry, part, put, tokenOf } from "./egress-serve-fakes.js";
import { closedSecretStore, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { signedEnvironments } from "./signed-environments.js";

const SESSION = "klyro-worker-a";
const NONE = "This session has no secrets.\n";
const OPENAI = entry("openai", { hosts: ["api.openai.com"], variable: "OPENAI_API_KEY" });

afterEach(() => {
  vi.restoreAllMocks();
});

interface Options {
  readonly env?: Record<string, string | undefined>;
  readonly subfolder?: boolean;
  /** The secrets of the environment `prod`, which the track is bound to. */
  readonly secrets?: readonly EnvironmentSecret[];
  /** The names the session started with; all of `secrets` by default. */
  readonly names?: readonly string[];
  /** The session's own list of hosts. */
  readonly hosts?: readonly string[];
  /** The egress file's text, or null for no file. */
  readonly egress?: string | null;
  /** The broker commands of `prod`. */
  readonly commands?: readonly EnvironmentCommand[];
  /** The track on the session's record. */
  readonly track?: string;
  /** Puts Klyro's folders at their default places under the account's home, without which there are no broker commands. */
  readonly defaultFolders?: boolean;
}

async function world({ env = {}, subfolder = false, secrets = [OPENAI], names = secrets.map(({ secret }) => secret), hosts = ["api.openai.com"], egress, commands = [], track, defaultFolders = false }: Options = {}) {
  const home = await realpath(await tempDir());
  const paths = defaultFolders ? resolvePaths({}, home) : await tempPaths();
  const worktree = await tempDir();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
    name: SESSION,
    role: "worker",
    ref: "acme/app#2",
    ...(track === undefined ? {} : { track }),
    cwd: worktree,
    worktree: { repoDir: join(paths.stateDir, "repos", "acme", "app"), path: worktree, branch: "klyro/2" },
    startedAt: "2026-12-10T12:00:00.000Z",
  } as SessionRecord);
  const cwd = subfolder ? join(worktree, "sub") : worktree;
  await mkdir(cwd, { recursive: true });
  const owner = await signedEnvironments(paths);
  for (const name of ["prod", "test"]) await owner.store.create(name);
  for (const secret of secrets) await owner.put("prod", secret);
  for (const command of commands) await owner.putCommand("prod", command);
  await owner.bind("prod");
  const text = egress === undefined ? content(SESSION, 26_123, { hosts, secrets: part({ names, hosts: ["api.openai.com"] }) }) : egress;
  if (text !== null) await put(paths.stateDir, SESSION, text);
  const run = async (...args: string[]): Promise<string> => {
    let out = "";
    const closed = closedSecretStore();
    const runner = fakeRunner(() => undefined);
    const program = buildProgram({
      env: Object.fromEntries(Object.entries({ KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION, KLYRO_REF: "acme/app#2", ...(defaultFolders ? { HOME: home } : {}), ...env }).filter((e): e is [string, string] => e[1] !== undefined)),
      paths,
      home,
      cwd,
      run: runner.run,
      out: (printed) => void (out += printed),
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
      secretStore: closed.store,
    });
    program.exitOverride();
    for (const command of program.commands) for (const sub of command.commands) sub.exitOverride().configureOutput({ writeErr: () => {} });
    try {
      await program.parseAsync(["node", "klyro", "worker", "secrets", ...args]);
    } catch (error) {
      expect(out).toBe("");
      throw error;
    } finally {
      expect(closed.opened).toEqual([]);
      expect(runner.calls).toEqual([]);
      expect(out).not.toContain(tokenOf(SESSION));
    }
    return out;
  };
  /** Runs `klyro worker run` with these words: the program it would start, or its refusal. Only here the store opens, with a value for `db-url`. */
  const call = async (...words: string[]): Promise<{ readonly started?: readonly string[]; readonly error?: string }> => {
    const store = new FakeSecretStore();
    store.data.values.set("db-url", "a-stored-value");
    let started: readonly string[] | undefined;
    const start: StartProgram = (program, args) => {
      started = [program, ...args];
      return { done: Promise.resolve(0), gone: Promise.resolve(), end: () => {} };
    };
    const program = buildProgram({
      env: { HOME: home, KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION, KLYRO_REF: "acme/app#2" },
      paths,
      home,
      cwd,
      run: fakeRunner(() => undefined).run,
      out: () => {},
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
      secretStore: store,
      broker: { tempRoots: [], onSignal: () => () => undefined, start },
    });
    program.exitOverride();
    const error = await program.parseAsync(["node", "klyro", "worker", "run", ...words]).then(() => undefined, (failed: unknown) => (failed as Error).message);
    return { ...(started === undefined ? {} : { started }), ...(error === undefined ? {} : { error }) };
  };
  return { ...owner, run, call };
}

const ORDERS: EnvironmentCommand = {
  command: "orders",
  program: "/opt/homebrew/bin/psql",
  args: ["--no-psqlrc", "-v", { prefix: "id=", kind: "number" }, "-v", { prefix: "day=", kind: "date" }, "-f", "/opt/klyro-queries/orders.sql"],
  variables: [{ variable: "DATABASE_URL", secret: "db-url" }],
};
const ORDERS_LINES = `orders: klyro worker run orders <number> <date>
  1. <number>: a number of 1 to 18 digits
  2. <date>: a date such as 2028-02-29
  runs /opt/homebrew/bin/psql --no-psqlrc -v 'id=<number>' -v 'day=<date>' -f /opt/klyro-queries/orders.sql
`;
const OPENAI_LINES = "openai: OPENAI_API_KEY=klyro-secret:openai\n  send it as Authorization: Bearer $OPENAI_API_KEY\n  to api.openai.com\n";
/** The egress file of a session behind the proxy without an environment of its own. */
const PLAIN = content(SESSION, 26_123);
/** A session that has broker commands: on a track, behind the proxy, with Klyro's default folders. */
const BROKER: Options = { defaultFolders: true, track: "acme/app#1", commands: [ORDERS] };
const ALONE: Options = { ...BROKER, secrets: [], egress: PLAIN };
const command = (name: string, args: EnvironmentCommand["args"] = []): EnvironmentCommand => ({ ...ORDERS, command: name, args });
const unusable = (name: string): string => `${name}: not usable now; ask your manager with \`klyro worker ask\`\n`;

describe("klyro worker secrets", () => {
  it("prints how to use a secret", async () => {
    const w = await world();
    expect(await w.run()).toBe("openai: OPENAI_API_KEY=klyro-secret:openai\n  send it as Authorization: Bearer $OPENAI_API_KEY\n  to api.openai.com\n");
  });

  it("puts nothing before the variable for an empty prefix", async () => {
    const w = await world({ secrets: [{ ...OPENAI, header: "X-Api-Key", prefix: "" }] });
    expect(await w.run()).toContain("\n  send it as X-Api-Key: $OPENAI_API_KEY\n");
  });

  it("prints every host, and says which are closed for the session", async () => {
    const closed = " (closed for this session; ask your manager)";
    const two = { ...OPENAI, hosts: ["api.openai.com", "eu.openai.com"] };
    const wild = { ...OPENAI, hosts: ["*.openai.com"], wildcard: true };
    const cases: [EnvironmentSecret, string[], string][] = [
      [two, ["*.openai.com"], "api.openai.com, eu.openai.com"],
      [two, ["api.openai.com", "eu.openai.com:8443"], `api.openai.com, eu.openai.com${closed}`],
      [two, ["example.com"], `api.openai.com${closed}, eu.openai.com${closed}`],
      [wild, ["*.openai.com:443"], "*.openai.com"],
      [wild, ["api.openai.com"], `*.openai.com${closed}`],
    ];
    for (const [secret, hosts, line] of cases) {
      const w = await world({ secrets: [secret], hosts });
      expect((await w.run()).split("\n")[2], hosts.join()).toBe(`  to ${line}`);
    }
  });

  it("names a secret whose entry does not count now, and none that the session did not start with", async () => {
    const w = await world({ secrets: [OPENAI, entry("other"), entry("stripe")], names: ["gone", "openai", "stripe"] });
    await w.edit((json) => (json.environments.prod.secrets.stripe.header = "X-Other"));
    const out = await w.run();
    expect(out.startsWith("openai: ")).toBe(true);
    expect(out.endsWith(`api.openai.com\n${unusable("gone")}${unusable("stripe")}`)).toBe(true);
    expect(out).not.toContain("other");
    await w.put("test", OPENAI);
    await w.bind("test");
    expect(await w.run()).toBe(["gone", "openai", "stripe"].map(unusable).join(""));
  });

  it.each<[string, string | null]>([
    ["no egress file", null],
    ["a file without the part", content(SESSION, 26_123)],
  ])("says that a session with %s has no secrets", async (_, egress) => {
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
    const w = await world({ egress });
    expect(await w.run()).toBe(NONE);
    expect(JSON.parse(await w.run("--json"))).toEqual({ secrets: [], notUsable: [], commands: [], commandsNotUsable: [] });
    expect(asked).not.toHaveBeenCalled();
  });

  it.each<[string, string]>([
    ["not-json", "MARKER-5150"],
    ["fields", JSON.stringify({ ...JSON.parse(content(SESSION, 26_123)), "MARKER-5150": 1 })],
    ["secrets", content(SESSION, 26_123, { secrets: { ...part(), environment: "MARKER-5150" } })],
  ])("refuses a bad file as %s, with nothing of its content", async (reason, egress) => {
    const w = await world({ egress });
    for (const args of [[], ["--json"]]) {
      const message = await w.run(...args).then(() => expect.fail("it did not refuse"), (error: unknown) => (error as Error).message);
      expect(message).toContain(`egress file is bad (${reason})`);
      expect(message).not.toMatch(/MARKER|no secrets/);
    }
  });

  it("refuses with the store's own text when the environments cannot be read", async () => {
    const w = await world();
    await writeFile(w.store.file, "MARKER-5150");
    for (const args of [[], ["--json"]]) {
      const message = await w.run(...args).then(() => expect.fail("it did not refuse"), (error: unknown) => (error as Error).message);
      expect(message).toContain(`${w.store.file} is not a file Klyro wrote`);
      expect(message).not.toMatch(/MARKER|no secrets/);
    }
  });

  it("prints the same as JSON", async () => {
    const w = await world({ secrets: [{ ...OPENAI, hosts: ["api.openai.com", "eu.openai.com"] }], names: ["gone", "openai"] });
    expect(JSON.parse(await w.run("--json"))).toEqual({
      secrets: [{ name: "openai", variable: "OPENAI_API_KEY", placeholder: "klyro-secret:openai", header: "Authorization", prefix: "Bearer", hosts: ["api.openai.com", "eu.openai.com"], closedHosts: ["eu.openai.com"] }],
      notUsable: ["gone"],
      commands: [],
      commandsNotUsable: [],
    });
  });

  it.each<[string, Options, string[], string]>([
    ["a manager's session", { env: { KLYRO_ROLE: "manager" } }, [], "`klyro worker secrets` runs only inside a Klyro worker session"],
    ["no session", { env: { KLYRO_ROLE: undefined, KLYRO_SESSION: undefined } }, [], "`klyro worker secrets` runs only inside a Klyro worker session"],
    ["a session with no record", { env: { KLYRO_SESSION: "klyro-worker-b" } }, [], "no worktree on record"],
    ["a subfolder of the worktree", { subfolder: true }, [], "runs from this worker's worktree, in its top folder"],
    ["a KLYRO_REF of another ticket", { env: { KLYRO_REF: "acme/app#3" } }, [], "is not this session's ticket"],
    ["an argument", {}, ["klyro-worker-b"], "too many arguments"],
    ["another option", {}, ["--session", "klyro-worker-b"], "unknown option"],
  ])("refuses %s", async (_, options, args, message) => {
    const w = await world(options);
    await expect(w.run(...args)).rejects.toThrow(message);
  });

  it("passes the guard for a worker, and the owner's commands for secrets do not", () => {
    for (const command of ["klyro worker secrets", "klyro worker secrets --json"]) expect(guardBash(command, "worker"), command).toBeUndefined();
    expect(guardBash("klyro secret list", "worker")).toBe(SECRET_OWNER_ONLY);
    expect(guardBash("klyro env show x", "worker")).toBe(ENV_OWNER_ONLY);
  });
});

describe("the broker commands", () => {
  it("are listed after the secrets, with the places in words and the program as signed", async () => {
    const w = await world(BROKER);
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
    expect(await w.run()).toBe(OPENAI_LINES + ORDERS_LINES);
    // Both lists come from one read.
    expect(asked).toHaveBeenCalledOnce();
    expect(await (await world(ALONE)).run()).toBe(ORDERS_LINES);
  });

  it("have no numbered lines without places", async () => {
    const w = await world({ ...ALONE, commands: [command("nightly", ["--all"])] });
    expect(await w.run()).toBe("nightly: klyro worker run nightly\n  runs /opt/homebrew/bin/psql --all\n");
  });

  it.each<[string, string, string]>([
    ["a space", "two words", "'two words'"],
    ["a quote", "it's", "'it'\\''s'"],
    ["U+202E", "a\u202eb", "'a\\u202eb'"],
    ["U+2028", "a\u2028b", "'a\\u2028b'"],
  ])("show a signed argument with %s on one line", async (_, arg, shown) => {
    const w = await world({ ...ALONE, commands: [command("nightly", [arg])] });
    expect(await w.run()).toBe(`nightly: klyro worker run nightly\n  runs /opt/homebrew/bin/psql ${shown}\n`);
  });

  it("show the name alone of one with a control character or without its signature", async () => {
    const w = await world({ ...ALONE, commands: [ORDERS] });
    await w.edit((json) => (json.environments.prod.commands.orders.args[0] = "MARKER\u001b[2J"));
    expect(await w.run()).toBe(unusable("orders"));
    const unsigned = await world({ ...ALONE, commands: [ORDERS] });
    await unsigned.edit((json) => delete json.environments.prod.commands.orders.signature);
    expect(await unsigned.run()).toBe(unusable("orders"));
  });

  it("are sorted by name, those that count first", async () => {
    const w = await world({ ...ALONE, commands: ["zeta", "delta", "beta", "alpha"].map((name) => command(name)) });
    await w.edit((json) => {
      for (const name of ["delta", "alpha"]) json.environments.prod.commands[name].program = "/usr/bin/other";
    });
    const shown = (name: string) => `${name}: klyro worker run ${name}\n  runs /opt/homebrew/bin/psql\n`;
    expect(await w.run()).toBe(shown("beta") + shown("zeta") + unusable("alpha") + unusable("delta"));
    expect(JSON.parse(await w.run("--json"))).toMatchObject({ commands: [{ name: "beta" }, { name: "zeta" }], commandsNotUsable: ["alpha", "delta"] });
  });

  type World = Awaited<ReturnType<typeof world>>;
  /** Each with what the session's own secret then shows. */
  it.each<[string, Options, (w: World) => Promise<unknown>, string]>([
    ["folders that are not the default ones", { defaultFolders: false }, async () => {}, OPENAI_LINES],
    ["no egress file", { egress: null }, async () => {}, NONE],
    ["no track", { track: undefined } as unknown as Options, async () => {}, OPENAI_LINES],
    ["no binding", {}, ({ store }) => store.unbind({ kind: "track", target: "acme/app#1" }), unusable("openai")],
    ["a binding to none", {}, ({ store }) => store.bindNone(parseTicketRef("acme/app#1")), unusable("openai")],
    ["a binding that does not count", {}, ({ edit }) => edit((json) => (json.tracks["acme/app#1"].at = "2026-12-11T12:00:00.000Z")), unusable("openai")],
  ])("are none with %s", async (_, options, change, secrets) => {
    const w = await world({ ...BROKER, ...options });
    await change(w);
    expect(await w.run()).toBe(secrets);
    const alone = await world({ ...ALONE, ...options });
    await change(alone);
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
    expect(await alone.run()).toBe(NONE);
    expect(JSON.parse(await alone.run("--json"))).toEqual({ secrets: [], notUsable: [], commands: [], commandsNotUsable: [] });
    if (options.defaultFolders === false || options.egress === null) expect(asked).not.toHaveBeenCalled();
  });

  it("are none in another environment than the one that the file's part names", async () => {
    const w = await world(BROKER);
    await w.putCommand("test", ORDERS);
    await w.bind("test");
    expect(await w.run()).toBe(unusable("openai"));
    // Without the part there is no environment to compare with, and a run takes the one bound now.
    const alone = await world(ALONE);
    await alone.putCommand("test", command("nightly"));
    await alone.bind("test");
    expect(await alone.run()).toBe("nightly: klyro worker run nightly\n  runs /opt/homebrew/bin/psql\n");
  });

  it.each<[string, Options]>([
    ["with the part", BROKER],
    ["without the part", ALONE],
  ])("are an error, not none, for a bad egress file and environments that cannot be read, %s", async (_, options) => {
    const messageOf = async (w: World, ...args: string[]) => w.run(...args).then(() => expect.fail("it did not refuse"), (error: unknown) => (error as Error).message);
    const bad = await world({ ...options, egress: "MARKER-5150" });
    const unread = await world(options);
    await writeFile(unread.store.file, "MARKER-5150");
    for (const args of [[], ["--json"]]) {
      expect(await messageOf(bad, ...args)).toContain("egress file is bad (not-json)");
      expect(await messageOf(unread, ...args)).toContain(`${unread.store.file} is not a file Klyro wrote`);
      for (const w of [bad, unread]) expect(await messageOf(w, ...args)).not.toMatch(/MARKER|no secrets/);
    }
  });

  it("are an error for a track on the record that cannot be read", async () => {
    await expect((await world({ ...ALONE, track: "not a ref" })).run()).rejects.toThrow("the track on this session's record cannot be read");
  });

  it("are in the JSON as signed, with each secret once", async () => {
    const variables = [{ variable: "A_URL", secret: "other" }, { variable: "B_URL", secret: "db-url" }, { variable: "C_URL", secret: "db-url" }];
    const orders = { name: "orders", program: ORDERS.program, args: ORDERS.args, places: ["number", "date"], secrets: ["db-url", "other"] };
    const both = JSON.parse(await (await world({ ...BROKER, commands: [{ ...ORDERS, variables }] })).run("--json"));
    expect(both).toMatchObject({ secrets: [{ name: "openai" }], notUsable: [], commandsNotUsable: [] });
    expect(both.commands).toEqual([orders]);
    expect(JSON.parse(await (await world(ALONE)).run("--json"))).toEqual({ secrets: [], notUsable: [], commands: [{ ...orders, secrets: ["db-url"] }], commandsNotUsable: [] });
    expect(JSON.parse(await (await world({ ...ALONE, commands: [] })).run("--json"))).toEqual({ secrets: [], notUsable: [], commands: [], commandsNotUsable: [] });
  });

  it("are exactly those that `klyro worker run` starts", async () => {
    const given: Readonly<Record<string, string>> = { number: "42", word: "orders", date: "2028-02-29", uuid: "123e4567-e89b-12d3-a456-426614174000" };
    const program = "/bin/ls";
    const commands = [
      { ...ORDERS, program },
      { ...command("every", [{ prefix: "", kind: "word" }, { prefix: "u=", kind: "uuid" }]), program },
      { ...command("plain"), program },
      { ...command("changed"), program },
    ];
    const w = await world({ ...ALONE, commands });
    await w.edit((json) => (json.environments.prod.commands.changed.args = ["-l"]));
    await w.putCommand("test", { ...command("elsewhere"), program });
    const listed = JSON.parse(await w.run("--json")) as { commands: { name: string; args: EnvironmentCommand["args"]; places: string[] }[]; commandsNotUsable: string[] };
    expect(listed.commands.map(({ name }) => name)).toEqual(["every", "orders", "plain"]);
    for (const { name, args, places } of listed.commands) {
      const filled = args.map((arg) => (typeof arg === "string" ? arg : `${arg.prefix}${given[arg.kind]}`));
      expect(await w.call(name, ...places.map((kind) => given[kind] ?? "")), name).toEqual({ started: [program, ...filled] });
    }
    expect(listed.commandsNotUsable).toEqual(["changed"]);
    expect(await w.call("changed")).toEqual({ error: expect.stringContaining("is not usable now") });
    expect(await w.call("elsewhere")).toEqual({ error: expect.stringContaining("no broker command of that name") });
    await w.store.bindNone(parseTicketRef("acme/app#1"));
    expect(await w.run()).toBe(NONE);
    expect(await w.call("plain")).toEqual({ error: expect.stringContaining("this session has no environment") });
  });
});
