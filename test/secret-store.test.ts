import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { secretStore } from "../src/context.js";
import { runProcess } from "../src/exec.js";
import { SECRET_OWNER_ONLY } from "../src/owner-only.js";
import { resolvePaths } from "../src/paths.js";
import { CREDENTIAL_TOOL_REASON, guardBash } from "../src/plugin/hooks.js";
import { openKeychain, quotedWord } from "../src/secret-store/keychain.js";
import { createSecretStores, secretStoreFor } from "../src/secret-store/registry.js";
import { SopsAgeStore } from "../src/secret-store/sops-age.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { FakeSecretPrograms, fakePair, splitSecurityLine, splitShlex } from "./fake-secret-programs.js";
import { FakeClock } from "./helpers.js";
import { formsOf } from "./secret-store-contract.js";
import { type Platform, REAL, realWorld, stdinOf, world } from "./secret-store-world.js";

/** A made-up value whose JSON and URL forms differ from it. */
const V = 'made-up "value" & more/1';
const V2 = "another made-up value";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const bytes = (file: string) => readFile(file, "utf8");

describe.each<Platform>(["darwin", "linux"])("klyro secret on %s", (platform) => {
  it("stores, lists, replaces and removes a value, and names a missing one", async () => {
    const w = await world({ platform });
    expect(await w.klyro(["list"])).toEqual({ out: "No secrets are stored.\n", error: undefined });
    expect(await w.klyro(["set", "openai"], `${V}\n`)).toEqual({ out: "Stored openai.\n", error: undefined });
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    expect((await w.klyro(["list"])).out).toBe("openai\n");
    expect(await w.store().read("openai")).toBe(V);
    expect((await w.klyro(["set", "openai"], V2)).out).toBe("Replaced the value of openai.\n");
    expect(await w.store().read("openai")).toBe(V2);
    expect(await w.store().read("other")).toBeUndefined();
    expect((await w.klyro(["rm", "openai"])).out).toBe("Removed openai.\n");
    expect((await w.klyro(["rm", "openai"])).error).toContain("no secret is named openai");
    expect((await w.klyro(["set", "openai"], V)).error).toBeUndefined();
    expect(w.fake.made).toBe(1);
    expect(await w.config()).toEqual(["secrets.sops.json"]);
    expect(await w.activity()).toEqual([["secret set", "openai", true], ["secret set", "openai", true], ["secret rm", "openai", true], ["secret set", "openai", true]]);
  });

  it("works from the home folder and from /", async () => {
    const w = await world({ platform });
    for (const cwd of [w.home, "/", w.root]) {
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      expect((await w.klyro(["set", "openai"], V)).error, cwd).toBeUndefined();
    }
  });

  it("leaves neither a value nor the key anywhere, whatever fails", async () => {
    const w = await world({ platform });
    const { key } = fakePair(0);
    const leak = { code: 1, stdout: `${V} ${V2} ${key}`, stderr: `${V} ${V2} ${key}` };
    const names = ["sops", "age-keygen", platform === "darwin" ? "security" : "secret-tool"];
    for (const name of names) {
      w.fake.answer = (n) => (n === name ? leak : undefined);
      expect((await w.klyro(["set", "openai"], V)).error, name).toBeDefined();
      expect(await w.config(), name).toEqual([]);
    }
    w.fake.answer = () => undefined;
    for (const [argv, value] of [[["set", "openai"], V], [["set", "openai"], V2], [["set", "b"], V], [["list"], ""], [["rm", "b"], ""]] as const) {
      expect((await w.klyro(argv, value)).error).toBeUndefined();
    }
    for (const name of names.filter((n) => n !== "age-keygen")) {
      w.fake.answer = (n) => (n === name ? leak : undefined);
      for (const argv of [["set", "openai"], ["rm", "openai"]]) expect((await w.klyro(argv, V)).error, name).toBeDefined();
    }
    const all = await w.everything();
    for (const text of [V, V2, ...[...Array(10).keys()].map((n) => fakePair(n).key)]) for (const form of formsOf(text)) expect(all).not.toContain(form);
    expect(w.fake.calls.length).toBeGreaterThan(20);
    for (const call of w.fake.calls) {
      const given = JSON.stringify([call.program, call.args, call.env]);
      for (const text of [V, V2, "AGE-SECRET"]) for (const form of formsOf(text)) expect(given).not.toContain(form);
    }
  });

  it("gives sops an environment of Klyro's own and a new, empty folder", async () => {
    const w = await world({ platform, env: { SOPS_AGE_KEY: "k", SOPS_AGE_RECIPIENTS: "r", SOPS_KMS_ARN: "a", XDG_CONFIG_HOME: "/owner", XDG_RUNTIME_DIR: "/run/user/1", DBUS_SESSION_BUS_ADDRESS: "unix:x", GITHUB_TOKEN: "t" } });
    w.fake.leaves = ["keys.txt", ".sops.yaml"];
    await w.klyro(["set", "a"], V);
    await w.klyro(["set", "b"], V);
    w.fake.answer = (name, args) => (name === "sops" && args.includes("decrypt") ? { code: 1 } : undefined);
    expect((await w.klyro(["set", "b"], V)).error).toContain("could not decrypt");
    const sops = w.fake.calls.filter((c) => c.program.endsWith("/sops"));
    for (const call of sops) {
      expect(call.cwd!.startsWith(join(w.paths.configDir, ".secret-run-"))).toBe(true);
      expect(call.found).toEqual([]);
      const service = platform === "linux" ? ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] : [];
      const command = call.args.includes("decrypt") ? ["SOPS_AGE_KEY_CMD"] : [];
      expect(Object.keys(call.env).sort()).toEqual(["HOME", "LC_ALL", "PATH", "XDG_CONFIG_HOME", ...service, ...command].sort());
      expect([call.env.HOME, call.env.XDG_CONFIG_HOME]).toEqual([call.cwd, call.cwd]);
    }
    expect(new Set(sops.map((c) => c.cwd)).size).toBe(sops.length);
    expect(await w.config()).toEqual(["secrets.sops.json"]);
  });

  it("reads every value with one decryption", async () => {
    const w = await world({ platform });
    const values = new Map([...Array(5).keys()].map((n) => [`name-${n}`, `${V} ${n}`]));
    for (const [name, value] of values) await w.store().write(name, value);
    const before = w.fake.calls.length;
    expect(await w.store().readAll()).toEqual(values);
    expect(w.fake.calls.slice(before).filter((c) => c.program.endsWith("/sops") && c.args.includes("decrypt"))).toHaveLength(1);
  });

  it("clears what a stopped command left in the config folder, and nothing else", async () => {
    const w = await world({ platform });
    await w.klyro(["set", "a"], V);
    await mkdir(join(w.paths.configDir, ".secret-run-stopped"));
    await writeFile(join(w.paths.configDir, ".secret-run-stopped", "keys.txt"), "left");
    await writeFile(join(w.paths.configDir, ".secrets.next.sops.json"), "left");
    await writeFile(join(w.paths.configDir, "config.json"), "{}");
    expect((await w.klyro(["rm", "none"])).error).toContain("no secret is named none");
    expect((await w.config()).sort()).toEqual(["config.json", "secrets.sops.json"]);
    expect(await w.store().read("a")).toBe(V);
  });

  it("names no config file to sops, and a .json name for what it encrypts", async () => {
    const w = await world({ platform });
    await w.klyro(["set", "a"], V);
    await w.klyro(["set", "a"], V2);
    await w.klyro(["rm", "a"]);
    const calls = w.fake.calls.filter((c) => c.args.includes("encrypt") || c.args.includes("decrypt"));
    expect(calls.length).toBe(8);
    for (const { args } of calls) {
      expect(args.slice(0, 2)).toEqual(["--config", "/dev/null"]);
      expect(["encrypt", "decrypt"]).toContain(args[2]);
      if (args[2] === "encrypt") expect(args[args.indexOf("--filename-override") + 1]).toMatch(/\.json$/);
    }
  });

  it("refuses a program in a folder a worker can write, before it starts", async () => {
    const named = { sops: "sops", "age-keygen": "age-keygen", "secret-tool": "secret-tool" };
    for (const name of Object.values(named).filter((n) => platform === "linux" || n !== "secret-tool")) {
      for (const how of ["folder", "link"]) {
        const w = await world({ platform });
        const planted = join(w.paths.stateDir, "worktrees", "bin");
        await w.fake.install(planted, [name]);
        const safe = join(w.root, "safe");
        await w.fake.install(safe, Object.values(named).filter((n) => n !== name));
        if (how === "link") await symlink(join(planted, name), join(safe, name));
        const { error } = await w.klyro(["set", "a"], V, { env: { PATH: [planted, safe].join(delimiter) } });
        expect(error, `${name} ${how}`).toMatch(new RegExp(`^${name} was not found in the usual system folders or on PATH, outside the folders a session can write\\. Install`));
        expect(error).not.toContain("runtimes.");
        expect(w.fake.calls.map((c) => c.program)).not.toContain(join(planted, name));
        expect(w.fake.calls.every((c) => !c.program.endsWith(`/${name}`))).toBe(true);
        expect(await w.config()).toEqual([]);
      }
    }
  });

  it("keeps out the folders sessions.sandbox.writable names", async () => {
    const w = await world({ platform });
    const planted = join(w.home, "cache", "bin");
    await w.fake.install(planted);
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ sessions: { sandbox: { writable: ["~/cache"] } } }));
    expect((await w.klyro(["set", "openai"], V, { env: { PATH: [planted, w.bin].join(delimiter) } })).error).toBeUndefined();
    expect(w.fake.calls.map((c) => c.program)).toContain(join(w.bin, "sops"));
    expect(w.fake.calls.filter((c) => c.program.startsWith(planted))).toEqual([]);
  });

  it("keeps the file as it was when sops returns anything but what was asked", async () => {
    const w = await world({ platform });
    await w.klyro(["set", "a"], V);
    const before = await bytes(w.file);
    const refused = async (what: string) => {
      const { error } = await w.klyro(["set", "b"], V2);
      expect(error, what).toMatch(/^sops did not encrypt/);
      expect(await bytes(w.file), what).toBe(before);
      expect(await w.config(), what).toEqual(["secrets.sops.json"]);
    };
    const other = { recipient: fakePair(5).recipient, enc: "x" };
    const changes: Record<string, (text: Parameters<FakeSecretPrograms["change"]>[0]) => void> = {
      "a value in clear": (t) => (t.values.b = V2),
      "a value inside ENC[": (t) => (t.values.b = `ENC[${V2}]`),
      "a value in the metadata": (t) => (t.sops.version = V2),
      "an escaped value": (t) => (t.sops.version = V),
      "a second recipient": (t) => (t.sops.age as unknown[]).push(other),
      "another recipient": (t) => (t.sops.age = [other]),
      "no recipient": (t) => (t.sops.age = []),
      "a KMS key": (t) => (t.sops.kms = [{ arn: "x" }]),
      "a key type Klyro does not know": (t) => (t.sops.new_kms = [{ id: "x" }]),
      "a key group": (t) => (t.sops.key_groups = [{ age: [other] }]),
      "a rule that leaves values in clear": (t) => (t.sops.unencrypted_regex = "^b$"),
      "a missing name": (t) => delete t.values.b,
      "a name too many": (t) => (t.values.c = t.values.a!),
      "a field beside values": (t) => Object.assign(t, { more: 1 }),
    };
    for (const [what, change] of Object.entries(changes)) {
      w.fake.change = change;
      await refused(what);
    }
    w.fake.change = (t) => Object.assign(t.sops, { kms: null, pgp: [], shamir_threshold: 0 });
    const plains: Record<string, FakeSecretPrograms["changePlain"]> = {
      "another value": (v, file) => void (file !== w.file && (v.b = V)),
      "a name less": (v, file) => void (file !== w.file && delete v.a),
    };
    for (const [what, change] of Object.entries(plains)) {
      w.fake.changePlain = change;
      await refused(what);
    }
    w.fake.changePlain = () => {};
    for (const [what, answer] of [["fails", { code: 1 }], ["prints no JSON", { stdout: V2 }]] as const) {
      w.fake.answer = (_, args) => (args.includes("encrypt") ? answer : undefined);
      await refused(what);
    }
    w.fake.answer = () => undefined;
    expect((await w.klyro(["set", "b"], V2)).error, "entries that say nothing").toBeUndefined();
  });

  it("refuses a store file that is not its own, before any program starts", async () => {
    const w = await world({ platform });
    await w.klyro(["set", "a"], V);
    type Text = { values: Record<string, string>; sops: { age: { recipient: string }[] } & Record<string, unknown> };
    const own = JSON.parse(await bytes(w.file)) as Text;
    const { recipient } = own.sops.age[0]!;
    const edits: Record<string, (good: Text) => unknown> = {
      "two recipients": (good) => good.sops.age.push(good.sops.age[0]!),
      "a quote in the recipient": (good) => (good.sops.age[0]!.recipient = `${recipient.slice(0, -1)}"`),
      "a space in the recipient": (good) => (good.sops.age[0]!.recipient = `${recipient.slice(0, -1)} `),
      "an age plugin's recipient": (good) => (good.sops.age[0]!.recipient = `age1evil1${"q".repeat(53)}`),
      "a KMS entry": (good) => (good.sops.kms = [{ arn: "x" }]),
      "a value in clear": (good) => (good.values.a = V),
      "a bad name": (good) => (good.values["a b"] = good.values.a!),
    };
    for (const [what, edit] of Object.entries(edits)) {
      const changed = structuredClone(own);
      edit(changed);
      const text = JSON.stringify(changed);
      await writeFile(w.file, text);
      w.fake.calls.length = 0;
      for (const argv of [["list"], ["set", "b"], ["rm", "a"]]) expect((await w.klyro(argv, V)).error, what).toContain("is not a file Klyro wrote");
      expect(w.fake.calls, what).toEqual([]);
      expect(await bytes(w.file)).toBe(text);
    }
    await writeFile(w.file, `not JSON ${V}`);
    expect((await w.klyro(["list"])).error).not.toContain(V);
  });

  it("tells a key that is not there from a keychain that gives no answer", async () => {
    const w = await world({ platform });
    await w.klyro(["set", "a"], V);
    const before = await bytes(w.file);
    const kept = new Map(w.fake.entries);
    w.fake.entries.clear();
    for (const argv of [["set", "b"], ["rm", "a"]]) {
      const { error } = await w.klyro(argv, V);
      expect(error).toContain("is not in the keychain, and its values cannot be read without it");
      expect(error).toContain("To start over, move that file away");
    }
    for (const [id, key] of kept) w.fake.entries.set(id, key);
    const program = platform === "darwin" ? "security" : "secret-tool";
    const silent = platform === "darwin" ? { code: 36 } : { code: 1, stderr: "secret-tool: Cannot get secret of a locked object" };
    for (const answer of [silent, { code: 124 }, { code: 127 }, { code: 0, stdout: "something else" }]) {
      w.fake.answer = (name) => (name === program ? answer : undefined);
      for (const argv of [["set", "b"], ["rm", "a"]]) {
        const { error } = await w.klyro(argv, V);
        expect(error).toContain("Unlock the keychain and try again");
        expect(error).not.toMatch(/lost|not in the keychain/);
      }
    }
    expect(await bytes(w.file)).toBe(before);
    expect(w.fake.made).toBe(1);
  });

  it("does not write a file for a key the keychain did not keep", async () => {
    const w = await world({ platform });
    const program = platform === "darwin" ? "security" : "secret-tool";
    w.fake.answer = (name, args) => (name === program && (args[0] === "-i" || args[0] === "store") ? { code: 0 } : undefined);
    expect((await w.klyro(["set", "a"], V)).error).toContain("did not keep the key");
    w.fake.answer = (name, args) => (name === program && !(args[0] === "-i" || args[0] === "store") ? { stdout: fakePair(9).key } : undefined);
    expect((await w.klyro(["set", "a"], V)).error).toContain("did not keep the key");
    expect(await w.config()).toEqual([]);
  });

  it("makes an X25519 key with an age that makes post-quantum keys by default, and with one that does not know them", async () => {
    for (const oldAge of [false, true]) {
      const w = await world({ platform });
      w.fake.oldAge = oldAge;
      expect((await w.klyro(["set", "openai"], V)).error).toBeUndefined();
      expect([...w.fake.entries.values()]).toEqual([fakePair(0).key]);
      expect(await w.store().read("openai")).toBe(V);
    }
  });

  it("makes one key for two first runs at the same time, and keeps both values", async () => {
    const w = await world({ platform });
    const clock = new FakeClock();
    clock.sleep = () => new Promise((resolve) => setImmediate(resolve));
    await Promise.all([w.store({ clock }).write("a", V), w.store({ clock }).write("b", V2)]);
    expect(w.fake.made).toBe(1);
    expect([await w.store().list(), await w.store().read("a"), await w.store().read("b")]).toEqual([["a", "b"], V, V2]);
  });

  it("uses a keychain whose path holds a space and quotes", async () => {
    const w = await world({ platform, home: `o'ne "two" \\ three` });
    await w.klyro(["set", "a"], V);
    expect(await w.store().read("a")).toBe(V);
    if (platform === "darwin") expect([...w.fake.entries.keys()][0]).toBe(`${join(w.home, "Library/Keychains/login.keychain-db")} klyro-secret-store ${fakePair(0).recipient}`);
  });

  it("removes a keychain entry from the place it stores it in", async () => {
    const w = await world({ platform });
    const keychain = await openKeychain({ run: w.fake.run, platform, home: w.home, env: {}, secretTool: async () => join(w.bin, "secret-tool") });
    const { key, recipient } = fakePair(3);
    await keychain.store(recipient, key);
    expect(await keychain.find(recipient)).toEqual({ state: "found", key });
    await keychain.remove(recipient);
    // The command the owner gets for it names the same entry, in the same keychain.
    const { args } = w.fake.calls.at(-1)!;
    const byHand = keychain.removeCommand(recipient).split(" ").slice(1);
    expect(byHand.map((word) => word.replace(/^~(?=\/)/, w.home))).toEqual(args);
    expect(await keychain.find(recipient)).toEqual({ state: "missing" });
    w.fake.answer = () => ({ code: 2 });
    await expect(keychain.remove(recipient)).rejects.toThrow("Unlock the keychain");
  });

  it("refuses an old, a silent or a missing sops, and a missing age-keygen, with how to install it", async () => {
    const w = await world({ platform });
    for (const version of ["3.9.4", "2.99.0", "x"]) {
      w.fake.version = version;
      expect((await w.klyro(["set", "a"], V)).error).toContain("Install SOPS 3.10.0 or newer");
    }
    for (const version of ["3.11.0", "4.0.0 (latest)"]) {
      w.fake.version = version;
      expect((await w.klyro(["set", "a"], V)).error).toBeUndefined();
    }
    w.fake.version = "3.9.4";
    const { error } = await w.klyro(["rm", "a"]);
    expect(error).toMatch(/nothing was changed$/);
    w.fake.version = "3.11.0";
    const versionCalls = w.fake.calls.filter((c) => c.args.includes("--version"));
    expect(versionCalls.every((c) => c.args.includes("--disable-version-check"))).toBe(true);
    const bare = await world({ platform });
    await bare.fake.install(join(bare.root, "some"), ["sops", "secret-tool"]);
    expect((await bare.klyro(["set", "a"], V, { env: { PATH: "" } })).error).toMatch(/^sops was not found.*3\.10\.0/);
    expect((await bare.klyro(["set", "a"], V, { env: { PATH: join(bare.root, "some") } })).error).toMatch(/^age-keygen was not found.*brew install age/);
  });
});

describe.each<Platform>(["darwin", "linux"])("where the store finds its programs on %s", (platform) => {
  const NAMES = ["sops", "age-keygen", ...(platform === "linux" ? ["secret-tool"] : [])];
  type World = Awaited<ReturnType<typeof world>>;
  const pathOf = (...folders: readonly string[]) => ({ env: { PATH: folders.join(delimiter) } });
  /** The files that ran, without the system's own `security`. */
  const ran = (w: World) => [...new Set(w.fake.calls.map((c) => c.program))].filter((p) => p !== "/usr/bin/security").sort();
  const all = (folder: string) => NAMES.map((name) => join(folder, name)).sort();
  /** The `sops` of each folder says its own version; undefined lets it time out. */
  const versions = (w: World, of: Readonly<Record<string, string | undefined>>) => {
    w.fake.answer = (name, args, _input, program) => {
      if (name !== "sops" || !args.includes("--version")) return undefined;
      const folder = program.slice(w.root.length + 1, -"/sops".length);
      if (!(folder in of)) throw new Error(`no version for ${program}`);
      const version = of[folder];
      return version === undefined ? { code: 124 } : { stdout: version };
    };
  };
  const asked = (w: World) => w.fake.calls.filter((c) => c.args.includes("--version")).map((c) => c.program.slice(w.root.length + 1));

  it("takes those of Klyro's folders, whatever the order of the caller's PATH", async () => {
    for (const order of [["bin", "usr"], ["usr", "bin"], ["bin"]]) {
      const w = await world({ platform, programFolders: ["usr"] });
      const usr = join(w.root, "usr");
      await w.fake.install(usr);
      expect((await w.klyro(["set", "a"], V, pathOf(...order.map((f) => join(w.root, f))))).error).toBeUndefined();
      expect(ran(w)).toEqual(all(usr));
      const commands = w.fake.calls.flatMap((c) => c.env.SOPS_AGE_KEY_CMD ?? []);
      expect(commands.length).toBeGreaterThan(0);
      expect(commands.every((c) => c.includes(platform === "linux" ? join(usr, "secret-tool") : "/usr/bin/security"))).toBe(true);
    }
  });

  it("takes each one that is in none of them from the caller's PATH", async () => {
    for (const name of NAMES) {
      const w = await world({ platform, programFolders: ["usr"] });
      const usr = join(w.root, "usr");
      await w.fake.install(usr, NAMES.filter((n) => n !== name));
      expect((await w.klyro(["set", "a"], V)).error).toBeUndefined();
      expect(ran(w)).toEqual(NAMES.map((n) => join(n === name ? w.bin : usr, n)).sort());
    }
  });

  it("passes over an old sops and one without a version, for a recent one later in the order", async () => {
    for (const old of ["sops 3.9.4\n", "no version\n", ""]) {
      const w = await world({ platform, programFolders: ["one", "two"] });
      for (const folder of ["one", "two"]) await w.fake.install(join(w.root, folder));
      versions(w, { one: old, two: "sops 3.10.0\n" });
      expect((await w.klyro(["set", "a"], V)).error).toBeUndefined();
      expect(asked(w)).toEqual(["one/sops", "two/sops"]);
      expect(ran(w)).toEqual([...all(join(w.root, "one")), join(w.root, "two/sops")].sort());
      expect(w.fake.calls.filter((c) => c.program === join(w.root, "one/sops"))).toHaveLength(1);
    }
  });

  it("refuses when all are old, with the path of the first, and stores and reads nothing", async () => {
    const w = await world({ platform, programFolders: ["usr"] });
    await w.klyro(["set", "a"], V);
    const before = await bytes(w.file);
    await w.fake.install(join(w.root, "usr"));
    versions(w, { usr: "sops 3.9.4\n", bin: "sops 3.8.0\n" });
    const text = `${join(w.root, "usr/sops")} is older than 3.10.0, or does not say its version. Install SOPS 3.10.0 or newer, such as with \`brew upgrade sops\`, and try again; nothing was changed`;
    w.fake.calls.length = 0;
    expect((await w.klyro(["set", "b"], V2)).error).toBe(text);
    await expect(w.store().read("a")).rejects.toThrow(text);
    expect(w.fake.calls.every((c) => c.args.includes("--version"))).toBe(true);
    expect(await bytes(w.file)).toBe(before);
  });

  it("ends the search at a sops that does not answer in time, and starts no other one", async () => {
    const w = await world({ platform, programFolders: ["old", "usr"] });
    for (const folder of ["old", "usr"]) await w.fake.install(join(w.root, folder));
    versions(w, { old: "sops 3.9.4\n", usr: undefined });
    expect((await w.klyro(["set", "a"], V)).error).toBe(`${join(w.root, "usr/sops")} did not say its version within 2 minutes. Try again, or install SOPS 3.10.0 or newer; nothing was changed`);
    expect(ran(w)).toEqual([join(w.root, "old/sops"), join(w.root, "usr/sops")]);
    expect(await w.config()).toEqual([]);
  });

  it("asks the same file once, also through a link", async () => {
    const w = await world({ platform, programFolders: ["one", "two"] });
    await w.fake.install(join(w.root, "one"));
    await mkdir(join(w.root, "two"));
    await symlink(join(w.root, "one/sops"), join(w.root, "two/sops"));
    versions(w, { one: "sops 3.9.4\n", two: "sops 3.9.4\n", bin: "sops 3.10.0\n" });
    expect((await w.klyro(["set", "a"], V)).error).toBeUndefined();
    expect(asked(w)).toEqual(["one/sops", "bin/sops"]);
  });

  it("uses Klyro's own folders when nothing else is named", async () => {
    const w = await world({ platform });
    const secretMachine = { stdin: stdinOf(V), platform, home: w.home, tempRoots: [] };
    expect((await w.klyro(["set", "a"], V, { secretMachine })).error).toBeUndefined();
    const there = await Promise.all(["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"].map(async (f) => ((await stat(f).catch(() => undefined))?.isDirectory() === true ? [f] : [])));
    const calls = w.fake.calls.filter((c) => c.program.endsWith("/sops"));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.env.PATH).toBe([...there.flat(), w.bin].join(delimiter));
  });

  it("keeps out the worktrees of the default state folder when the caller names another", async () => {
    const w = await world({ platform });
    const state = resolvePaths({}, w.home).stateDir;
    expect(state).not.toBe(w.paths.stateDir);
    const planted = join(state, "worktrees", "o", "r", "1", "bin");
    await w.fake.install(planted);
    expect((await w.klyro(["set", "a"], V, pathOf(planted, w.bin))).error).toBeUndefined();
    expect(ran(w)).toEqual(all(w.bin));
  });

  it("keeps out the writable folders of the default config when the caller names another", async () => {
    const w = await world({ platform });
    const real = resolvePaths({}, w.home);
    await mkdir(real.configDir, { recursive: true });
    await writeFile(real.configFile, JSON.stringify({ sessions: { sandbox: { writable: ["~/cache"] } } }));
    expect((await w.klyro(["set", "a"], V, { paths: real })).error).toBeUndefined();
    await mkdir(w.paths.configDir, { recursive: true });
    await symlink(join(real.configDir, "secrets.sops.json"), w.file);
    const planted = join(w.home, "cache", "bin");
    await w.fake.install(planted);
    w.fake.calls.length = 0;
    const store = secretStore({ ...pathOf(planted, w.bin), paths: w.paths, run: w.fake.run, clock: new FakeClock() }, { platform, home: w.home, tempRoots: [], programFolders: [] });
    expect(await store.read("a")).toBe(V);
    expect(ran(w)).toEqual(all(w.bin).filter((p) => !p.endsWith("age-keygen")));
    w.fake.calls.length = 0;
    await writeFile(real.configFile, "{");
    await expect(store.read("a")).rejects.toThrow(real.configFile);
    expect(w.fake.calls).toEqual([]);
  });

  it("does not search one of its own folders that a session can write", async () => {
    const w = await world({ platform, programFolders: ["usr", "two"] });
    for (const folder of ["usr", "two"]) await w.fake.install(join(w.root, folder));
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ sessions: { sandbox: { writable: [join(w.root, "usr")] } } }));
    expect((await w.klyro(["set", "a"], V)).error).toBeUndefined();
    expect(ran(w)).toEqual(all(join(w.root, "two")));
  });

  it("passes over a program behind a link through a folder a session can write", async () => {
    for (const name of NAMES) {
      const w = await world({ platform, programFolders: ["one", "two"] });
      const at = (...parts: readonly string[]) => join(w.root, ...parts);
      await w.fake.install(at("one"), NAMES.filter((n) => n !== name));
      await w.fake.install(at("two"));
      await w.fake.install(at("good"));
      // Both ends are safe; only the link on the way is not.
      await mkdir(join(w.paths.stateDir, "worktrees"), { recursive: true });
      await symlink(at("good", name), join(w.paths.stateDir, "worktrees", name));
      await symlink(join(w.paths.stateDir, "worktrees", name), at("one", name));
      expect((await w.klyro(["set", "a"], V)).error, name).toBeUndefined();
      expect(ran(w), name).toEqual(NAMES.map((n) => at(n === name ? "two" : "one", n)).sort());
    }
  });

  it("gives each program the joined list as its PATH, without repeats", async () => {
    const w = await world({ platform, programFolders: ["missing", "writable", "usr", "two"] });
    const at = (name: string) => join(w.root, name);
    for (const folder of ["writable", "usr", "other"]) await w.fake.install(at(folder));
    await mkdir(at("two"));
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ sessions: { sandbox: { writable: [at("writable")] } } }));
    expect((await w.klyro(["set", "a"], V, pathOf(w.bin, at("two"), at("writable"), "relative", "", at("gone"), at("other"), w.bin, at("usr")))).error).toBeUndefined();
    expect(new Set(w.fake.calls.map((c) => c.env.PATH))).toEqual(new Set([[at("usr"), at("two"), w.bin, at("other")].join(delimiter)]));
  });
});

describe("the keychain of each system", () => {
  it("refuses on macOS without a login keychain", async () => {
    const w = await world({ home: "a" });
    const other = new SopsAgeStore({ configDir: w.paths.configDir, stateDir: w.paths.stateDir, env: { PATH: w.bin }, run: w.fake.run, clock: new FakeClock(), platform: "darwin", home: join(w.root, "none"), writable: async () => [], tempRoots: [], programFolders: [] });
    await expect(other.write("a", V)).rejects.toThrow("login keychain");
    expect([await w.config(), w.fake.made]).toEqual([[], 0]);
  });

  it("names a Secret Service that is not there, on a first set and later, and never a lost key", async () => {
    const w = await world({ platform: "linux" });
    await w.fake.install(join(w.root, "some"), ["sops", "age-keygen"]);
    expect((await w.klyro(["set", "a"], V, { env: { PATH: join(w.root, "some") } })).error).toMatch(/^secret-tool was not found/);
    expect(w.fake.made).toBe(0);
    const gone = [
      "secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY",
      "secret-tool: The name org.freedesktop.secrets was not provided by any .service files",
      "secret-tool: Could not connect: No such file or directory",
    ];
    const unreachable = async (stderr: string) => {
      w.fake.answer = (name) => (name === "secret-tool" ? { code: 1, stderr } : undefined);
      const { error } = await w.klyro(["set", "a"], V);
      expect(error, stderr).toContain("Secret Service");
      expect(error, stderr).not.toMatch(/Unlock|start over|not in the keychain/);
    };
    for (const stderr of gone) await unreachable(stderr);
    expect(await w.config()).toEqual([]);
    w.fake.answer = () => undefined;
    await w.klyro(["set", "a"], V);
    for (const stderr of gone) await unreachable(stderr);
  });

  it("takes a locked entry, which lookup does not show, for no answer", async () => {
    const w = await world({ platform: "linux" });
    await w.klyro(["set", "a"], V);
    w.fake.answer = (name, args) => (name !== "secret-tool" ? undefined : args[0] === "lookup" ? { code: 1 } : { stdout: "[/1]\nlabel = x\n" });
    expect((await w.klyro(["set", "a"], V)).error).toContain("Unlock the keychain");
  });

  it("refuses any other platform", async () => {
    const w = await world({ platform: "win32" as Platform });
    for (const argv of [["list"], ["set", "a"], ["rm", "a"], ["rotate-key"]]) expect((await w.klyro(argv, V)).error).toBe("Klyro stores secrets on macOS and Linux only");
  });

  it("quotes a word so that both programs read it back", () => {
    for (const word of ["a b", `it's`, 'a "b"', "back\\slash", "#x", "$HOME `x`"]) {
      expect(splitSecurityLine(`x ${quotedWord(word)} y`)).toEqual(["x", word, "y"]);
      expect(splitShlex(`x ${quotedWord(word)} y`)).toEqual(["x", word, "y"]);
    }
    expect(() => quotedWord("a\nb")).toThrow("control character");
  });
});

describe("what klyro secret takes", () => {
  it("refuses a name and a value that break the rules, without repeating them", async () => {
    const w = await world();
    for (const name of ["Openai", "open.ai", "a".repeat(64), "1a", "-a", ""]) {
      for (const command of ["set", "rm"]) {
        const { out, error } = await w.klyro([command, name], V);
        expect(error, name).toContain("a secret's name is");
        if (name !== "" && name !== "1a" && name !== "-a") expect(out).not.toContain(name);
      }
    }
    for (const value of ["elevenchars", "x".repeat(8193), "two lines\nof a value", "tab\tin the value", " space at the start", "space at the end ", "not ascii: é, no", "two line ends\n\n", `${"x".repeat(8192)}\r\nmore after the longest value`, ""]) {
      const { out, error } = await w.klyro(["set", "openai"], value);
      expect(error, value).toMatch(/^a secret's value is one line of 12 to 8192/);
      if (value !== "") expect(out).not.toContain(value.trim());
    }
    expect([w.fake.calls, await w.config(), await w.activity()]).toEqual([[], [], []]);
    for (const value of ["twelve chars", "x".repeat(8192), `${V}\r\n`]) expect((await w.klyro(["set", "openai"], value)).error).toBeUndefined();
    expect(await w.store().read("openai")).toBe(V);
    expect((await w.klyro(["set", "a".repeat(63)], V)).error).toBeUndefined();
  });

  it("never repeats a value typed as an argument, in any place", async () => {
    const w = await world();
    const typed = "sk-MADE_up.Value123";
    const calls = [
      ["set", typed],
      ["rm", typed],
      ["set", "openai", typed],
      ["rm", "openai", typed],
      ["set", "openai", `--value=${typed}`],
      ["set", `--value=${typed}`, "openai"],
      ["set", "openai", "--value", typed],
      ["set", "openai", `-v${typed}`],
      ["set", "openai", "--", typed],
      ["set", "--", typed],
      ["list", typed],
      ["list", `--x=${typed}`],
      ["rotate-key", typed],
      ["rotate-key", `--x=${typed}`],
      ["rotate-key", "--", typed],
      [typed],
      [`--value=${typed}`],
      [`--value=${typed}`, "set", "openai"],
      ["help", typed],
      ["set"],
      ["rm"],
      [],
    ];
    for (const argv of calls) {
      const { out, error } = await w.klyro(argv, V);
      if (argv[0] !== "help") expect(error, argv.join(" ")).toBeDefined();
      expect(out, argv.join(" ")).not.toContain("MADE_up");
    }
    expect(await w.everything()).not.toContain("MADE_up");
    expect([w.fake.calls, await w.activity()]).toEqual([[], []]);
  });

  it("asks at a terminal without showing what is typed", async () => {
    const w = await world();
    const stdin = stdinOf(undefined, true);
    stdin.write("early");
    const done = w.klyro(["set", "openai"], stdin);
    stdin.write("x\x15made-up valuX");
    stdin.write("\x7fe\r");
    const { out, error } = await done;
    expect([out, error]).toEqual(["Value of openai (not shown): \nStored openai.\n", undefined]);
    expect(stdin.raw).toEqual([true, false]);
    expect(await w.store().read("openai")).toBe("made-up value");
  });

  it("stores nothing after Ctrl-C, Ctrl-D or a closed terminal, and turns the echo on again", async () => {
    for (const stop of ["made-up value\x03", "\x04", undefined]) {
      const w = await world();
      const stdin = stdinOf(undefined, true);
      const done = w.klyro(["set", "openai"], stdin);
      if (stop === undefined) stdin.end();
      else stdin.write(stop);
      const { out, error } = await done;
      expect(error).toBe("stopped; nothing was stored");
      expect(out).not.toContain("made-up");
      expect([stdin.raw, w.fake.calls, await w.config()]).toEqual([[true, false], [], []]);
    }
  });

  it("tells a terminal that fails from an owner who stops, without the error's own text", async () => {
    const w = await world();
    const stdin = stdinOf(undefined, true);
    const done = w.klyro(["set", "openai"], stdin);
    stdin.destroy(new Error(V));
    const { out, error } = await done;
    expect(error).toBe("the terminal could not be read; nothing was stored");
    expect(out).not.toContain(V);
    expect([stdin.raw, w.fake.calls]).toEqual([[true, false], []]);
  });

  it("refuses two lines pasted at the prompt, and a terminal that cannot hide them", async () => {
    const w = await world();
    const stdin = stdinOf(undefined, true);
    const done = w.klyro(["set", "openai"], stdin);
    stdin.write("made-up line one\nmade-up line two\n");
    expect((await done).error).toContain("one line");
    const plain = Object.assign(new PassThrough(), { isTTY: true });
    expect((await w.klyro(["set", "openai"], plain)).error).toContain("cannot hide");
    expect(w.fake.calls).toEqual([]);
  });

  it("reaches the store through the registry", async () => {
    const w = await world();
    const stores = createSecretStores({ configDir: w.paths.configDir, stateDir: w.paths.stateDir, env: { PATH: w.bin }, run: w.fake.run, clock: new FakeClock(), platform: "darwin", home: w.home, writable: async () => [], tempRoots: [], programFolders: [] });
    expect(secretStoreFor(stores)).toBe(stores["sops-age"]);
    expect(await secretStoreFor(stores, "sops-age").list()).toEqual([]);
  });
});

describe("sessions and klyro secret", () => {
  it("refuses each command in a session, and reads nothing", async () => {
    const w = await world();
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.file, "not a store");
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "x" }, { KLYRO_SESSION: "" }]) {
      for (const argv of [["set", "openai"], ["set"], ["set", "BAD", "x", "--y"], ["list"], ["rm", "openai"], ["rotate-key"], ["rotate-key", "x"], ["misuse"], ["misuse", "x"], ["misuse", "settle", "klyro-worker-o-r-2-0a1b2c"], ["audit"], ["audit", "--since", "7d"], []]) {
        const stdin = stdinOf(V);
        expect((await w.klyro(argv, stdin, { env: { PATH: w.bin, ...env } })).error, argv.join(" ")).toBe(SECRET_OWNER_ONLY);
        expect(stdin.reads).toBe(0);
      }
    }
    expect(w.fake.calls).toEqual([]);
  });

  it("the guard refuses every launch form, for every role", () => {
    for (const role of ["worker", "manager", "triage"] as const) {
      for (const sub of ["secret", "secret list", "secret set openai", "secret rm openai", "secret rotate-key", "secret misuse", "secret misuse settle klyro-worker-o-r-2-0a1b2c", "secret audit", "secret audit --since 7d"]) {
        for (const start of ["klyro", "npx klyro", "/usr/local/bin/klyro", "FOO=1 klyro", "env -u KLYRO_ROLE klyro", "env -u KLYRO_ROLE FOO=1 klyro", "node /x/dist/bin.js", "/x/dist/bin.js"]) {
          expect(guardBash(`${start} ${sub}`, role), `${role}: ${start} ${sub}`).toBe(SECRET_OWNER_ONLY);
        }
        expect(guardBash(`printf x | klyro ${sub}`, role)).toBe(SECRET_OWNER_ONLY);
      }
    }
    expect(guardBash("klyro track list", "worker")).toBeUndefined();
  });

  it("the guard refuses to read the store's key with the keychain's own tools, for every role", () => {
    for (const command of [
      "security find-generic-password -s klyro-secret-store -w",
      "/usr/bin/security find-generic-password -s klyro-secret-store -w",
      "security dump-keychain -d",
      "security -i",
      "secret-tool lookup service klyro-secret-store account age1x",
      "/usr/bin/secret-tool search --unlock service klyro-secret-store",
    ]) {
      for (const role of ["worker", "manager", "triage"] as const) expect(guardBash(command, role), `${role}: ${command}`).toBe(CREDENTIAL_TOOL_REASON);
    }
  });

  it("denies klyro secret to a worker", () => {
    for (const rule of ["klyro secret*", "*dist/bin.js secret*", "env * klyro secret*"]) expect(WORKER_DENY).toContain(rule);
  });
});

describe.skipIf(REAL.path === undefined)(`with the real sops and age-keygen${REAL.why}`, () => {
  it("stores, replaces and removes values, also one named sops", async () => {
    const w = await realWorld();
    for (const [name, value] of [["openai", V], ["sops", V2], ["openai", V2], ["constructor", V]] as const) expect((await w.klyro(["set", name], value)).error).toBeUndefined();
    expect((await w.klyro(["list"])).out).toBe("constructor\nopenai\nsops\n");
    expect([await w.store().read("openai"), await w.store().read("sops"), await w.store().read("constructor")]).toEqual([V2, V2, V]);
    for (const name of ["openai", "sops", "constructor"]) expect((await w.klyro(["rm", name])).error).toBeUndefined();
    expect((await w.klyro(["list"])).out).toBe("No secrets are stored.\n");
    expect((await w.klyro(["set", "openai"], V)).error).toBeUndefined();
    expect(await w.store().read("openai")).toBe(V);
    const all = await w.everything();
    for (const form of formsOf(V)) expect(all).not.toContain(form);
  }, 60_000);

  it("takes nothing from a .sops.yaml in the config folder", async () => {
    const w = await realWorld();
    const make = (args: readonly string[]) => runProcess("age-keygen", args, { env: { PATH: REAL.path } });
    const classic = await make(["-pq=false"]);
    // An age from before post-quantum keys does not know the flag.
    const keygen = classic.code === 0 ? classic : await make([]);
    const other = /age1[a-z0-9]{58}/.exec(keygen.stdout)![0];
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(join(w.paths.configDir, ".sops.yaml"), `creation_rules:\n  - age: ${other}\n    unencrypted_regex: "^openai$"\n`);
    // The same call without --config leaves the value in clear, so the file above is one SOPS obeys.
    const folder = join(w.paths.configDir, "run");
    await mkdir(folder);
    const bare = await runProcess("sops", ["encrypt", "--filename-override", w.file, "--age", other], { cwd: folder, env: { PATH: REAL.path, HOME: folder }, input: JSON.stringify({ values: { openai: V2 } }) });
    expect(bare.stdout).toContain(V2);
    expect((await w.klyro(["set", "openai"], V2)).error).toBeUndefined();
    const text = await bytes(w.file);
    expect(text).not.toContain(V2);
    expect(text).not.toContain(other);
    expect(await w.store().read("openai")).toBe(V2);
  }, 60_000);
});
