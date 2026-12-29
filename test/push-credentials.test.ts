/** `klyro push`: the owner's own keys for Apple's and Google's push services, from the file to the secret store. */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { PUSH_USAGE } from "../src/commands/push.js";
import { PUSH_OWNER_ONLY } from "../src/owner-only.js";
import { PUSH_SECRETS, readPushCredentials, storedValue } from "../src/push/credentials.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import { isSecretValue, MAX_SECRET_LENGTH } from "../src/secret-store/store.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, tempPaths } from "./helpers.js";

const pem = (key: KeyObject): string => key.export({ type: "pkcs8", format: "pem" }).toString();
const ec = (namedCurve: string) => generateKeyPairSync("ec", { namedCurve });
const rsa = (modulusLength: number) => pem(generateKeyPairSync("rsa", { modulusLength }).privateKey);

// Made once: an RSA key takes a while.
const P256 = ec("P-256");
const APPLE = pem(P256.privateKey);
const OTHER_APPLE = pem(ec("P-256").privateKey);
const RSA = rsa(2048);
const LARGE_RSA = rsa(4096);
const ENCRYPTED = P256.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "made-up" }).toString();

const EMAIL = "push@example-app.iam.gserviceaccount.com";
const account = (change: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "service_account",
    project_id: "example-app",
    private_key_id: "0a1b2c",
    private_key: RSA,
    client_email: EMAIL,
    client_id: "1",
    token_uri: "https://example.com/elsewhere",
    ...change,
  });

const KEY_ID = "ABCDE12345";
const TEAM_ID = "TEAM123456";
const IDS = ["--key-id", KEY_ID, "--team-id", TEAM_ID];
const PRODUCTION = [...IDS, "--environment", "production"];
const BOTH = [...IDS, "--environment", "both"];

/** A store whose writes or removals under one name fail. */
class Store extends FakeSecretStore {
  failsOn: string | undefined;
  private check(name: string): void {
    if (name === this.failsOn) throw new Refusal("the made-up store refused this one");
  }
  override async write(name: string, value: string): Promise<{ readonly replaced: boolean }> {
    this.check(name);
    return super.write(name, value);
  }
  override async delete(name: string): Promise<boolean> {
    this.check(name);
    return super.delete(name);
  }
}

const network = vi.fn(async () => {
  throw new Error("a request was sent");
});
beforeEach(() => void vi.stubGlobal("fetch", network));
afterEach(() => {
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

/** The command as the owner runs it, on a machine of its own. */
async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const dir = join(paths.configDir, "zz-downloads");
  await mkdir(dir);
  const data = new FakeSecretData();
  const store = new Store(data);
  const run = vi.fn(async () => {
    throw new Error("a program was started");
  });
  const all: string[] = [];
  const klyro = async (argv: readonly string[], env: Record<string, string> = {}) => {
    const result = { out: "", err: "", code: 0, error: undefined as Error | undefined };
    const deps: ProgramDeps = {
      env,
      paths,
      run,
      clock: new FakeClock(),
      cwd: dir,
      secretStore: store,
      out: (text) => void (result.out += text),
      err: (text) => void (result.err += text),
      fail: () => void (result.code = 1),
      interactive: async () => 0,
      atTerminal: () => true,
    };
    // Whatever commander writes by itself counts too.
    const direct = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")].map((spy) =>
      spy.mockImplementation((text) => {
        result.err += String(text);
        return true;
      }),
    );
    try {
      await buildProgram(deps).parseAsync(["node", "klyro", "push", ...argv]);
    } catch (error) {
      result.error = error as Error;
      result.err += `klyro: ${result.error.message}\n`;
      all.push(`${result.error.stack}${JSON.stringify(result.error)}${String(result.error.cause)}`);
      result.code = 1;
    } finally {
      for (const spy of direct) spy.mockRestore();
    }
    all.push(result.out, result.err);
    expect(run).not.toHaveBeenCalled();
    return result;
  };
  const file = async (text: string | Buffer, name = "zz-key-file"): Promise<string> => {
    await writeFile(join(dir, name), text, { mode: 0o640 });
    return name;
  };
  const activity = () => readFile(join(paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "");
  const lines = async () => (await activity()).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
  const setApple = async (text: string, ...options: string[]) => klyro(["setup", "apple", await file(text), ...options]);
  const setGoogle = async (text: string) => klyro(["setup", "google", await file(text)]);
  const json = async () => JSON.parse((await klyro(["status", "--json"])).out) as unknown;
  return { dir, data, store, klyro, file, activity, lines, setApple, setGoogle, json, all };
}

/** Every line of a key that is not its PEM frame. */
const linesOf = (key: string) => key.split("\n").filter((line) => line !== "" && !line.startsWith("-----"));

describe("klyro push setup apple", () => {
  it("stores the key for the one environment named, exported again and with exactly its fields", async () => {
    const w = await world();
    const set = await w.setApple(`\n${APPLE.replaceAll("\n", "\r\n")}\n`, ...PRODUCTION);
    expect(set).toMatchObject({ code: 0, err: "" });
    expect(set.out).toMatch(/still holds the key in the clear.*password manager.*only once/s);
    expect([...w.data.values.keys()]).toEqual([PUSH_SECRETS.production]);
    expect(JSON.parse(w.data.values.get("klyro-push-apple-production") ?? "")).toEqual({ version: 1, keyId: KEY_ID, teamId: TEAM_ID, topic: "sh.klyro.app", privateKey: APPLE });
    const status = await w.klyro(["status"]);
    expect(status).toMatchObject({ code: 0, err: "" });
    expect(status.out).toBe(`Apple production: set, key id ${KEY_ID}, team id ${TEAM_ID}, topic sh.klyro.app\nApple sandbox: not set\nGoogle: not set\n`);
  });

  it("stores the same key twice for both, with the topic given", async () => {
    const w = await world();
    expect((await w.setApple(APPLE, ...BOTH, "--topic", "com.example.my-app")).code).toBe(0);
    expect([...w.data.values.keys()]).toEqual(["klyro-push-apple-production", "klyro-push-apple-sandbox"]);
    expect(w.data.values.get(PUSH_SECRETS.production)).toBe(w.data.values.get(PUSH_SECRETS.sandbox));
    expect(await w.json()).toMatchObject({ apple: { production: { topic: "com.example.my-app" }, sandbox: { topic: "com.example.my-app" } } });
  });

  it("replaces a key set before", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    const again = await w.setApple(OTHER_APPLE, "--key-id", "ZYXWV98765", "--team-id", TEAM_ID, "--environment", "production");
    expect(again.out).toContain("is replaced");
    expect(await w.json()).toMatchObject({ apple: { production: { state: "set", keyId: "ZYXWV98765" } } });
    expect(w.data.values.get(PUSH_SECRETS.production)).toContain(linesOf(OTHER_APPLE)[0]);
  });

  it.each<[string, () => string, RegExp]>([
    ["no PEM", () => "zz-no-pem", /exactly one private key in PEM form/],
    ["an empty file", () => "", /exactly one private key in PEM form/],
    ["a PEM frame around no key", () => "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n", /exactly one private key in PEM form/],
    ["an RSA key", () => RSA, /curve P-256/],
    ["a key on another curve", () => pem(ec("P-384").privateKey), /curve P-256/],
    ["a key on secp256k1", () => pem(ec("secp256k1").privateKey), /curve P-256/],
    ["a key in another PEM form", () => P256.privateKey.export({ type: "sec1", format: "pem" }).toString(), /PKCS#8/],
    ["a key with a passphrase", () => ENCRYPTED, /no passphrase/],
    ["a public key", () => P256.publicKey.export({ type: "spki", format: "pem" }).toString(), /exactly one private key in PEM form/],
    ["two keys", () => APPLE + OTHER_APPLE, /exactly one private key in PEM form/],
    ["text before the key", () => `zz-note\n${APPLE}`, /nothing beside it/],
    ["text after the key", () => `${APPLE}zz-note\n`, /nothing beside it/],
  ])("refuses %s", async (_, text, rule) => {
    const w = await world();
    const refused = await w.setApple(text(), ...BOTH);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toMatch(rule);
    expect(refused.error).toBeInstanceOf(InvalidRequest);
    expect([w.data.values.size, await w.activity()]).toEqual([0, ""]);
  });

  it.each<[string, string[], RegExp]>([
    ["a key id of 9 characters", ["--key-id", "ABCDE1234", "--team-id", TEAM_ID, "--environment", "both"], /key id .* 10 characters/],
    ["no key id", ["--team-id", TEAM_ID, "--environment", "both"], /key id .* 10 characters/],
    ["a key id with a line end", ["--key-id", `${KEY_ID}\n`, "--team-id", TEAM_ID, "--environment", "both"], /key id .* 10 characters/],
    ["a team id with a lowercase letter", ["--key-id", KEY_ID, "--team-id", "TEAM12345a", "--environment", "both"], /team id .* capital letters/],
    ["no team id", ["--key-id", KEY_ID, "--environment", "both"], /team id .* 10 characters/],
    ...["app", ".sh.app", "sh.app.", "sh..app", "sh.klyro app", "sh.klyro.\u001bapp", "", `a.${"b".repeat(254)}`].map((topic): [string, string[], RegExp] => [`the topic ${JSON.stringify(topic).slice(0, 20)}`, [...BOTH, "--topic", topic], /topic .* bundle id/]),
    ["no environment", IDS, /--environment must be production, sandbox or both/],
    ["another environment", [...IDS, "--environment", "staging"], /--environment must be production, sandbox or both/],
  ])("refuses %s", async (_, options, rule) => {
    const w = await world();
    const refused = await w.setApple(APPLE, ...options);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toMatch(rule);
    expect(w.data.values.size).toBe(0);
  });

  it("takes a topic of 255 characters", async () => {
    const w = await world();
    expect((await w.setApple(APPLE, ...BOTH, "--topic", `a.${"b".repeat(253)}`)).code).toBe(0);
  });

  it("says what is stored when the second write of both fails, and the old sandbox key stays", async () => {
    const w = await world();
    await w.setApple(APPLE, ...BOTH);
    w.store.failsOn = PUSH_SECRETS.sandbox;
    const half = await w.setApple(OTHER_APPLE, "--key-id", "ZYXWV98765", "--team-id", TEAM_ID, "--environment", "both");
    expect(half.code).toBe(1);
    expect(half.error).not.toBeInstanceOf(Refusal);
    expect(half.error?.message).toMatch(/stored for production, and was not stored for sandbox; a sandbox key set before is still there.*made-up store refused/);
    expect(await w.json()).toMatchObject({ apple: { production: { keyId: "ZYXWV98765" }, sandbox: { keyId: KEY_ID } } });
    expect((await w.lines()).at(-1)).toMatchObject({ action: "push setup apple", ok: false });
  });

  it("stores nothing for sandbox when the first write of both fails", async () => {
    const w = await world();
    w.store.failsOn = PUSH_SECRETS.production;
    const failed = await w.setApple(APPLE, ...BOTH);
    expect(failed).toMatchObject({ code: 1, out: "", err: "klyro: the made-up store refused this one\n" });
    expect(w.data.values.size).toBe(0);
  });
});

describe("klyro push setup google", () => {
  it("stores exactly the five fields, and status shows the project and the address", async () => {
    const w = await world();
    const set = await w.setGoogle(account());
    expect(set).toMatchObject({ code: 0, err: "" });
    expect(set.out).toMatch(/still holds the key in the clear.*password manager/s);
    expect([...w.data.values.keys()]).toEqual(["klyro-push-google"]);
    expect(JSON.parse(w.data.values.get(PUSH_SECRETS.google) ?? "")).toEqual({ version: 1, projectId: "example-app", clientEmail: EMAIL, privateKeyId: "0a1b2c", privateKey: RSA });
    expect((await w.klyro(["status"])).out).toContain(`Google: set, project example-app, service account ${EMAIL}\n`);
  });

  it("stores a key of 4096 bits with the longest fields", async () => {
    const w = await world();
    const email = `${"a".repeat(254 - "@x.gserviceaccount.com".length)}@x.gserviceaccount.com`;
    expect((await w.setGoogle(account({ private_key: LARGE_RSA, client_email: email, private_key_id: "f".repeat(128) }))).code).toBe(0);
    expect(isSecretValue(w.data.values.get(PUSH_SECRETS.google) ?? "")).toBe(true);
  });

  it.each<[string, () => string, RegExp]>([
    ["no JSON", () => "zz-{", /JSON file of a Google service account/],
    ["a list", () => "[]", /JSON file of a Google service account/],
    ["null", () => "null", /JSON file of a Google service account/],
    ["another type", () => account({ type: "authorized_user" }), /`type`/],
    ["no key", () => account({ private_key: undefined }), /`private_key` .* PEM form/],
    ["a key that is no text", () => account({ private_key: 1 }), /`private_key` .* PEM form/],
    ["text beside the key", () => account({ private_key: `${RSA}zz-note` }), /nothing beside it/],
    ["two keys", () => account({ private_key: RSA + RSA }), /exactly one private key/],
    ["a key with a passphrase", () => account({ private_key: ENCRYPTED }), /no passphrase/],
    ["an RSA key of 1024 bits", () => account({ private_key: rsa(1024) }), /2048 to 4096 bits/],
    ["an RSA-PSS key", () => account({ private_key: pem(generateKeyPairSync("rsa-pss", { modulusLength: 2048 }).privateKey) }), /not RSA-PSS/],
    ["an EC key", () => account({ private_key: APPLE }), /must be an RSA key/],
    ["an address of another domain", () => account({ client_email: "push@example.com" }), /`client_email`/],
    ["an address whose domain only holds Google's", () => account({ client_email: "push@x.gserviceaccount.com.example.com" }), /`client_email`/],
    ["an address with an escape character", () => account({ client_email: `\u001b[2J${EMAIL}` }), /`client_email`/],
    ["an address with a line end", () => account({ client_email: `${EMAIL}\n` }), /`client_email`/],
    ["an address with two @", () => account({ client_email: `a@${EMAIL}` }), /`client_email`/],
    ["an address of 255 characters", () => account({ client_email: `${"a".repeat(255 - "@x.gserviceaccount.com".length)}@x.gserviceaccount.com` }), /`client_email`/],
    ...["short", "1example", "example-", "Example-app", "a".repeat(31), "exam\u001bple"].map((id): [string, () => string, RegExp] => [`the project ${JSON.stringify(id)}`, () => account({ project_id: id }), /`project_id`/]),
    ["no key id", () => account({ private_key_id: undefined }), /`private_key_id`/],
    ["a key id with a hyphen", () => account({ private_key_id: "a-b" }), /`private_key_id`/],
  ])("refuses %s", async (_, text, rule) => {
    const w = await world();
    const refused = await w.setGoogle(text());
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toMatch(rule);
    expect([w.data.values.size, await w.activity()]).toEqual([0, ""]);
    expect(w.all.join("")).not.toMatch(/zz-|\u001b/);
  });
});

describe("the file", () => {
  const SETUPS = [
    ["apple", APPLE, BOTH],
    ["google", account(), []],
  ] as const;

  it.each(SETUPS)("of %s is refused when it is missing, no regular file or too large", async (kind, good, options) => {
    const w = await world();
    await mkdir(join(w.dir, "zz-folder"));
    execFileSync("mkfifo", [join(w.dir, "zz-pipe")]);
    await w.file(good + " ".repeat(16 * 1024 + 1 - good.length), "zz-large");
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      ["zz-missing", /the file does not exist/],
      ["zz-folder", /must be a regular file/],
      ["zz-pipe", /must be a regular file/],
      ["zz-large", /at most 16 KiB/],
      ["zz-\0", /cannot be opened/],
    ];
    for (const [name, rule] of cases) {
      const refused = await w.klyro(["setup", kind, name, ...options]);
      expect(refused, name).toMatchObject({ code: 1, out: "" });
      expect(refused.err, name).toMatch(rule);
    }
    expect(w.data.values.size).toBe(0);
    expect(w.all.join("")).not.toContain("zz-");
  });

  it.each(SETUPS)("of %s is read through a link, up to 16 KiB, and stays as it was", async (kind, good, options) => {
    const w = await world();
    const file = join(w.dir, await w.file(good + " ".repeat(16 * 1024 - good.length)));
    await chmod(file, 0o440);
    await symlink(file, join(w.dir, "zz-link"));
    const look = async () => {
      const { mode, ino, size, mtimeMs } = await stat(file);
      return { mode, ino, size, mtimeMs, text: await readFile(file, "utf8"), names: await readdir(w.dir) };
    };
    const before = await look();
    for (const argv of [["setup", kind, "zz-link", ...options], ["setup", kind, file, ...options], ["status"], ["remove", kind], ["setup", kind, file, "--zz-unknown"]]) {
      await w.klyro(argv);
      expect(await look(), argv[0]).toEqual(before);
    }
    expect(w.all.join("")).not.toContain("zz-");
  });
});

describe("klyro push remove", () => {
  it("removes one environment and leaves the other", async () => {
    const w = await world();
    await w.setApple(APPLE, ...BOTH);
    expect(await w.klyro(["remove", "apple", "--environment", "sandbox"])).toMatchObject({ code: 0, out: "The Apple sandbox key is removed.\n", err: "" });
    expect([...w.data.values.keys()]).toEqual([PUSH_SECRETS.production]);
  });

  it("removes both when no environment is named, and says what was not set", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    expect(await w.klyro(["remove", "apple"])).toMatchObject({ code: 0, out: "The Apple production key is removed.\nNo Apple sandbox key is set.\n" });
    await w.setGoogle(account());
    expect(await w.klyro(["remove", "google"])).toMatchObject({ code: 0, out: "The Google key is removed.\n" });
    expect(await w.klyro(["remove", "google"])).toMatchObject({ code: 0, out: "No Google key is set.\n" });
    expect(w.data.values.size).toBe(0);
  });

  it("refuses another environment", async () => {
    const w = await world();
    await w.setApple(APPLE, ...BOTH);
    expect((await w.klyro(["remove", "apple", "--environment", "staging"])).err).toContain("--environment must be");
    expect(w.data.values.size).toBe(2);
  });

  it("says which one was removed when the second removal fails", async () => {
    const w = await world();
    await w.setApple(APPLE, ...BOTH);
    w.store.failsOn = PUSH_SECRETS.sandbox;
    const half = await w.klyro(["remove", "apple"]);
    expect(half.code).toBe(1);
    expect(half.error?.message).toMatch(/^the Apple production key is removed, and the sandbox key was not removed\. .*made-up store refused/);
    expect([...w.data.values.keys()]).toEqual([PUSH_SECRETS.sandbox]);
    expect((await w.klyro(["remove", "apple"])).error?.message).toMatch(/^no Apple production key was set, and the sandbox key was not removed/);
  });
});

describe("klyro push status", () => {
  it("says that nothing is set", async () => {
    const w = await world();
    const status = await w.klyro(["status"]);
    expect(status).toMatchObject({ code: 0, err: "" });
    expect(status.out).toMatch(/^No push key is set\./);
    expect(await w.json()).toEqual({ apple: { production: { state: "none" }, sandbox: { state: "none" } }, google: { state: "none" } });
  });

  it("prints each of the three states as JSON, without a key", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    await w.store.write(PUSH_SECRETS.google, "a made-up value");
    const { out, code } = await w.klyro(["status", "--json"]);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toEqual({
      apple: { production: { state: "set", keyId: KEY_ID, teamId: TEAM_ID, topic: "sh.klyro.app" }, sandbox: { state: "none" } },
      google: { state: "problem", message: expect.stringContaining("`klyro push setup google <service-account.json>`") },
    });
    await w.setGoogle(account());
    expect(await w.json()).toMatchObject({ google: { state: "set", projectId: "example-app", clientEmail: EMAIL } });
    expect(((await w.json()) as { google: object }).google).not.toHaveProperty("privateKeyId");
  });

  const stored = { version: 1, keyId: KEY_ID, teamId: TEAM_ID, topic: "sh.klyro.app", privateKey: APPLE };
  it.each<[string, string]>([
    ["no JSON", "zz-no-json-here"],
    ["another version", JSON.stringify({ ...stored, version: 2 })],
    ["an extra field", JSON.stringify({ ...stored, zz: "zz-extra" })],
    ["a missing field", JSON.stringify({ ...stored, teamId: undefined })],
    ["a key of another kind", JSON.stringify({ ...stored, privateKey: RSA })],
    ["a damaged key", JSON.stringify({ ...stored, privateKey: "zz-damaged" })],
    ["a key id with an escape", JSON.stringify({ ...stored, keyId: "zz-\u001b[2J" })],
  ])("shows a stored value with %s as a problem, and the others as they are", async (_, value) => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    await w.setGoogle(account());
    await w.store.write(PUSH_SECRETS.sandbox, value);
    const status = await w.klyro(["status"]);
    expect(status.code).toBe(1);
    const [production, sandbox, google] = status.out.split("\n");
    expect(production).toContain(`set, key id ${KEY_ID}`);
    expect(sandbox).toBe("Apple sandbox: problem: the stored key cannot be used; set it again with `klyro push setup apple <file.p8> --key-id <id> --team-id <id> --environment sandbox`");
    expect(google).toContain("set, project example-app");
    expect(await w.json()).toMatchObject({ apple: { production: { state: "set" }, sandbox: { state: "problem" } }, google: { state: "set" } });
    expect(w.all.join("")).not.toMatch(/zz-|\u001b/);
  });

  it("shows a Google value with an Apple key as a problem", async () => {
    const w = await world();
    await w.store.write(PUSH_SECRETS.google, JSON.stringify({ version: 1, projectId: "example-app", clientEmail: EMAIL, privateKeyId: "0a1b2c", privateKey: APPLE }));
    expect(await w.json()).toMatchObject({ google: { state: "problem" } });
  });
});

describe("the reader", () => {
  it("gives each key as a private key object with its public parts", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    await w.setGoogle(account());
    const { apple, google } = await readPushCredentials(w.store);
    if (apple.production.state !== "set" || google.state !== "set") throw new Error("both are set");
    expect(pem(apple.production.key)).toBe(APPLE);
    expect(pem(google.key)).toBe(RSA);
    expect(google.privateKeyId).toBe("0a1b2c");
    expect(apple.sandbox).toEqual({ state: "none" });
  });

  it("rejects with the store's own error when the store cannot be read", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    w.data.failure = "locked";
    const own = await w.store.readAll().catch((error: Error) => error.message);
    await expect(readPushCredentials(w.store)).rejects.toThrow(String(own));
    for (const argv of [["status"], ["status", "--json"], ["remove", "apple"], ["remove", "google"]]) {
      const result = await w.klyro(argv);
      expect(result, argv.join(" ")).toMatchObject({ code: 1, out: "", err: `klyro: ${String(own)}\n` });
      expect(result.err).not.toMatch(/not set|No .* set/);
    }
  });
});

describe("a value for the store", () => {
  it("is refused over the store's limit, without a part of it", () => {
    const fields = (length: number) => ({ version: 1, privateKey: "z".repeat(length) });
    const frame = storedValue(fields(1)).length - 1;
    expect(storedValue(fields(MAX_SECRET_LENGTH - frame))).toHaveLength(MAX_SECRET_LENGTH);
    expect(() => storedValue(fields(MAX_SECRET_LENGTH - frame + 1))).toThrow(/^the key with its fields must fit in the 8192 characters the secret store takes; nothing was stored$/);
  });
});

describe("the key's text", () => {
  it.each([
    ["Apple's", APPLE],
    ["Google's", RSA],
  ])("%s is in no output, error or activity line, wherever it was typed", async (_, key) => {
    const w = await world();
    const file = await w.file(key === APPLE ? key : account());
    const oneLine = key.replaceAll("\n", " ");
    const body = linesOf(key).join("");
    const kinds = ["apple", "google"] as const;
    for (const typed of [key, oneLine, body, `--${body}`]) {
      const calls: string[][] = [
        [typed],
        ["setup", typed],
        ["remove", typed],
        ["status", typed],
        ["status", `--${typed}`],
        ["remove", "apple", "--environment", typed],
        ...kinds.flatMap((kind) => [
          ["setup", kind, typed, ...(kind === "apple" ? BOTH : [])],
          ["setup", kind, file, typed],
          ["setup", kind, file, `--${typed}`],
          ["setup", kind, file, `--zz-unknown=${typed}`],
          ["remove", kind, typed],
        ]),
        ["setup", "apple", file, "--team-id", TEAM_ID, "--environment", "both", "--key-id", typed],
        ["setup", "apple", file, "--key-id", KEY_ID, "--environment", "both", "--team-id", typed],
        ["setup", "apple", file, ...BOTH, "--topic", typed],
        ["setup", "apple", file, ...IDS, "--environment", typed],
      ];
      for (const [at, argv] of calls.entries()) {
        const result = await w.klyro(argv);
        expect(result.code, `call ${at}`).toBe(1);
      }
    }
    expect(w.data.values.size).toBe(0);
    // The same with a store that works, one that fails, and one that fails halfway.
    const good = async () => {
      if (key === APPLE) await w.klyro(["setup", "apple", file, ...BOTH]);
      else await w.klyro(["setup", "google", file]);
      await w.klyro(["status"]);
      await w.klyro(["status", "--json"]);
    };
    await good();
    w.store.failsOn = key === APPLE ? PUSH_SECRETS.sandbox : PUSH_SECRETS.google;
    await good();
    w.data.failure = key;
    await good();
    const everything = w.all.join("\n") + (await w.activity());
    for (const line of linesOf(key)) expect(everything).not.toContain(line);
    expect(everything).not.toContain(w.dir);
    expect(everything).not.toContain("zz-");
    expect(everything).not.toContain("BEGIN");
  });

  it("is not in the refusal of an unknown word, which is one fixed text", async () => {
    const w = await world();
    for (const argv of [["zz-typed"], ["setup", "zz-typed"], ["setup", "google"], ["setup", "google", "a", "zz-typed"], ["status", "--zz-typed"], ["setup", "apple", "a", "--key-id"]]) {
      expect((await w.klyro(argv)).error?.message, argv.join(" ")).toBe(PUSH_USAGE);
    }
  });
});

describe("help", () => {
  it.each<[string, string[], number]>([
    ["the group alone", [], 1],
    ["--help", ["--help"], 0],
  ])("of %s ends as for every other command, with the list of commands", async (_, argv, code) => {
    const w = await world();
    const exit = vi.spyOn(process, "exit").mockImplementation((given) => {
      throw new Error(`exit ${given}`);
    });
    try {
      const help = await w.klyro(argv);
      expect(help.error?.message).toBe(`exit ${code}`);
      for (const command of ["setup", "status", "remove"]) expect(help.err).toContain(command);
      expect(help.err).not.toContain(PUSH_USAGE);
    } finally {
      exit.mockRestore();
    }
  });
});

describe("the activity log", () => {
  it("has a line without a subject for each change, and none for a read", async () => {
    const w = await world();
    await w.setApple(APPLE, ...PRODUCTION);
    await w.setGoogle(account());
    await w.klyro(["status"]);
    await w.klyro(["remove", "apple"]);
    await w.klyro(["remove", "google"]);
    const lines = await w.lines();
    expect(lines.map(({ action, ok }) => [action, ok])).toEqual([["push setup apple", true], ["push setup google", true], ["push remove apple", true], ["push remove google", true]]);
    for (const line of lines) expect(line).not.toHaveProperty("subject");
  });
});

describe("a Klyro session", () => {
  it.each<[string, Record<string, string>]>([
    ["KLYRO_ROLE", { KLYRO_ROLE: "manager" }],
    ["KLYRO_SESSION", { KLYRO_SESSION: "klyro-worker-x" }],
    ["an empty KLYRO_ROLE", { KLYRO_ROLE: "" }],
    ["an empty KLYRO_SESSION", { KLYRO_SESSION: "" }],
  ])("with %s is refused before the file or the store is read", async (_, env) => {
    const w = await world();
    await w.setApple(APPLE, ...BOTH);
    const before = new Map(w.data.values);
    const reads = w.data.reads;
    for (const argv of [["setup", "apple", "zz-missing", "--key-id", "x"], ["setup", "google", "zz-missing"], ["status"], ["status", "--json"], ["remove", "apple", "--environment", "x"], ["remove", "google"]]) {
      const refused = await w.klyro(argv, env);
      expect(refused.error, argv.join(" ")).toBeInstanceOf(Refusal);
      expect(refused, argv.join(" ")).toMatchObject({ out: "", err: `klyro: ${PUSH_OWNER_ONLY}\n` });
    }
    expect(w.data.reads).toBe(reads);
    expect(w.data.values).toEqual(before);
  });
});
