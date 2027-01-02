import { spawnSync } from "node:child_process";
import { chmod, link, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { bundleFile } from "../src/egress/authority-files.js";
import { EnvironmentStore } from "../src/environments/store.js";
import { type KlyroPaths, resolvePaths } from "../src/paths.js";
import { parseTicketRef } from "../src/refs.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SHELL_PREAMBLE } from "../src/runtimes/claude-code/shell.js";
import { content, entry, part, put, tokenOf } from "./egress-serve-fakes.js";
import { closedSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { signedEnvironments } from "./signed-environments.js";

/** The lines the session-start hook adds for a session with an egress file. */

const SESSION = "klyro-worker-a";
const TOKEN = tokenOf(SESSION);
const EGRESS_PORT = 26_123;
/** The egress file of a session with an environment. */
const WITH_PART = content(SESSION, EGRESS_PORT, { secrets: part() });
const FAILED = "the hook set a failed exit code";

/** The egress file of a session with two secrets of an environment. */
const WITH_TWO = content(SESSION, EGRESS_PORT, { secrets: part({ names: ["openai", "stripe"] }) });
/** The lines that give the two their placeholders. */
const OPENAI = "      export OPENAI_KEY='klyro-secret:openai'\n";
const STRIPE = "      export STRIPE_KEY='klyro-secret:stripe'\n";

afterEach(() => {
  vi.restoreAllMocks();
});

/** The owner's environment `prod` with `openai`, `stripe` and `other`, bound to the track. */
async function environments() {
  const paths = await tempPaths();
  const owner = await signedEnvironments(paths);
  for (const name of ["prod", "test"]) await owner.store.create(name);
  for (const name of ["openai", "stripe", "other"]) await owner.put("prod", entry(name));
  await owner.bind("prod");
  return { paths, ...owner };
}

interface HookOptions {
  readonly egress?: string | null;
  readonly mode?: number;
  readonly session?: string;
  readonly stateDir?: string;
  readonly paths?: KlyroPaths;
  readonly times?: number;
  readonly role?: string;
  readonly source?: string;
  /** More of the session's environment, such as its `HOME`. */
  readonly env?: Readonly<Record<string, string>>;
  /** The account's home folder. */
  readonly home?: string;
}

/** Runs the hook on `file`, `times` times, for a session whose egress file holds `egress`; gives what it printed. The secret store stays closed. */
async function hook(file: string, { egress = content(SESSION, EGRESS_PORT), mode = 0o600, session = SESSION, stateDir, paths: given, times = 1, role = "worker", source = "startup", env = {}, home }: HookOptions = {}): Promise<string> {
  const closed = closedSecretStore();
  const paths = given !== undefined ? given : stateDir === undefined ? await tempPaths() : resolvePaths({ KLYRO_CONFIG_DIR: join(await tempDir(), "config"), KLYRO_STATE_DIR: stateDir });
  if (egress !== null) await put(paths.stateDir, SESSION, egress, mode);
  let printed = "";
  const note = (text: string) => void (printed += text);
  for (let i = 0; i < times; i++) {
    await buildProgram({
      paths,
      env: { KLYRO_SESSION: session, KLYRO_ROLE: role, KLYRO_REF: "o/r#2", CLAUDE_ENV_FILE: file, ...env },
      ...(home === undefined ? {} : { home }),
      clock: new FakeClock(0),
      run: fakeRunner(() => undefined).run,
      out: note,
      fail: () => note(FAILED),
      interactive: async () => 0,
      stdin: async () => JSON.stringify({ source }),
      secretStore: closed.store,
    }).parseAsync(["node", "klyro", "hook", "session-start"]);
  }
  expect(closed.opened).toEqual([]);
  expect(printed).toContain("# Klyro rules");
  expect(printed).not.toContain(FAILED);
  expect(printed).not.toContain(TOKEN);
  return printed;
}

const newFile = async (): Promise<string> => join(await tempDir(), "env.sh");
const read = (file: string) => readFile(file, "utf8");
/** The lines the hook adds to a new file. */
const linesOf = async (options: HookOptions): Promise<string> => {
  const file = await newFile();
  await hook(file, options);
  return (await read(file)).slice(SHELL_PREAMBLE.length);
};
const modeOf = async (file: string) => (await stat(file)).mode & 0o777;

describe("the file of the lines", () => {
  it("gets them once after the preamble and what others wrote, however often the hook runs", async () => {
    const file = await newFile();
    await writeFile(file, "export A=1");
    await hook(file, { times: 2 });
    const text = await read(file);
    expect(text.startsWith(`export A=1\n${SHELL_PREAMBLE}: klyro-egress-begin\nif `)).toBe(true);
    expect(text.split("SANDBOX_RUNTIME")).toHaveLength(2);
    expect(text).toContain(TOKEN);
    expect(text).not.toContain(String(EGRESS_PORT));
  });

  it("holds the newest token's lines alone, and what others wrote", async () => {
    const [file, fresh] = [await newFile(), await newFile()];
    await writeFile(file, "export A=1\n");
    await hook(file, { egress: content(SESSION, EGRESS_PORT, { token: "older-token".padEnd(43, "o") }) });
    await writeFile(file, `${await read(file)}export B=2\n`);
    await hook(file);
    await hook(fresh);
    const lines = (await read(fresh)).slice(SHELL_PREAMBLE.length);
    expect(await read(file)).toBe(`export A=1\n${SHELL_PREAMBLE}export B=2\n${lines}`);
  });

  it("takes the place of the lines another version of Klyro wrote, and leaves what is around them", async () => {
    const file = await newFile();
    const other = `: klyro-egress-begin\nexport HTTP_PROXY=http://klyro:older@localhost:1\n: klyro-egress-end\n`;
    await writeFile(file, `export A=1\n${other}export B=2\n${other}: klyro-egress-begin of another kind\n`);
    await hook(file);
    const text = await read(file);
    expect(text).not.toContain("older");
    expect(text.startsWith("export A=1\nexport B=2\n: klyro-egress-begin of another kind\n")).toBe(true);
    expect(text).toContain(SHELL_PREAMBLE);
    expect(text).toContain(TOKEN);
  });

  it("holds these lines exactly for a session without an environment", async () => {
    expect(await linesOf({})).toBe(`: klyro-egress-begin
if [ "\${SANDBOX_RUNTIME-}" = 1 ]; then
  case "\${HTTP_PROXY-}" in
    http://localhost: | http://localhost:*[!0123456789]*) ;;
    http://localhost:*)
      export HTTP_PROXY="http://klyro:${TOKEN}@localhost:\${HTTP_PROXY#http://localhost:}"
      export http_proxy="$HTTP_PROXY" HTTPS_PROXY="$HTTP_PROXY" https_proxy="$HTTP_PROXY" ALL_PROXY="$HTTP_PROXY" all_proxy="$HTTP_PROXY" GRPC_PROXY="$HTTP_PROXY" grpc_proxy="$HTTP_PROXY" DOCKER_HTTP_PROXY="$HTTP_PROXY" DOCKER_HTTPS_PROXY="$HTTP_PROXY"
      export CLOUDSDK_PROXY_USERNAME=klyro CLOUDSDK_PROXY_PASSWORD=${TOKEN} GIT_HTTP_PROXY_AUTHMETHOD=basic
      ;;
  esac
fi
: klyro-egress-end
`);
  });

  it("holds one block, that of the newest start, when the session gets or loses its environment", async () => {
    const stateDir = join(await tempDir(), "state");
    const plain = await linesOf({ stateDir });
    const trusting = await linesOf({ stateDir, egress: WITH_PART });
    expect(plain).not.toContain("DENO_CERT");
    expect(trusting).toContain("DENO_CERT");
    const file = await newFile();
    for (const [egress, lines] of [[WITH_PART, trusting], [content(SESSION, EGRESS_PORT), plain], [WITH_PART, trusting]] as const) {
      await hook(file, { stateDir, egress });
      expect(await read(file)).toBe(`${SHELL_PREAMBLE}${lines}`);
    }
  });

  it.each(["\n", "\r"])("holds no certificate variable when the state folder's name has the line break %j", async (lineBreak) => {
    const stateDir = join(await tempDir(), `a${lineBreak}: klyro-egress-end${lineBreak}b`);
    expect(await linesOf({ stateDir, egress: WITH_PART })).toBe(await linesOf({}));
  });

  it("is only the owner's to read, whether it was missing or open to others", async () => {
    const missing = await newFile();
    await hook(missing);
    expect(await modeOf(missing)).toBe(0o600);
    const open = await newFile();
    await writeFile(open, "");
    await chmod(open, 0o644);
    await hook(open);
    expect(await modeOf(open)).toBe(0o600);
    expect(await read(open)).toContain(TOKEN);
  });

  it("holds the preamble alone without a good egress file, a plain token and an allowed session name", async () => {
    const cases: HookOptions[] = [
      { egress: null },
      { egress: "{" },
      { mode: 0o644 },
      { egress: content(SESSION, EGRESS_PORT, { token: `$(touch x)'"\n`.padEnd(40, "t") }) },
      { session: "../klyro-worker-a" },
    ];
    for (const options of cases) {
      const file = await newFile();
      await hook(file, options);
      expect(await read(file), JSON.stringify(options)).toBe(SHELL_PREAMBLE);
    }
  });

  it("gets no token when it is a link, has a second name or is a folder", async () => {
    const dir = await tempDir();
    const target = join(dir, "target");
    await writeFile(target, "");
    await symlink(target, join(dir, "link"));
    await hook(join(dir, "link"));
    expect(await read(target)).toBe(SHELL_PREAMBLE);

    const first = join(dir, "first");
    await writeFile(first, "");
    await link(first, join(dir, "second"));
    await hook(join(dir, "second"));
    expect(await read(first)).toBe(SHELL_PREAMBLE);

    await mkdir(join(dir, "folder"));
    await hook(join(dir, "folder"));
    expect(await readdir(join(dir, "folder"))).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["first", "folder", "link", "second", "target"]);
  });
});

describe("the placeholders in the lines", () => {
  it("stand after the certificate variables, one export for each secret, and nothing else changes", async () => {
    const { paths } = await environments();
    const without = await linesOf({ stateDir: paths.stateDir, egress: WITH_TWO });
    expect(without).toContain("DENO_CERT");
    expect(without).not.toContain("klyro-secret:");
    expect(await linesOf({ paths, egress: WITH_TWO })).toBe(without.replace("      ;;\n  esac", () => `${OPENAI}${STRIPE}      ;;\n  esac`));
  });

  type Owner = Awaited<ReturnType<typeof environments>>;
  it.each<[string, (owner: Owner) => Promise<unknown>, string]>([
    ["whose entry is gone", ({ store }) => store.removeSecret("prod", "stripe"), OPENAI],
    ["whose entry does not verify", ({ edit }) => edit((json) => json.environments.prod.secrets.stripe.hosts.push("evil.example.com")), OPENAI],
    ["of a track that is bound to another environment now", async ({ bind, put: add }) => (await add("test", entry("openai")), bind("test")), ""],
    ["of a track that is bound to none now", ({ store }) => store.bindNone(parseTicketRef("acme/app#1")), ""],
  ])("leave out a secret %s", async (_, change, left) => {
    const owner = await environments();
    const all = await linesOf({ paths: owner.paths, egress: WITH_TWO });
    await change(owner);
    expect(await linesOf({ paths: owner.paths, egress: WITH_TWO })).toBe(all.replace(OPENAI + STRIPE, left));
  });

  it("leave out a secret of the environment that the part does not name", async () => {
    const { paths } = await environments();
    const text = await linesOf({ paths, egress: WITH_TWO });
    expect(text).not.toContain("OTHER_KEY");
    expect(text).not.toContain("klyro-secret:other");
  });

  it("are missing when the environments cannot be read, and nothing says why", async () => {
    const { paths } = await environments();
    const without = await linesOf({ stateDir: paths.stateDir, egress: WITH_TWO });
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket").mockRejectedValue(new Error("MARKER-5150"));
    const file = await newFile();
    const printed = await hook(file, { paths, egress: WITH_TWO });
    expect(asked).toHaveBeenCalledOnce();
    expect(await read(file)).toBe(SHELL_PREAMBLE + without);
    expect(without).toContain(TOKEN);
    expect(printed).not.toContain("- Secrets:");
    const files = await Promise.all((await readdir(paths.stateDir, { recursive: true, withFileTypes: true })).filter((found) => found.isFile()).map((found) => read(join(found.parentPath, found.name))));
    expect(files.length).toBeGreaterThan(0);
    expect([printed, await read(file), ...files].join("")).not.toContain("MARKER-5150");
  });

  it("ask for nothing for a session without the part", async () => {
    const { paths } = await environments();
    const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
    const text = await linesOf({ paths });
    expect(asked).not.toHaveBeenCalled();
    expect(text).toBe(await linesOf({}));
  });

  it("are there once, and after a secret's variable changed only the new one is", async () => {
    const { paths, put: sign } = await environments();
    const file = await newFile();
    await hook(file, { paths, egress: WITH_TWO, times: 2 });
    const before = await read(file);
    expect(before.split("klyro-secret:openai")).toHaveLength(2);
    expect(before.split("klyro-egress-begin")).toHaveLength(2);
    await sign("prod", entry("openai", { variable: "NEW_NAME" }));
    await hook(file, { paths, egress: WITH_TWO });
    expect(await read(file)).toBe(before.replace("OPENAI_KEY", "NEW_NAME"));
  });
});

describe("the start text", () => {
  const LINE = "- Ticket: o/r#2.\n- Secrets: `klyro worker secrets` lists yours.\n";
  const textOf = (printed: string): string => (JSON.parse(printed) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;

  it("points a worker that got a placeholder to the command, also after a compaction on the same file", async () => {
    const { paths } = await environments();
    const file = await newFile();
    expect(textOf(await hook(file, { paths, egress: WITH_TWO }))).toContain(LINE);
    expect(textOf(await hook(file, { paths, egress: WITH_TWO, source: "compact" }))).toContain(LINE);
  });

  it.each<[string, HookOptions]>([
    ["a worker without the part", {}],
    ["a manager", { egress: WITH_TWO, role: "manager" }],
    ["the triage", { egress: WITH_TWO, role: "triage" }],
    ["a track author", { egress: WITH_TWO, role: "track-author" }],
  ])("says nothing of secrets to %s", async (_, options) => {
    const { paths } = await environments();
    expect(await hook(await newFile(), { paths, ...options })).not.toContain("- Secrets:");
  });

  it("says nothing of secrets when the lines could not be written", async () => {
    const { paths } = await environments();
    const file = await newFile();
    await writeFile(file, "");
    await link(file, `${file}-second`);
    expect(await hook(file, { paths, egress: WITH_TWO })).not.toContain("- Secrets:");
    expect(await read(file)).toBe(SHELL_PREAMBLE);
  });

  describe("for an environment with broker commands", () => {
    /** A worker on the track, with Klyro's default folders under the account's home, whose environment `prod` has one broker command and no secret. */
    async function brokerWorld() {
      const home = await tempDir();
      const paths = resolvePaths({}, home);
      const owner = await signedEnvironments(paths);
      await owner.store.create("prod");
      await owner.putCommand("prod", { command: "orders", program: "/opt/homebrew/bin/psql", args: [], variables: [{ variable: "DATABASE_URL", secret: "db-url" }] });
      await owner.bind("prod");
      const registry = join(paths.stateDir, "sessions.json");
      const worktree = join(paths.stateDir, "worktrees", "acme", "app", "2");
      await new SessionRegistry(registry).put({ name: SESSION, role: "worker", ref: "acme/app#2", track: "acme/app#1", cwd: worktree, worktree: { repoDir: home, path: worktree, branch: "klyro/2" }, startedAt: "2026-12-10T12:00:00.000Z" });
      const options: HookOptions = { paths, home, env: { HOME: home, KLYRO_REF: "acme/app#2" } };
      return { ...owner, options, registry };
    }
    type BrokerWorld = Awaited<ReturnType<typeof brokerWorld>>;
    const SECRETS = "- Ticket: acme/app#2.\n- Secrets: `klyro worker secrets` lists yours.\n";

    it("points a worker with a command and no secret to the list, reads the environments once, and leaves the shell's lines as they are", async () => {
      const { options } = await brokerWorld();
      const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
      const file = await newFile();
      expect(textOf(await hook(file, options))).toContain(SECRETS);
      expect(asked).toHaveBeenCalledOnce();
      expect(await read(file)).toBe(SHELL_PREAMBLE + (await linesOf({})));
    });

    it("points to it also when no secret of the part counts", async () => {
      const { options } = await brokerWorld();
      expect(textOf(await hook(await newFile(), { ...options, egress: WITH_TWO }))).toContain(SECRETS);
    });

    /** Whether the environments may be read for it. */
    it.each<[string, (w: BrokerWorld) => Promise<HookOptions>, boolean]>([
      ["whose command does not count", async ({ edit, options }) => (await edit((json) => (json.environments.prod.commands.orders.program = "/bin/ls")), options), true],
      ["whose environments cannot be read", async ({ store, options }) => (await writeFile(store.file, "MARKER-5150"), options), true],
      ["without an egress file", async ({ options }) => ({ ...options, egress: null }), false],
      ["with a bad egress file", async ({ options }) => ({ ...options, egress: "MARKER-5150" }), false],
      ["with folders that are not the default ones", async ({ options }) => ({ ...options, home: await tempDir() }), false],
      ["that is a manager", async ({ options }) => ({ ...options, role: "manager" }), false],
      ["whose sessions.json is not valid", async ({ registry, options }) => (await writeFile(registry, "MARKER-5150"), options), false],
      ["with no record", async ({ registry, options }) => (await rm(registry), options), false],
    ])("says nothing of secrets to a session %s, and starts it all the same", async (_, change, reads) => {
      const w = await brokerWorld();
      const options = await change(w);
      const asked = vi.spyOn(EnvironmentStore.prototype, "forTicket");
      const file = await newFile();
      const printed = await hook(file, options);
      expect(printed).not.toContain("- Secrets:");
      expect(printed).not.toContain("MARKER-5150");
      expect(textOf(printed)).toContain("- Ticket: acme/app#2.".replace("Ticket", options.role === "manager" ? "Track" : "Ticket"));
      expect(asked).toHaveBeenCalledTimes(reads ? 1 : 0);
      const good = options.egress === undefined;
      expect(await read(file)).toBe(good ? SHELL_PREAMBLE + (await linesOf({})) : SHELL_PREAMBLE);
    });
  });
});

const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "GRPC_PROXY"];
const ADDRESSED = [...PROXIES, ...PROXIES.map((name) => name.toLowerCase()), "DOCKER_HTTP_PROXY", "DOCKER_HTTPS_PROXY"];
const CERTIFICATES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "AWS_CA_BUNDLE", "CARGO_HTTP_CAINFO", "DENO_CERT"];
/** What the lines add for the address http://localhost:3128. */
const ADDED: readonly (readonly [string, string])[] = [
  ...ADDRESSED.map((name) => [name, `http://klyro:${TOKEN}@localhost:3128`] as const),
  ["CLOUDSDK_PROXY_USERNAME", "klyro"],
  ["CLOUDSDK_PROXY_PASSWORD", TOKEN],
  ["GIT_HTTP_PROXY_AUTHMETHOD", "basic"],
];

for (const [shell, noFiles] of [["bash", "--norc"], ["zsh", "-f"]] as const) {
  const missing = spawnSync(shell, ["-c", ":"]).error !== undefined;
  describe.skipIf(missing)(`the lines in ${shell}${missing ? ` (skipped: no ${shell} on this machine)` : ""}`, () => {
    /** Every variable a program sees after `text` ran with `env`, and those only the shell has. */
    const after = (text: string, env: Record<string, string>, cwd?: string) => {
      const all = { PATH: process.env.PATH ?? "", ...env };
      const ran = spawnSync(shell, [noFiles, "-c", `set -u\n${text}echo "--- $?"\nenv -0\necho ---\nset`], { env: all, encoding: "utf8", ...(cwd === undefined ? {} : { cwd }) });
      expect(ran.stderr).toBe("");
      expect(ran.status).toBe(0);
      const [, status, exported = "", own = ""] = /^--- (\d+)\n([\s\S]*?)---\n([\s\S]*)$/.exec(ran.stdout) ?? expect.fail(ran.stdout);
      expect(status).toBe("0");
      const names = new Set([...own.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((match) => match[1] ?? ""));
      return { env: new Map(exported.split("\0").filter((entry) => entry !== "").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)])), names };
    };

    it("add the token to the sandbox's own address, whatever port the egress file names", async () => {
      const file = await newFile();
      await hook(file);
      const env = { SANDBOX_RUNTIME: "1", HTTP_PROXY: "http://localhost:3128", NO_PROXY: "localhost" };
      const [before, now] = [after("", env), after(await read(file), env)];
      const added = new Map(ADDED);
      expect(now.env).toEqual(new Map([...before.env, ...added]));
      expect([...now.names].filter((name) => !before.names.has(name) && !added.has(name))).toEqual([]);
    });

    it.each(["state", "a b\"c'd$(touch x)`touch x`\\e"])("also name the session's certificate file for one with an environment, in a state folder called %s", async (name) => {
      const stateDir = join(await tempDir(), name);
      const cwd = await tempDir();
      const env = { SANDBOX_RUNTIME: "1", HTTP_PROXY: "http://localhost:3128", SSL_CERT_FILE: "/the/owners/own.pem" };
      const [before, now] = [after("", env, cwd), after(await linesOf({ stateDir, egress: WITH_PART }), env, cwd)];
      const bundle = `${stateDir}/egress-ca/${SESSION}/bundle.pem`;
      expect(bundleFile(stateDir, SESSION)).toBe(bundle);
      const added = new Map([...ADDED, ...CERTIFICATES.map((variable) => [variable, bundle] as const)]);
      expect(now.env).toEqual(new Map([...before.env, ...added]));
      expect([...now.names].filter((variable) => !before.names.has(variable) && !added.has(variable))).toEqual([]);
      expect(await readdir(cwd)).toEqual([]);
    });

    it("also give each secret's variable its placeholder, in place of the owner's own value", async () => {
      const { paths } = await environments();
      const env = { SANDBOX_RUNTIME: "1", HTTP_PROXY: "http://localhost:3128", OPENAI_KEY: "the owner's own", OTHER_KEY: "another" };
      const [before, now] = [after("", env), after(await linesOf({ paths, egress: WITH_TWO }), env)];
      const added = new Map([...ADDED, ...CERTIFICATES.map((variable) => [variable, bundleFile(paths.stateDir, SESSION)] as const), ["OPENAI_KEY", "klyro-secret:openai"] as const, ["STRIPE_KEY", "klyro-secret:stripe"] as const]);
      expect(now.env).toEqual(new Map([...before.env, ...added]));
      expect([...now.names].filter((variable) => !before.names.has(variable) && !added.has(variable))).toEqual([]);
    });

    it.each([["without", content(SESSION, EGRESS_PORT)], ["with", WITH_PART], ["with two secrets of", WITH_TWO]])("change nothing outside the sandbox, or for another address, for a session %s an environment", async (_, egress) => {
      const { paths } = await environments();
      const text = await linesOf({ paths, egress });
      expect(text.includes("klyro-secret:")).toBe(egress !== content(SESSION, EGRESS_PORT));
      const unchanged: Record<string, string>[] = [
        {},
        { HTTP_PROXY: "http://localhost:3128" },
        { SANDBOX_RUNTIME: "0", HTTP_PROXY: "http://localhost:3128" },
        { SANDBOX_RUNTIME: "1" },
        ...["", "http://localhost:3128/x", "http://srt:abc@localhost:3128", "http://localhost:", "http://example.com:3128", "http://localhost:3128\n", "http://localhost:$(id)"].map((address) => ({ SANDBOX_RUNTIME: "1", HTTP_PROXY: address })),
      ];
      for (const env of unchanged) expect(after(text, env), JSON.stringify(env)).toEqual(after("", env));
    });
  });
}
