/** Environments: named sets of secrets, bound to a track or a repo, each entry and binding signed by the owner (klyro-sh/klyro#324). */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import {
  checkSignedApproval,
  checkSignedEnvironmentUnbinding,
  checkSignedRuling,
  draftApprovalChallenge,
  environmentBindingChallenge,
  type EnvironmentBindingContent,
  environmentCommandChallenge,
  type EnvironmentCommandContent,
  environmentSecretChallenge,
  environmentUnbindingChallenge,
  type EnvironmentSecretContent,
  ownerKeyFile,
  type OwnerSignature,
  passkeyFile,
  PasskeyStore,
  rulingChallenge,
  rulingKeys,
  SignatureError,
} from "../src/decisions/passkey.js";
import { type BindingTarget, commandProblem, entryProblem, normalHosts, PLACE_KINDS, placeProblem } from "../src/environments/model.js";
import { type EnvironmentCommand, type EnvironmentSecret, EnvironmentStore } from "../src/environments/store.js";
import { ENV_OWNER_ONLY } from "../src/owner-only.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { buildSecurityPolicy, ownMcpAddresses, WORKER_DENY } from "../src/sessions/sandbox.js";
import { renderClaudeSettings } from "../src/runtimes/claude-code/settings.js";
import { placeholderOf } from "../src/egress/injection.js";
import { unwrap } from "../src/markdown-lines.js";
import { singleQuoted } from "../src/text.js";
import { CERTIFICATE_VARIABLES } from "../src/runtimes/claude-code/shell.js";
import { type BindingRow, type CommandFields, DEFAULT_HEADER, DEFAULT_PREFIX, type SecretFields } from "../src/web/shared-environments.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const AT = "2026-12-10T12:00:00.000Z";
const NONCE = Buffer.from("0123456789abcdef");
const TRACK = parseTicketRef("Acme/App#1");
const REPO = "Acme/App";
const MARKER = "MARKER-5150";

/** The names klyro-sh/klyro#328 added to those no secret can have. */
const SHELL_NAMES: readonly string[] = [
  ..."UID EUID GID EGID PPID USERNAME SECONDS RANDOM SRANDOM LINENO SHLVL SHELLOPTS BASHOPTS BASHPID HISTCMD HISTSIZE SAVEHIST HISTCHARS OPTIND FUNCNAME GROUPS DIRSTACK PIPESTATUS COLUMNS LINES MAILCHECK".split(" "),
  ..."TTYIDLE KEYTIMEOUT LISTMAX ERRNO ARGC FUNCNEST TRY_BLOCK_ERROR TRY_BLOCK_INTERRUPT ZLE_RPROMPT_INDENT EPOCHSECONDS EPOCHREALTIME KEYBOARD_HACK ARGV0".split(" "),
  ..."TMOUT PWD OLDPWD CDPATH FPATH NULLCMD READNULLCMD".split(" "),
];

const secretOf = (own: Partial<EnvironmentSecretContent> = {}): EnvironmentSecretContent => ({
  environment: "prod",
  secret: "openai",
  hosts: ["api.example.com"],
  wildcard: false,
  header: DEFAULT_HEADER,
  prefix: DEFAULT_PREFIX,
  variable: "OPENAI_API_KEY",
  at: AT,
  ...own,
});
const commandOf = (own: Partial<EnvironmentCommandContent> = {}): EnvironmentCommandContent => ({
  environment: "prod",
  command: "report",
  program: "/opt/homebrew/bin/psql",
  args: ["--no-psqlrc", "--host=db.example.com", { prefix: "id=", kind: "number" }],
  variables: [
    { variable: "DB_USER", secret: "db-user" },
    { variable: "PGPASSWORD", secret: "openai" },
  ],
  at: AT,
  ...own,
});
const toTrack = (own: Partial<EnvironmentBindingContent> = {}): EnvironmentBindingContent => ({ kind: "track", target: "acme/app#1", environment: "prod", at: AT, ...own });
const toRepo = (own: Partial<EnvironmentBindingContent> = {}): EnvironmentBindingContent => ({ kind: "repo", target: "acme/app", environment: "prod", at: AT, ...own });

/** The stored signature over a challenge, made with `key`. */
const signedWith = (key: SoftAuthenticator, challenge: Uint8Array, origin?: string): OwnerSignature => ({
  credentialId: key.id,
  nonce: NONCE.toString("base64url"),
  assertion: key.sign({ challenge: Buffer.from(challenge).toString("base64url") }, origin === undefined ? {} : { origin }) as unknown as Record<string, unknown>,
});

/** Klyro's folders with the Mac's passkey registered. */
async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const mac = new SoftAuthenticator();
  const passkeys = new PasskeyStore(passkeyFile(paths.stateDir), ownerKeyFile(paths.stateDir));
  const register = (key: SoftAuthenticator) =>
    passkeys.save({ id: key.id, publicKey: key.publicKey, counter: 0, transports: ["internal"], registeredAt: AT });
  await register(mac);
  const make = () => new EnvironmentStore({ configDir: paths.configDir, passkeys: new PasskeyStore(passkeyFile(paths.stateDir)), clock: new FakeClock() });
  const store = make();
  const { file } = store;
  const signSecret = (entry: EnvironmentSecretContent, key = mac, origin?: string) => signedWith(key, environmentSecretChallenge(NONCE, entry), origin);
  const signCommand = (command: EnvironmentCommandContent, key = mac, origin?: string) => signedWith(key, environmentCommandChallenge(NONCE, command), origin);
  const signBinding = (binding: EnvironmentBindingContent, key = mac, origin?: string) => signedWith(key, environmentBindingChallenge(NONCE, binding), origin);
  const put = (own: Partial<EnvironmentSecretContent> = {}) => (async () => store.putSecret(secretOf(own), signSecret(secretOf(own)), await store.version()))();
  const putCommand = (own: Partial<EnvironmentCommandContent> = {}) => (async () => store.putCommand(commandOf(own), signCommand(commandOf(own)), await store.version()))();
  /** The broker commands the ticket gets, and why the others do not count. */
  const commands = async () => {
    const got = await store.forTicket(TRACK, REPO);
    if (got.kind !== "environment") throw new Error(got.kind);
    return { counts: got.commands.map((c) => c.command), refused: Object.fromEntries(got.refusedCommands.map((r) => [r.command, r.why])) };
  };
  const bind = (binding: EnvironmentBindingContent) => (async () => store.bind(binding, signBinding(binding), await store.version()))();
  const text = () => readFile(file, "utf8").catch(() => undefined);
  /** Changes the file by hand. */
  const edit = async (change: (json: any) => void) => {
    const json = JSON.parse((await text()) ?? '{"version":1,"environments":{},"tracks":{},"repos":{}}');
    change(json);
    await writeFile(file, JSON.stringify(json));
  };
  /** What the ticket gets, as short text: the secrets that count, and why the others do not. */
  const gets = async (track = TRACK, repo = REPO) => {
    const got = await store.forTicket(track, repo);
    if (got.kind !== "environment") return got;
    return { name: got.name, secrets: got.secrets.map((s) => s.secret), refused: Object.fromEntries(got.refused.map((r) => [r.secret, r.why])) };
  };
  /** Runs `klyro env` and gives what it printed, or its error. */
  const klyro = async (argv: readonly string[], own: Partial<ProgramDeps> = {}) => {
    let out = "";
    const program = buildProgram({
      env: {},
      paths,
      run: fakeRunner(() => undefined).run,
      out: (t) => void (out += t),
      err: () => {},
      fail: () => {},
      interactive: async () => 0,
      secretMachine: { stdin: process.stdin, platform: "darwin", home: paths.stateDir, tempRoots: [], programFolders: [] },
      ...own,
    });
    for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
    const error = await program.parseAsync(["node", "klyro", "env", ...argv]).then(
      () => undefined,
      (e: unknown) => (e as Error).message,
    );
    return { out, error };
  };
  return { paths, mac, passkeys, register, make, store, file, signSecret, signCommand, signBinding, put, putCommand, commands, bind, text, edit, gets, klyro };
}

/** An environment `prod` with `openai` and `other`, bound to the track. */
async function bound() {
  const w = await world();
  await w.store.create("prod");
  await w.put();
  await w.put({ secret: "other", variable: "OTHER_KEY" });
  await w.bind(toTrack());
  return w;
}

describe("what a ticket gets", () => {
  it("is the track's own environment, else its repo's, and none on purpose beats the repo's", async () => {
    const w = await world();
    expect(await w.gets()).toEqual({ kind: "none" });
    expect(await w.text()).toBeUndefined();
    for (const name of ["prod", "test"]) await w.store.create(name);
    await w.put();
    await w.put({ environment: "test", secret: "stripe" });
    await w.bind(toRepo({ environment: "test" }));
    expect(await w.gets()).toEqual({ name: "test", secrets: ["stripe"], refused: {} });
    expect(await w.gets(TRACK, "acme/other")).toEqual({ kind: "none" });
    await w.bind(toTrack());
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["openai"], refused: {} });
    await w.store.bindNone(TRACK);
    expect(await w.gets()).toEqual({ kind: "none", binding: { kind: "track", target: "acme/app#1" } });
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
  });

  it("gives each secret with everything the owner signed but the time", async () => {
    const w = await bound();
    const got = await w.store.forTicket(TRACK, REPO);
    expect(got).toMatchObject({ kind: "environment", name: "prod" });
    expect(got.kind === "environment" ? got.secrets[0] : undefined).toEqual({ secret: "openai", hosts: ["api.example.com"], wildcard: false, header: "Authorization", prefix: "Bearer", variable: "OPENAI_API_KEY" });
  });

  it("works for a Linear track", async () => {
    const w = await world();
    await w.store.create("prod");
    await w.bind(toTrack({ target: "linear:acme:acme/app:app-7" }));
    expect(await w.gets(parseTicketRef("linear:acme:Acme/App:APP-7"))).toEqual({ name: "prod", secrets: [], refused: {} });
  });
});

describe("an entry that is not what the owner signed", () => {
  const unverified = "the signature does not verify over this entry";
  it.each<[string, (json: any) => void]>([
    ["a host", (e) => (e.hosts = ["evil.example.com"])],
    ["one more host", (e) => e.hosts.push("b.example.com")],
    ["the header", (e) => (e.header = "X-Api-Key")],
    ["the prefix", (e) => (e.prefix = "")],
    ["the variable", (e) => (e.variable = "OPENAI_KEY")],
    ["the time", (e) => (e.at = "2026-12-10T12:00:01.000Z")],
    ["the time, to no time", (e) => (e.at = "")],
  ])("does not count after %s changed, and the others do", async (_what, change) => {
    const w = await bound();
    await w.edit((json) => change(json.environments.prod.secrets.openai));
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["other"], refused: { openai: unverified } });
  });

  it("does not count after its wildcard, its name or its environment changed", async () => {
    const w = await bound();
    await w.put({ secret: "wild", variable: "WILD", hosts: ["*.example.com"], wildcard: true });
    await w.edit((json) => (json.environments.prod.secrets.wild.wildcard = false));
    expect((await w.gets()) as object).toMatchObject({ secrets: ["openai", "other"], refused: { wild: expect.stringContaining("wildcard") } });
    await w.edit((json) => {
      const { secrets } = json.environments.prod;
      secrets.renamed = secrets.openai;
      delete secrets.openai;
      delete secrets.wild;
    });
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["other"], refused: { renamed: unverified } });
    await w.edit((json) => (json.environments.test = json.environments.prod));
    await w.bind(toTrack({ environment: "test" }));
    expect(await w.gets()).toEqual({ name: "test", secrets: [], refused: { renamed: unverified, other: unverified } });
  });

  it("does not count with no signature, a broken one, or one of another key or page", async () => {
    const w = await bound();
    const device = new SoftAuthenticator("https://mac.tail1234.ts.net:8443", "mac.tail1234.ts.net");
    const good = w.signSecret(secretOf());
    const cases: [unknown, string][] = [
      [undefined, "it is not signed"],
      [null, "the stored signature cannot be read"],
      ["", "the stored signature cannot be read"],
      [{}, "the stored signature cannot be read"],
      [{ ...good, more: 1 }, "the stored signature cannot be read"],
      [{ credentialId: "", nonce: "", assertion: {} }, "signed with another passkey than the registered one"],
      [{ ...good, assertion: {} }, unverified],
      [{ ...good, nonce: "" }, unverified],
      [{ ...good, nonce: `${good.nonce}=` }, "the stored nonce was changed"],
      [w.signSecret(secretOf(), new SoftAuthenticator()), "signed with another passkey than the registered one"],
      [w.signSecret(secretOf(), device), "signed with another passkey than the registered one"],
      [w.signSecret(secretOf(), w.mac, "https://mac.tail1234.ts.net"), "not signed on the localhost page"],
    ];
    for (const [signature, why] of cases) {
      await w.edit((json) => (json.environments.prod.secrets.openai.signature = signature));
      expect(await w.gets(), JSON.stringify(signature)).toEqual({ name: "prod", secrets: ["other"], refused: { openai: why } });
    }
  });

  it("counts for nothing once the passkey was replaced, removed or cannot be read", async () => {
    const w = await bound();
    const fresh = new SoftAuthenticator();
    await w.register(fresh);
    const binding = toTrack();
    await w.store.bind(binding, w.signBinding(binding, fresh), await w.store.version());
    const other = "signed with another passkey than the registered one";
    expect(await w.gets()).toEqual({ name: "prod", secrets: [], refused: { openai: other, other } });
    await w.passkeys.remove();
    expect(await w.gets()).toEqual({ kind: "refused", why: "the binding of track acme/app#1 does not count: no passkey is registered", binding: { kind: "track", target: "acme/app#1" }, environment: "prod" });
    expect((await w.store.show("prod")).entries.map((e) => e.why)).toEqual(["no passkey is registered", "no passkey is registered"]);
    await writeFile(passkeyFile(w.paths.stateDir), "{");
    expect((await w.store.show("prod")).entries.map((e) => e.why)).toEqual(["the Mac's passkey cannot be read", "the Mac's passkey cannot be read"]);
  });

  it("does not count when it breaks a rule, although it is signed", async () => {
    const w = await bound();
    const bad = secretOf({ hosts: ["api.github.com"] });
    const { environment: _e, secret: _s, ...stored } = bad;
    await w.edit((json) => (json.environments.prod.secrets.openai = { ...stored, signature: w.signSecret(bad) }));
    expect(await w.gets()).toMatchObject({ secrets: ["other"], refused: { openai: expect.stringContaining("code host or tracker") } });
  });

  it("with the variable of another counts only while the other does not, and neither counts when both verify", async () => {
    const w = await bound();
    const twin = secretOf({ secret: "twin" });
    const { environment: _e, secret: _s, ...stored } = twin;
    await w.edit((json) => (json.environments.prod.secrets.twin = stored));
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["openai", "other"], refused: { twin: "it is not signed" } });
    await w.edit((json) => (json.environments.prod.secrets.twin.signature = w.signSecret(twin)));
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["other"], refused: { openai: "the secret twin has the same variable", twin: "the secret openai has the same variable" } });
  });
});

/** `bound`, with the commands `report` and `other`. */
async function withCommands() {
  const w = await bound();
  await w.putCommand();
  await w.putCommand({ command: "other", args: [] });
  return w;
}

describe("a broker command", () => {
  const unverified = "the signature does not verify over this command";
  const both = { name: "prod", secrets: ["openai", "other"], refused: {} };

  it("is given with everything the owner signed but the time, also when no entry has its secret", async () => {
    const w = await withCommands();
    const { environment: _e, at: _at, ...report } = commandOf();
    expect(await w.store.forTicket(TRACK, REPO)).toMatchObject({ commands: [report, { ...report, command: "other", args: [] }], refusedCommands: [] });
    expect(await w.gets()).toEqual(both);
  });

  it.each<[string, (command: any) => void]>([
    ["the program", (c) => (c.program = "/opt/homebrew/bin/psql2")],
    ["a fixed argument", (c) => (c.args[1] = "--host=evil.example.com")],
    ["the order of two arguments", (c) => c.args.reverse()],
    ["one argument less", (c) => c.args.pop()],
    ["a prefix", (c) => (c.args[2].prefix = "--host=")],
    ["a kind", (c) => (c.args[2].kind = "word")],
    ["a place made a fixed text", (c) => (c.args[2] = "id=")],
    ["a variable", (c) => (c.variables[0].variable = "DB_NAME")],
    ["a secret", (c) => (c.variables[0].secret = "stripe")],
    ["the time", (c) => (c.at = "2026-12-10T12:00:01.000Z")],
  ])("does not count after %s changed, and the others and the secrets do", async (_what, change) => {
    const w = await withCommands();
    await w.edit((json) => change(json.environments.prod.commands.report));
    expect(await w.commands()).toEqual({ counts: ["other"], refused: { report: unverified } });
    expect(await w.gets()).toEqual(both);
  });

  it("does not count after its name or its environment changed", async () => {
    const w = await withCommands();
    await w.edit((json) => {
      const { commands } = json.environments.prod;
      commands.renamed = commands.report;
      delete commands.report;
    });
    expect(await w.commands()).toEqual({ counts: ["other"], refused: { renamed: unverified } });
    await w.edit((json) => (json.environments.test = json.environments.prod));
    await w.bind(toTrack({ environment: "test" }));
    expect(await w.commands()).toEqual({ counts: [], refused: { renamed: unverified, other: unverified } });
  });

  it("does not count with no signature, or one of another key or page", async () => {
    const w = await withCommands();
    const cases: [unknown, string][] = [
      [undefined, "it is not signed"],
      [{}, "the stored signature cannot be read"],
      [w.signCommand(commandOf(), new SoftAuthenticator()), "signed with another passkey than the registered one"],
      [w.signCommand(commandOf(), w.mac, "https://mac.tail1234.ts.net"), "not signed on the localhost page"],
    ];
    for (const [signature, why] of cases) {
      await w.edit((json) => (json.environments.prod.commands.report.signature = signature));
      expect(await w.commands(), why).toEqual({ counts: ["other"], refused: { report: why } });
      expect(await w.gets()).toEqual(both);
    }
  });

  it("does not count when it breaks a rule, although it is signed", async () => {
    const w = await withCommands();
    const bad: [Partial<EnvironmentCommandContent>, string][] = [
      [{ args: [{ prefix: "", kind: "text" }] }, "a place is one of the kinds number, word, date, uuid"],
      [{ args: [{ prefix: "", kind: "constructor" }] }, "a place is one of the kinds number, word, date, uuid"],
      [{ program: "/bin/bash" }, "that program is a shell"],
      [{ variables: [...commandOf().variables].reverse() }, "a command's variables are sorted"],
    ];
    for (const [own, why] of bad) {
      const { environment: _e, command: _c, ...stored } = commandOf(own);
      await w.edit((json) => (json.environments.prod.commands.report = { ...stored, signature: w.signCommand(commandOf(own)) }));
      expect(await w.commands(), why).toEqual({ counts: ["other"], refused: { report: expect.stringContaining(why) } });
      expect(await w.gets()).toEqual(both);
      const before = await w.text();
      await expect(w.putCommand(own)).rejects.toThrow(why);
      expect(await w.text()).toBe(before);
    }
  });

  it("is written only with the owner's signature over exactly it, for the version the owner saw", async () => {
    const w = await withCommands();
    const changed = commandOf({ args: ["-c", "select 1"] });
    const seen = await w.store.version();
    const before = await w.text();
    for (const signature of [undefined, {}, w.signCommand(commandOf()), w.signCommand(changed, new SoftAuthenticator())]) await expect(w.store.putCommand(changed, signature as never, seen)).rejects.toThrow("nothing was changed");
    await expect(w.putCommand({ environment: "gone" })).rejects.toThrow("no environment is named gone");
    await expect(w.putCommand({ command: "Bad" })).rejects.toThrow("a command's name is");
    expect(await w.text()).toBe(before);
    await w.store.create("test");
    const after = await w.text();
    await expect(w.store.putCommand(changed, w.signCommand(changed), seen)).rejects.toThrow(SignatureError);
    expect(await w.text()).toBe(after);
    await w.store.putCommand(changed, w.signCommand(changed), await w.store.version());
    expect((await w.commands()).counts).toEqual(["report", "other"]);
  });

  it("stays as it was when a secret changes, and goes without a signature", async () => {
    const w = await withCommands();
    const commands = async () => JSON.parse((await w.text()) ?? "").environments.prod.commands;
    const before = await commands();
    await w.put({ hosts: ["new.example.com"] });
    expect(await w.store.removeSecret("prod", "openai")).toEqual(["report", "other"]);
    expect(await w.store.removeSecret("prod", "other")).toEqual([]);
    expect(await commands()).toEqual(before);
    expect(await w.commands()).toEqual({ counts: ["report", "other"], refused: {} });
    const text = await w.text();
    await expect(w.store.removeCommand("prod", "gone")).rejects.toThrow("prod has no command named gone");
    await expect(w.store.removeCommand("prod", "constructor")).rejects.toThrow("prod has no command named constructor");
    await expect(w.store.removeCommand("gone", "report")).rejects.toThrow("no environment is named gone");
    await expect(w.store.removeCommand("prod", "Bad")).rejects.toThrow("a command's name is");
    expect(await w.text()).toBe(text);
    await w.store.removeCommand("prod", "report");
    expect(await w.commands()).toEqual({ counts: ["other"], refused: {} });
    await w.store.removeCommand("prod", "other");
    expect(await commands()).toBeUndefined();
  });

  it("leaves a file without any in its form", async () => {
    const w = await bound();
    await w.put({ secret: "third", variable: "THIRD" });
    await w.store.removeSecret("prod", "third");
    expect(await w.text()).not.toContain("commands");
    expect(await w.commands()).toEqual({ counts: [], refused: {} });
  });

  it("is refused as the 21st, and a file with 21 is refused whole", async () => {
    const w = await bound();
    const { environment: _e, command: _c, ...stored } = commandOf();
    const fill = (n: number) => w.edit((json) => (json.environments.prod.commands = Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, stored]))));
    await fill(19);
    await w.putCommand();
    const before = await w.text();
    await expect(w.putCommand({ command: "more" })).rejects.toThrow("prod has 20 commands");
    expect(await w.text()).toBe(before);
    // One that is there can still be replaced.
    await w.putCommand({ args: [] });
    await fill(21);
    await expect(w.store.show("prod")).rejects.toThrow("is not a file Klyro wrote");
  });
});

describe("a binding that is not what the owner signed", () => {
  it("is refused, and never gives the repo's environment", async () => {
    const w = await bound();
    await w.store.create("test");
    await w.bind(toRepo({ environment: "test" }));
    const start = await w.text();
    const unverified = "the binding of track acme/app#1 does not count: the signature does not verify over this binding";
    const cases: [(json: any) => void, string][] = [
      [(j) => (j.tracks["acme/app#1"].environment = "test"), unverified],
      [(j) => (j.tracks["acme/app#1"].at = "2026-12-10T12:00:01.000Z"), unverified],
      [(j) => delete j.tracks["acme/app#1"].signature, "the binding of track acme/app#1 does not count: it is not signed"],
      [(j) => (j.tracks["acme/app#1"].signature = w.signBinding(toTrack({ target: "acme/app#2" }))), unverified],
      [(j) => (j.tracks["acme/app#1"].signature = w.signBinding(toTrack({ kind: "repo" }))), unverified],
      [(j) => delete j.environments.prod, "the binding of track acme/app#1 does not count: no environment is named prod"],
    ];
    for (const [change, why] of cases) {
      await writeFile(w.file, start ?? "");
      await w.edit(change);
      expect(await w.gets(), change.toString()).toEqual({ kind: "refused", why, binding: { kind: "track", target: "acme/app#1" }, environment: expect.any(String) });
    }
    await writeFile(w.file, start ?? "");
    await w.edit((j) => {
      j.tracks = {};
      j.repos["acme/app"].environment = "prod";
    });
    expect(await w.gets()).toEqual({ kind: "refused", why: "the binding of repo acme/app does not count: the signature does not verify over this binding", binding: { kind: "repo", target: "acme/app" }, environment: expect.any(String) });
  });
});

describe("a signature for one thing", () => {
  it("does not verify as another", async () => {
    const w = await bound();
    const entry = secretOf();
    const approval = { draft: "dr-00000000", revision: 1, hash: "0".repeat(64), at: AT };
    const fact = { id: "M-000000", text: "a fact" };
    const ruling = { repo: "acme/app", ...fact, at: AT };
    const signatures = {
      secret: w.signSecret(entry),
      command: w.signCommand(commandOf()),
      binding: w.signBinding(toTrack()),
      unbinding: signedWith(w.mac, environmentUnbindingChallenge(NONCE, { track: "acme/app#1", environment: "prod", at: AT })),
      approval: signedWith(w.mac, draftApprovalChallenge(NONCE, approval)),
      ruling: signedWith(w.mac, rulingChallenge(NONCE, ruling)),
    };
    const keys = await rulingKeys(w.paths.stateDir);
    for (const [kind, signature] of Object.entries(signatures)) {
      const [env, binding] = [await w.store.putSecret(entry, signature, await w.store.version()).then(() => "signed", () => "refused"), await w.store.bind(toTrack(), signature, await w.store.version()).then(() => "signed", () => "refused")];
      const command = await w.store.putCommand(commandOf(), signature, await w.store.version()).then(() => "signed", () => "refused");
      const unbinding = (await checkSignedEnvironmentUnbinding({ track: "acme/app#1", environment: "prod", at: AT, signature }, w.passkeys)).state;
      const draft = (await checkSignedApproval({ ...approval, signature }, w.passkeys)).state;
      const rule = (await checkSignedRuling("acme/app", { ...fact, ruling: { at: AT, ...signature } }, keys)).state;
      expect({ env, command, binding, unbinding, draft, rule }, kind).toEqual({
        env: kind === "secret" ? "signed" : "refused",
        command: kind === "command" ? "signed" : "refused",
        binding: kind === "binding" ? "signed" : "refused",
        unbinding: kind === "unbinding" ? "signed" : "invalid",
        draft: kind === "approval" ? "signed" : "invalid",
        rule: kind === "ruling" ? "signed" : "invalid",
      });
    }
  });
});

describe("storing", () => {
  it("writes nothing without the owner's signature over exactly that", async () => {
    const w = await bound();
    const before = await w.text();
    const [entry, binding] = [secretOf({ hosts: ["new.example.com"] }), toRepo()];
    for (const signature of [undefined, {}, w.signSecret(secretOf()), w.signSecret(entry, new SoftAuthenticator())]) await expect(w.store.putSecret(entry, signature as never, await w.store.version())).rejects.toThrow("nothing was changed");
    for (const signature of [undefined, {}, w.signBinding(toTrack()), w.signBinding(binding, new SoftAuthenticator())]) await expect(w.store.bind(binding, signature as never, await w.store.version())).rejects.toThrow("nothing was changed");
    expect(await w.text()).toBe(before);
  });

  it("refuses what breaks a rule, an environment that does not exist and a variable that is taken", async () => {
    const w = await bound();
    const before = await w.text();
    await expect(w.put({ hosts: ["localhost"] })).rejects.toThrow("a host is an exact name");
    await expect(w.put({ secret: "Bad" })).rejects.toThrow("a secret's name is");
    await expect(w.put({ environment: "none" })).rejects.toThrow("no environment is named none");
    await expect(w.put({ secret: "third" })).rejects.toThrow("the secret openai of prod has the variable OPENAI_API_KEY already");
    await expect(w.bind(toTrack({ environment: "none" }))).rejects.toThrow("no environment is named none");
    await expect(w.bind(toTrack({ target: "Acme/App#1" }))).rejects.toThrow("not a track as Klyro writes one");
    await expect(w.bind(toRepo({ target: "acme/app#1" }))).rejects.toThrow("not a repo as Klyro writes one");
    expect(await w.text()).toBe(before);
    await w.put({ hosts: ["new.example.com"] });
    expect(await w.gets()).toEqual({ name: "prod", secrets: ["openai", "other"], refused: {} });
  });

  it("removes and unbinds without a signature, but never so that a track gets more", async () => {
    const w = await bound();
    await w.bind(toRepo());
    const before = await w.text();
    await expect(w.store.removeEnvironment("prod")).rejects.toThrow("prod is bound to track acme/app#1, repo acme/app; unbind it there first");
    await expect(w.store.unbind({ kind: "track", target: "acme/app#1" })).rejects.toThrow("`klyro env bind acme/app#1 --none`");
    await expect(w.store.create("prod")).rejects.toThrow("an environment named prod already");
    await expect(w.store.removeEnvironment("gone")).rejects.toThrow("no environment is named gone");
    await expect(w.store.removeSecret("gone", "openai")).rejects.toThrow("no environment is named gone");
    await expect(w.store.removeSecret("prod", "gone")).rejects.toThrow("prod has no secret named gone");
    await expect(w.store.unbind({ kind: "track", target: "acme/app#9" })).rejects.toThrow("track acme/app#9 is not bound");
    await expect(w.store.unbind({ kind: "repo", target: "acme/other" })).rejects.toThrow("repo acme/other is not bound");
    expect(await w.text()).toBe(before);
    await w.store.bindNone(TRACK);
    expect(await w.gets()).toEqual({ kind: "none", binding: { kind: "track", target: "acme/app#1" } });
    await expect(w.store.unbind({ kind: "track", target: "acme/app#1" })).rejects.toThrow("needs your passkey");
    await w.store.unbind({ kind: "repo", target: "acme/app" });
    await w.store.unbind({ kind: "track", target: "acme/app#1" });
    await w.store.removeSecret("prod", "openai");
    expect((await w.store.show("prod")).entries.map((e) => e.secret)).toEqual(["other"]);
    await w.store.removeEnvironment("prod");
    await w.store.create("prod");
    expect(await w.store.show("prod")).toEqual({ entries: [], commands: [], bindings: [] });
  });

  it("takes `constructor` as a name like any other", async () => {
    const w = await world();
    await expect(w.store.show("constructor")).rejects.toThrow("no environment is named constructor");
    await expect(w.put({ environment: "constructor" })).rejects.toThrow("no environment is named constructor");
    await expect(w.store.removeEnvironment("constructor")).rejects.toThrow("no environment is named constructor");
    await w.store.create("constructor");
    await expect(w.store.removeSecret("constructor", "constructor")).rejects.toThrow("has no secret named constructor");
    await w.put({ environment: "constructor", secret: "constructor" });
    await w.bind(toTrack({ environment: "constructor" }));
    expect(await w.gets()).toEqual({ name: "constructor", secrets: ["constructor"], refused: {} });
    await w.store.removeSecret("constructor", "constructor");
    expect(await w.gets()).toEqual({ name: "constructor", secrets: [], refused: {} });
  });

  it("refuses the 51st environment, the 51st secret and a file over 1 MiB", async () => {
    const w = await world();
    const { environment: _e, secret: _s, ...stored } = secretOf();
    await w.edit((json) => {
      for (let i = 0; i < 50; i++) json.environments[`e${i}`] = { secrets: {} };
      for (let i = 0; i < 50; i++) json.environments.e0.secrets[`s${i}`] = { ...stored, variable: `V${i}` };
    });
    const before = await w.text();
    await expect(w.store.create("more")).rejects.toThrow("there are 50 environments");
    await expect(w.put({ environment: "e0", secret: "more" })).rejects.toThrow("e0 has 50 secrets");
    expect(await w.text()).toBe(before);
    // One that is there can still be replaced.
    await w.put({ environment: "e0", secret: "s7", variable: "V7" });
    await w.edit((json) => (json.environments.e1.secrets.big = { ...stored, signature: "x".repeat(1024 * 1024 - 60_000) }));
    const full = await w.text();
    await w.edit((json) => (json.environments.e1.secrets.big.signature += "x".repeat(1024 * 1024 - 100 - (full?.length ?? 0))));
    const big = await w.text();
    await expect(w.store.bindNone(TRACK)).rejects.toThrow("would be over 1 MiB");
    expect(await w.text()).toBe(big);
  });

  it("keeps two changes made at the same time", async () => {
    const w = await world();
    await Promise.all([w.make().create("one"), w.make().create("two")]);
    expect((await w.store.list()).environments.map((e) => e.name).sort()).toEqual(["one", "two"]);
  });
});

describe("a change signed for one version of the file", () => {
  it("is refused under the lock once the file has another", async () => {
    const w = await bound();
    await w.bind(toRepo());
    const seen = await w.store.version();
    await w.store.create("test");
    const before = await w.text();
    const [entry, binding, unbinding] = [secretOf({ hosts: ["b.example.com"] }), toTrack({ target: "acme/app#2" }), { track: "acme/app#1", environment: "prod", at: AT }];
    const changes = [
      (version: string) => w.store.putSecret(entry, w.signSecret(entry), version),
      (version: string) => w.store.bind(binding, w.signBinding(binding), version),
      (version: string) => w.store.unbindSigned(unbinding, signedWith(w.mac, environmentUnbindingChallenge(NONCE, unbinding)), version),
    ];
    for (const change of changes) await expect(change(seen)).rejects.toThrow(SignatureError);
    expect(await w.text()).toBe(before);
    for (const change of changes) await change(await w.store.version());
    expect(await w.text()).not.toBe(before);
  });

  it("removes a track's binding only with the Mac's signature over exactly what stands", async () => {
    const w = await bound();
    await w.bind(toRepo());
    const sign = (own: object = {}, key = w.mac) => signedWith(key, environmentUnbindingChallenge(NONCE, { track: "acme/app#1", environment: "prod", at: AT, ...own }));
    const unbind = async (signature: OwnerSignature, environment: string | null = "prod") => w.store.unbindSigned({ track: "acme/app#1", environment, at: AT }, signature, await w.store.version());
    const before = await w.text();
    for (const own of [{ track: "acme/app#2" }, { environment: "test" }, { environment: null }, { at: "2026-12-10T12:00:01.000Z" }]) await expect(unbind(sign(own)), JSON.stringify(own)).rejects.toThrow("does not verify over this removal");
    await expect(unbind(sign({}, new SoftAuthenticator()))).rejects.toThrow("another passkey");
    await expect(unbind(w.signBinding(toTrack()))).rejects.toThrow("does not verify");
    await expect(unbind(sign({ environment: null }), null)).rejects.toThrow("bound to something else");
    expect(await w.text()).toBe(before);
    await w.store.bindNone(TRACK);
    await expect(unbind(sign())).rejects.toThrow("bound to something else");
    await unbind(sign({ environment: null }), null);
    expect(await w.gets()).toMatchObject({ name: "prod" });
    await expect(unbind(sign())).rejects.toThrow("is not bound");
  });
});

describe("a file Klyro did not write", () => {
  const empty = { version: 1, environments: {}, tracks: {}, repos: {} };
  const json = (own: object) => JSON.stringify({ ...empty, ...own });
  it.each<[string, string]>([
    ["is broken", `{"${MARKER}`],
    ["has an unknown field", json({ [MARKER]: 1 })],
    ["has an unknown field in an environment", json({ environments: { prod: { secrets: {}, [MARKER]: 1 } } })],
    ["has an unknown field in a command", json({ environments: { prod: { secrets: {}, commands: { report: { program: "/x", args: [], variables: [], at: AT, [MARKER]: 1 } } } } })],
    ["names a command as no name is", json({ environments: { prod: { secrets: {}, commands: { [MARKER]: { program: "/x", args: [], variables: [], at: AT } } } } })],
    ["has another version", json({ version: 2, environments: {} })],
    ["has a prototype for an environment", `{"version":1,"environments":{"__proto__":{"secrets":{}}},"tracks":{},"repos":{}}`],
    ["names an environment as no name is", json({ environments: { [MARKER]: { secrets: {} } } })],
    ["spells a track another way", json({ tracks: { "Owner/Repo#1": { environment: null } } })],
    ["spells a track's number another way", json({ tracks: { "owner/repo#01": { environment: null } } })],
    ["spells a repo another way", json({ repos: { "Owner/Repo": { environment: "prod", at: AT } } })],
    ["binds a repo to none", json({ repos: { "owner/repo": { environment: null } } })],
    ["has 51 environments", json({ environments: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`e${i}`, { secrets: {} }])) })],
    ["is over 1 MiB", json({}) + " ".repeat(1024 * 1024)],
  ])("is refused and left alone when it %s", async (_what, text) => {
    const w = await world();
    await writeFile(w.file, text);
    const { store } = w;
    const errors = await Promise.all(
      [
        () => store.forTicket(TRACK, REPO),
        () => store.list(),
        () => store.show("prod"),
        () => store.create("prod"),
        () => w.put(),
        () => w.bind(toTrack()),
        () => store.bindNone(TRACK),
        () => store.unbind(toTrack()),
        () => store.removeSecret("prod", "openai"),
        () => w.putCommand(),
        () => store.removeCommand("prod", "report"),
        () => store.removeEnvironment("prod"),
      ].map((call) => call().then(() => "no error", (e: Error) => e.message)),
    );
    for (const argv of [["list"], ["show", "prod"], ["create", "prod"], ["rm", "prod"], ["rm", "prod", "openai"], ["rm", "prod", "--command", "report"], ["bind", "acme/app#1", "--none"], ["unbind", "acme/app"]]) {
      const { out, error } = await w.klyro(argv);
      expect(out).toBe("");
      errors.push(error ?? "no error");
    }
    for (const error of errors) {
      expect(error).toContain(w.file);
      expect(error).toContain("nothing was changed");
      expect(error).not.toContain(MARKER);
    }
    expect(await w.text()).toBe(text);
  });

  it("is refused when it cannot be read", async () => {
    const w = await world();
    await mkdir(w.file);
    await expect(w.store.list()).rejects.toThrow(`${w.file} cannot be read (EISDIR)`);
  });
});

describe("the rules", () => {
  const problem = (own: Partial<EnvironmentSecretContent>) => entryProblem(secretOf(own));

  it("on hosts", () => {
    const refused = ["github.com", "api.github.com", "*.github.com", "githubusercontent.com", "raw.githubusercontent.com", "*.githubusercontent.com", "linear.app", "api.linear.app", "*.linear.app", "*.com", "*.org"];
    refused.push("localhost", "a.localhost", "mac.local", "metadata.google.internal", "10.0.0.1", "0x7f.1", "1.0x7f", "[::1]", "example", "example.com:443", "example.com.", "*", "*.*.example.com", "a.*.com", "-a.example.com", "a_b.example.com", "https://example.com", "a b.example.com", "example.com\n", "", `${"a".repeat(64)}.com`, `${"a.".repeat(126)}com`);
    for (const host of refused) expect(problem({ hosts: [host], wildcard: host.startsWith("*.") }), host).toBeDefined();
    expect(problem({ hosts: ["*.example.com"] })).toContain("wildcard: true");
    expect(problem({ wildcard: true })).toContain("only with a wildcard");
    for (const host of ["api.example.com", "notgithub.com", "github.com.example.com", "xn--bcher-kva.example", "a.xn--p1ai"]) expect(problem({ hosts: [host] }), host).toBeUndefined();
    expect(problem({ hosts: ["*.example.com"], wildcard: true })).toBeUndefined();
    expect(problem({ hosts: ["*.example.com", "api.example.org"], wildcard: true })).toBeUndefined();
  });

  it("on how hosts are written", () => {
    expect(problem({ hosts: [] })).toContain("1 to 20 hosts");
    const many = (n: number) => normalHosts(Array.from({ length: n }, (_, i) => `h${i}.example.com`));
    expect(problem({ hosts: many(20) })).toBeUndefined();
    expect(problem({ hosts: many(21) })).toContain("1 to 20 hosts");
    for (const hosts of [["API.example.com"], ["b.example.com", "a.example.com"], ["a.example.com", "a.example.com"]]) {
      expect(problem({ hosts })).toContain("in lower case, sorted and without repeats");
      expect(problem({ hosts: normalHosts(hosts) })).toBeUndefined();
    }
  });

  it("on headers", () => {
    for (const header of ["host", "Content-Length", "transfer-encoding", "Connection", "Keep-Alive", "TE", "Trailer", "Upgrade", "Expect", "Proxy-Authorization", "proxy-x", "X Y", "X:", "", "X\r\nY", "a".repeat(65)]) expect(problem({ header }), header).toBeDefined();
    for (const header of ["X-Api-Key", "Authorization", "authorization", "Hosts", "a".repeat(64)]) expect(problem({ header }), header).toBeUndefined();
  });

  it("on prefixes", () => {
    for (const prefix of ["Bearer ", " Bearer", " ", "Bearer\n", "a\nb", "é", "a".repeat(33)]) expect(problem({ prefix }), prefix).toBeDefined();
    for (const prefix of ["", "x", "Bearer", "Token token=", "a".repeat(32)]) expect(problem({ prefix }), prefix).toBeUndefined();
  });

  it("on variables", () => {
    const names = ["PATH", "HOME", "SHELL", "ENV", "IFS", "TMPDIR", "ZDOTDIR", "PROMPT_COMMAND", "PS4", "MAKEFLAGS", "OPENSSL_CONF", "REQUESTS_CA_BUNDLE", "AWS_CA_BUNDLE", "DENO_CERT", "EDITOR", "VISUAL", "PAGER", "BROWSER", "BASH_ENV", "SANDBOX_RUNTIME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY"];
    const starts = "KLYRO_ GIT_ GH_ GITHUB_ LINEAR_ CLAUDE_ ANTHROPIC_ CODEX_ LD_ DYLD_ NODE_ NPM_ PYTHON RUBY PERL JAVA_ BASH_ ZSH_ XDG_ SSH_ SSL_ CURL_ SOPS_ DOCKER_ CLOUDSDK_ CARGO_ RUSTC_ PIP_ UV_ YARN_ PNPM_ NIX_".split(" ");
    for (const variable of [...names, ...starts.map((start) => `${start}X`), "NODE_OPTIONS", "PYTHONPATH", "openai", "1A", "_A", "A-B", "A\n", "", "A".repeat(65)]) expect(problem({ variable }), variable).toBeDefined();
    for (const variable of ["OPENAI_API_KEY", "A", "PATHS", "MY_PATH", "A".repeat(64)]) expect(problem({ variable }), variable).toBeUndefined();
  });

  it("on the names a shell keeps for itself or that change how it runs commands, which SPEC.md lists", async () => {
    const spec = unwrap(await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8")).split("\n").find((line) => line.startsWith("- **Variables a secret cannot name,**")) ?? "";
    for (const variable of SHELL_NAMES) {
      expect(problem({ variable }), variable).toBeDefined();
      expect(commandProblem({ ...commandOf(), variables: [{ variable, secret: "db" }] }), variable).toContain("variable");
      expect(spec, variable).toContain(`\`${variable}\``);
    }
  });

  for (const [shell, noFiles] of [["bash", ["--noprofile", "--norc"]], ["zsh", ["-f"]]] as const) {
    const run = (text: string) => spawnSync(shell, [...noFiles, "-c", text], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    const missing = run(":").error !== undefined;
    it.skipIf(missing)(`on every name that ${shell} takes no placeholder under${missing ? ` (skipped: no ${shell} on this machine)` : ""}`, () => {
      const own = [...run("set").stdout.matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1] ?? "");
      expect(own).toContain("PPID");
      const placeholder = placeholderOf("x");
      // By its path: under PATH itself the shell would find no program.
      const taken = (variable: string): boolean => {
        const ran = run(`export ${variable}=${singleQuoted(placeholder)}\n/usr/bin/env`);
        return ran.status === 0 && ran.stderr === "" && ran.stdout.split("\n").includes(`${variable}=${placeholder}`);
      };
      expect(taken("OPENAI_API_KEY")).toBe(true);
      const refused = [...new Set([...SHELL_NAMES, ...own])].filter((variable) => !taken(variable));
      expect(refused).toContain("UID");
      expect(refused.filter((variable) => problem({ variable }) === undefined)).toEqual([]);
    });
  }

  it.each(CERTIFICATE_VARIABLES)("on %s, which makes a session's tools trust its certificate", (variable) => {
    expect(problem({ variable })).toBeDefined();
  });
});

describe("the rules on a broker command", () => {
  const problem = (own: Partial<EnvironmentCommandContent>) => commandProblem(commandOf(own));
  const programs = (names: readonly string[]) => names.map((name) => `/opt/x/${name}`);

  it("on the program's path", () => {
    const long = (n: number) => `/${"a".repeat(n - 1)}`;
    for (const program of ["/opt/homebrew/bin/psql", "/usr/bin/sqlite3", "/opt/x/redis-cli", "/opt/x/go-migrate", "/opt/x/with space", long(1000)]) expect(problem({ program }), program).toBeUndefined();
    for (const program of ["", "psql", "./psql", "~/psql", "/", "//", "/opt/x/../psql", "/opt/./psql", "/opt//psql", "/opt/psql/", "/opt/psql\n", "/opt/ps\u0000ql", "/opt/ps\u007fql", "/opt/ps\u009fql", long(1001)]) expect(problem({ program }), JSON.stringify(program)).toContain("a program is its full path");
  });

  it("on shells, interpreters and programs that start others or send anywhere", () => {
    const names = `
      sh bash rbash dash zsh ksh mksh yash fish csh tcsh ash busybox nu elvish xonsh pwsh powershell
      node nodejs deno bun tsx ts-node python pythonw ipython pypy ruby irb jruby perl php lua luajit osascript tclsh wish expect r rscript java jshell groovy scala julia ghci elixir iex erl escript awk gawk mawk nawk swift dotnet guile racket sbcl
      env command xargs find parallel nohup setsid nice ionice taskset flock time timeout stdbuf script watch caffeinate arch sudo doas su runuser pkexec chroot nsenter unshare systemd-run sandbox-exec launchctl open screen tmux strace gdb lldb vi vim nvim emacs docker podman nerdctl kubectl make gmake cmake ninja just rake mvn gradle brew nix npm npx pnpm pnpx yarn corepack bunx pip pipx uv uvx poetry gem bundle cargo go git gh
      curl wget ssh scp sftp rsync nc ncat netcat socat telnet openssl
      klyro claude codex opencode`.trim().split(/\s+/);
    expect(names).toHaveLength(147);
    for (const name of names) for (const written of [name, name.toUpperCase(), `${name}3.3`, `${name}-22`, `${name}.1`]) expect(problem({ program: `/opt/x/${written}` }), written).toContain("that program is a shell");
    for (const program of ["/usr/local/bin/python3.12", ...programs(["python3.13t", "python3-intel64", "php-cgi", "bash-static", "bash5", "node-22", "ruby3.3"])]) expect(problem({ program }), program).toContain("that program is a shell");
    for (const program of programs(["go-migrate", "gitea", "shfmt", "nodemon", "pythonic", "make-report", "report2"])) expect(problem({ program }), program).toBeUndefined();
  });

  it("on arguments and places", () => {
    const place = { prefix: "", kind: "word" };
    const many = <T>(n: number, one: T): T[] => Array.from({ length: n }, () => one);
    for (const args of [[], many(32, "a"), [...many(24, "a"), ...many(8, place)], ["", "a b", "é", "x".repeat(1000)], [{ prefix: "x".repeat(200), kind: "date" }], PLACE_KINDS.map((kind) => ({ prefix: "", kind }))]) expect(problem({ args })).toBeUndefined();
    expect(problem({ args: many(33, "a") })).toContain("at most 32 arguments");
    expect(problem({ args: many(9, place) })).toContain("at most 8 places");
    for (const arg of ["x".repeat(1001), "a\nb", "\u0000", "\u001f", "\u007f", "\u009f"]) expect(problem({ args: [arg] }), JSON.stringify(arg)).toContain("a fixed argument is");
    for (const prefix of ["x".repeat(201), "a\nb", "\u009f"]) expect(problem({ args: [{ prefix, kind: "word" }] }), JSON.stringify(prefix)).toContain("the text before a place is");
    for (const kind of ["text", "", "Number", "constructor", "toString", "__proto__"]) expect(problem({ args: [{ prefix: "", kind }] }), kind).toContain("a place is one of the kinds");
  });

  it("on variables", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ variable: `V${i}`, secret: "db" }));
    for (const variables of [many(1), many(10)]) expect(problem({ variables })).toBeUndefined();
    for (const variables of [many(0), many(11)]) expect(problem({ variables })).toContain("1 to 10 variables");
    for (const variable of ["PATH", "NODE_OPTIONS", "lower", ""]) expect(problem({ variables: [{ variable, secret: "db" }] }), variable).toContain("variable");
    for (const secret of ["Bad", "", "a b"]) expect(problem({ variables: [{ variable: "A", secret }] }), secret).toContain("a secret's name is");
    expect(problem({ variables: [...many(1), ...many(1)] })).toContain("each variable once");
    expect(problem({ variables: many(2).reverse() })).toContain("are sorted");
    // Code units: `A_` comes after `AB`, and `A1` before both.
    expect(problem({ variables: ["A1", "AB", "A_"].map((variable) => ({ variable, secret: "db" })) })).toBeUndefined();
  });

  it("on what a worker gives for a place", () => {
    const uuid = "0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f";
    const good: Record<string, string[]> = { number: ["0", "42", "9".repeat(18)], word: ["Report_1", "a", "a".repeat(64)], date: ["2028-02-29", "2027-12-31"], uuid: [uuid, uuid.toUpperCase()] };
    const bad: Record<string, string[]> = {
      number: ["01", "9".repeat(19), "+1", "1e3", "٣"],
      word: ["_x", "0x7f000001", "a".repeat(65), "é", "a-b"],
      date: ["2027-02-29", "2028-13-01", "2028-00-10", "2028-01-00", "2028-1-1", "2028-02-290"],
      uuid: [uuid.replaceAll("-", ""), `${uuid}0`, `{${uuid}}`, uuid.replace("a", "g")],
    };
    expect(Object.keys(good)).toEqual(PLACE_KINDS);
    for (const kind of PLACE_KINDS) {
      for (const text of good[kind] ?? []) {
        expect(placeProblem(kind, text), `${kind} ${text}`).toBeUndefined();
        expect(placeProblem(kind, `${text}\n`), `${kind} ${text} and a newline`).toBeDefined();
      }
      for (const text of [...(bad[kind] ?? []), "", "-1", "--help", "a.b", "/etc/passwd", "a=b", "a b", "user@host", "http://x"]) expect(placeProblem(kind, text), `${kind} ${text}`).toBeDefined();
    }
    for (const kind of ["text", "constructor", MARKER]) expect(placeProblem(kind, MARKER)).toBe("a place is one of the kinds number, word, date, uuid");
    for (const kind of PLACE_KINDS) expect(placeProblem(kind, `${MARKER}!`)).not.toContain(MARKER);
  });
});

describe("klyro env", () => {
  it("lists and changes what needs no signature", async () => {
    const w = await world();
    expect(await w.klyro(["list"])).toEqual({ out: "There are no environments.\nNothing is bound.\n", error: undefined });
    expect((await w.klyro(["create", "prod"])).out).toBe("Made the environment prod.\n");
    expect((await w.klyro(["show", "prod"])).out).toBe("prod:\n  no secrets\nNothing is bound.\n");
    await w.put();
    await w.bind(toRepo());
    await w.bind(toTrack({ target: "acme/app#2" }));
    await w.edit((json) => (json.tracks["acme/app#2"].at = "x"));
    expect((await w.klyro(["bind", "https://github.com/Acme/App/issues/1", "--none"])).out).toBe("The workers of track acme/app#1 get no environment.\n");
    const why = "does not count: the signature does not verify over this binding";
    expect((await w.klyro(["list"])).out).toBe(`Environments:\n  prod  1 secret\nBindings:\n  track acme/app#2  prod  ${why}\n  track acme/app#1  none on purpose\n  repo acme/app  prod  signed\n`);
    expect((await w.klyro(["show", "prod"])).out).toContain(`Bindings:\n  track acme/app#2  prod  ${why}\n  repo acme/app  prod  signed\n`);
    expect((await w.klyro(["unbind", "Acme/App"])).out).toBe("Removed the binding of repo acme/app.\n");
    expect((await w.klyro(["unbind", "Acme/App#2"])).out).toBe("Removed the binding of track acme/app#2.\n");
    expect((await w.klyro(["rm", "prod", "openai"])).out).toBe("Removed openai from prod.\n");
    expect((await w.klyro(["rm", "prod"])).out).toBe("Removed the environment prod.\n");
    expect((await w.klyro(["show", "prod"])).error).toContain("no environment is named prod");
  });

  it("shows each secret, why one does not count and whether its value is stored, and escapes the file's text", async () => {
    const w = await bound();
    await w.edit((json) => {
      json.environments.prod.secrets.other.header = "X\u001b[2J\nY";
      json.environments.prod.secrets.other.prefix = "";
    });
    const enc = "ENC[x]";
    const sops = { age: [{ recipient: `age1${"q".repeat(58)}`, enc: "x" }], lastmodified: "x", mac: enc, version: "3.10.0" };
    await writeFile(join(w.paths.configDir, "secrets.sops.json"), JSON.stringify({ values: { openai: enc }, sops }));
    const { out } = await w.klyro(["show", "prod"]);
    expect(out).toBe(
      [
        "prod:",
        "  openai  signed",
        "    hosts: api.example.com",
        "    header: Authorization",
        "    prefix: Bearer",
        "    variable: OPENAI_API_KEY",
        "    value: stored",
        "  other  does not count: a header is the name of an HTTP header, of at most 64 characters",
        "    hosts: api.example.com",
        "    header: X\\u001b[2J\\u000aY",
        "    prefix: none",
        "    variable: OTHER_KEY",
        "    value: none stored; `klyro secret set other` stores one",
        "Bindings:",
        "  track acme/app#1  prod  signed",
        "",
      ].join("\n"),
    );
    await writeFile(join(w.paths.configDir, "secrets.sops.json"), "broken");
    const broken = await w.klyro(["show", "prod"]);
    expect(broken.error).toBeUndefined();
    expect(broken.out).toContain("  openai  signed\n");
    expect(broken.out).toContain("    value: cannot tell\n");
    expect(broken.out).toContain("cannot tell whether a value is stored");
  });

  it("shows broker commands, with a fixed argument told from a place, and escapes the file's text", async () => {
    const w = await bound();
    await w.putCommand();
    await w.edit((json) => {
      json.environments.prod.commands.odd = { program: "/opt/\u202Epsql", args: ["a\u202Eb", "<number>"], variables: [{ variable: "A", secret: "x`; y" }], at: AT };
      json.environments.prod.commands.bare = { program: "/opt/psql", args: [], variables: [], at: AT };
    });
    const enc = "ENC[x]";
    const sops = { age: [{ recipient: `age1${"q".repeat(58)}`, enc: "x" }], lastmodified: "x", mac: enc, version: "3.10.0" };
    await writeFile(join(w.paths.configDir, "secrets.sops.json"), JSON.stringify({ values: { openai: enc }, sops }));
    expect((await w.klyro(["show", "prod"])).out).toContain(
      [
        "  command report  signed",
        "    program: /opt/homebrew/bin/psql",
        "    argument: --no-psqlrc",
        "    argument: --host=db.example.com",
        "    argument the worker fills in: id=<number>",
        "    variable: DB_USER, from the secret db-user; value: none stored; `klyro secret set db-user` stores one",
        "    variable: PGPASSWORD, from the secret openai; value: stored",
        "  command odd  does not count: a secret's name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter",
        "    program: /opt/\\u202epsql",
        "    argument: a\\u202eb",
        "    argument: <number>",
        "    variable: A, from the secret x`; y; value: not a secret's name",
        "  command bare  does not count: a command has 1 to 10 variables with a secret",
        "    program: /opt/psql",
        "    no arguments",
        "Bindings:",
      ].join("\n"),
    );
  });

  it("removes a broker command, and names those that keep a removed secret", async () => {
    const w = await bound();
    await w.putCommand();
    const before = await w.text();
    expect(await w.klyro(["rm", "prod", "openai", "--command", "report"])).toEqual({ out: "", error: expect.stringContaining("not both; nothing was changed") });
    expect((await w.klyro(["rm", "prod", "--command", "gone"])).error).toContain("prod has no command named gone");
    for (const bad of ["Bad-value", ""]) expect((await w.klyro(["rm", "prod", "--command", bad])).error).toContain("is not repeated here");
    expect(await w.text()).toBe(before);
    expect((await w.klyro(["rm", "prod", "other"])).out).toBe("Removed other from prod.\n");
    // Also one that does not count.
    await w.edit((json) => delete json.environments.prod.commands.report.signature);
    expect((await w.klyro(["rm", "prod", "openai"])).out).toBe("Removed openai from prod.\nThese commands of prod use openai and keep it until you remove them too:\n  report: `klyro env rm prod --command report`\n");
    expect(await w.klyro(["rm", "prod", "--command", "report"])).toEqual({ out: "Removed the command report from prod.\n", error: undefined });
    expect(await w.text()).not.toContain("report");
  });

  it("refuses to bind an environment, and what is no track, repo or name", async () => {
    const w = await bound();
    const before = await w.text();
    const needs = "Binding an environment gives workers access to its secrets, so it needs your passkey: do it under Environments on the localhost page.";
    for (const argv of [["bind"], ["bind", "acme/app#1"], ["bind", "acme/app#1", "prod"]]) expect((await w.klyro(argv)).error).toBe(needs);
    for (const argv of [["bind", "--none"], ["bind", "acme/app", "--none"], ["bind", "acme/app#1", "prod", "--none"]]) expect((await w.klyro(argv)).error).toContain("use `klyro env bind <track> --none`");
    for (const argv of [["list", "x"], ["show", "prod", "x"], ["create", "one", "two"], ["rm", "prod", "openai", "other"], ["unbind", "acme/app#1", "acme/app"]]) {
      expect((await w.klyro(argv)).error, argv.join(" ")).toContain("too many arguments");
    }
    expect((await w.klyro(["unbind", "x\u001b"])).error).toBe('"x\\u001b" is not a track or a repo: use owner/repo#123 or owner/repo');
    expect((await w.klyro(["create", "Bad-value"])).error).toContain("is not repeated here");
    expect((await w.klyro([])).error).toContain("use `klyro env list`");
    expect(await w.text()).toBe(before);
  });

  it("is refused in a session before anything is read, by the guard for every role and by a worker's deny rules", async () => {
    const w = await world();
    await writeFile(w.file, "broken");
    const calls = [["list"], ["show", "prod"], ["create", "prod"], ["rm", "prod"], ["rm", "prod", "--command", "report"], ["bind", "acme/app#1", "--none"], ["bind"], ["unbind", "acme/app"], [], ["other", "--x"]];
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_SESSION: "" }]) for (const argv of calls) expect((await w.klyro(argv, { env })).error, argv.join(" ")).toBe(ENV_OWNER_ONLY);
    for (const role of ["worker", "manager", "triage"] as const) {
      for (const start of ["klyro", "npx klyro", "/usr/local/bin/klyro", "FOO=1 klyro", "env -u KLYRO_ROLE klyro", "env FOO=1 klyro", "node /x/dist/bin.js"]) {
        for (const argv of calls) expect(guardBash([start, "env", ...argv].join(" "), role), `${role}: ${start} ${argv.join(" ")}`).toBe(ENV_OWNER_ONLY);
      }
      expect(guardBash("env FOO=1 klyro track list", role)).toBe(guardBash("FOO=1 klyro track list", role));
      expect(guardBash("env FOO=1 klyro track list", role)).not.toBe(ENV_OWNER_ONLY);
    }
    for (const rule of ["klyro env*", "*dist/bin.js env*", "env * klyro env*"]) expect(WORKER_DENY).toContain(rule);
  });

  it("keeps its file from every role's file tools", async () => {
    const w = await world();
    const { configDir, stateDir } = w.paths;
    for (const role of ["manager", "worker", "triage"] as const) {
      const worker = role === "worker";
      const policy = buildSecurityPolicy({ role, stateDir, configDir, sandbox: worker, failIfUnavailable: worker, allowDomains: [], writable: [], autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: ownMcpAddresses(6767) });
      const { deny } = renderClaudeSettings(policy).permissions as { deny: string[] };
      for (const tool of ["Read", "Edit"]) {
        const covers = deny.some((rule) => rule.startsWith(`${tool}(//`) && rule.endsWith("/**)") && w.file.startsWith(`${rule.slice(tool.length + 2, -4)}/`));
        expect(covers, `${role}: ${tool}`).toBe(true);
      }
    }
  });

  it("leaves config.json as it was", async () => {
    const w = await world();
    await writeFile(w.paths.configFile, "{ }\n");
    await w.klyro(["create", "prod"]);
    expect(await readFile(w.paths.configFile, "utf8")).toBe("{ }\n");
  });
});

describe("the types the web app shares", () => {
  // The type check is what fails here: the web app cannot import the model's own types.
  it("say of an entry, a broker command and a binding what the model says", () => {
    expectTypeOf<SecretFields>().toEqualTypeOf<EnvironmentSecret>();
    expectTypeOf<CommandFields>().toEqualTypeOf<EnvironmentCommand>();
    expectTypeOf<Pick<BindingRow, "kind" | "target">>().toEqualTypeOf<BindingTarget>();
  });
});
