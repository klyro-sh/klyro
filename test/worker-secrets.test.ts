/**
 * `klyro worker secrets` (klyro-sh/klyro#328): what a worker is told of its
 * secrets, from its own egress file and the owner's signed environments. A
 * secret store that no code may open stands behind every test.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type EnvironmentSecret, EnvironmentStore } from "../src/environments/store.js";
import { ENV_OWNER_ONLY, SECRET_OWNER_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { content, entry, part, put, tokenOf } from "./egress-serve-fakes.js";
import { closedSecretStore } from "./fake-secret-store.js";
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
}

async function world({ env = {}, subfolder = false, secrets = [OPENAI], names = secrets.map(({ secret }) => secret), hosts = ["api.openai.com"], egress }: Options = {}) {
  const paths = await tempPaths();
  const worktree = await tempDir();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
    name: SESSION,
    role: "worker",
    ref: "acme/app#2",
    cwd: worktree,
    worktree: { repoDir: join(paths.stateDir, "repos", "acme", "app"), path: worktree, branch: "klyro/2" },
    startedAt: "2026-12-10T12:00:00.000Z",
  } as SessionRecord);
  const cwd = subfolder ? join(worktree, "sub") : worktree;
  await mkdir(cwd, { recursive: true });
  const owner = await signedEnvironments(paths);
  for (const name of ["prod", "test"]) await owner.store.create(name);
  for (const secret of secrets) await owner.put("prod", secret);
  await owner.bind("prod");
  const text = egress === undefined ? content(SESSION, 26_123, { hosts, secrets: part({ names, hosts: ["api.openai.com"] }) }) : egress;
  if (text !== null) await put(paths.stateDir, SESSION, text);
  const run = async (...args: string[]): Promise<string> => {
    let out = "";
    const closed = closedSecretStore();
    const runner = fakeRunner(() => undefined);
    const program = buildProgram({
      env: Object.fromEntries(Object.entries({ KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION, KLYRO_REF: "acme/app#2", ...env }).filter((e): e is [string, string] => e[1] !== undefined)),
      paths,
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
  return { ...owner, run };
}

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
    const unusable = (name: string) => `${name}: not usable now; ask your manager with \`klyro worker ask\`\n`;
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
    expect(JSON.parse(await w.run("--json"))).toEqual({ secrets: [], notUsable: [] });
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
