import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { type Runner, type RunResult, TIMED_OUT } from "../exec.js";
import { flushToDisk, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { type Env, resolvePaths } from "../paths.js";
import { Refusal } from "../refusal.js";
import { DEFAULT_TEMP_ROOTS, PROGRAM_FOLDERS, safeCommand, safePath, sessionWritableRoots } from "../runtime-command.js";
import { AGE_PRIVATE_KEY, cannotTell, type Keychain, openKeychain } from "./keychain.js";
import { checkReplace, checkSecretName, checkSecretValue, isSecretValue, type KeyRotation, SECRET_NAME, type SecretStore } from "./store.js";

/**
 * The first secret store (SPEC "The secret store"): one file SOPS encrypts to
 * an age key that is in the OS keychain. Klyro does no cryptography of its
 * own here. A value and the key are in memory and in pipes only, and no text
 * of a program Klyro starts is repeated, since it could hold either.
 */

export interface SopsAgeDeps {
  readonly configDir: string;
  /** Klyro's state folder, which holds every worktree. */
  readonly stateDir: string;
  readonly env: Env;
  readonly run: Runner;
  readonly clock: Clock;
  readonly platform: NodeJS.Platform;
  /** The account's real home folder, never `$HOME`. */
  readonly home: string;
  /** `sessions.sandbox.writable`. */
  readonly writable: () => Promise<readonly string[]>;
  readonly tempRoots?: readonly string[] | undefined;
  /** The folders the programs are looked for in before the caller's `PATH`; `PROGRAM_FOLDERS`, unless a test passes its own. */
  readonly programFolders?: readonly string[] | undefined;
}

export const STORE_FILE = "secrets.sops.json";
/** The encrypted text while Klyro checks it. Its name ends in .json, which tells SOPS the format; the lock keeps it to one writer. */
const CANDIDATE_FILE = ".secrets.next.sops.json";
const RUN_FOLDER = ".secret-run-";
/** The first release that encrypts from standard input and has SOPS_AGE_KEY_CMD. */
const MIN_SOPS = "3.10.0";
/** The limit of each run of `sops` and `age-keygen`: SOPS asks the keychain for the key, which may ask the owner to unlock it. */
const PROGRAM_TIMEOUT_MS = 2 * 60_000;
const LOCK_WAIT_MS = 5 * 60_000;

/** An X25519 recipient, in bech32's own letters: another `1` in it would make SOPS start an age plugin of that name. */
const RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;

const encrypted = z.string().regex(/^ENC\[.+\]$/);
/** A field that says nothing: absent, null, empty, zero or false. */
const none = z.union([z.null(), z.literal(""), z.literal(0), z.literal(false), z.tuple([])]);
/**
 * The store file, and what SOPS returns before it becomes the file. Any other
 * field of the metadata must say nothing: it could be a key of another type,
 * a key group, or a rule that leaves values in clear.
 */
const storeSchema = z.strictObject({
  values: z.record(z.string().regex(SECRET_NAME), encrypted),
  sops: z
    .object({
      age: z.tuple([z.strictObject({ recipient: z.string().regex(RECIPIENT), enc: z.string().min(1) })]),
      lastmodified: z.string(),
      mac: encrypted,
      version: z.string(),
      // SOPS's own default. No name can end in it, as names have no underscore.
      unencrypted_suffix: z.union([z.literal("_unencrypted"), none]).optional(),
    })
    .catchall(none),
});
const plainSchema = z.strictObject({ values: z.record(z.string().regex(SECRET_NAME), z.string().refine(isSecretValue)) });

interface StoreFile {
  readonly recipient: string;
  readonly names: readonly string[];
}

/** The text as the schema reads it, or undefined. An error of the parsers is dropped: it can quote the text. */
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

function parseStore(text: string): StoreFile | undefined {
  const data = parsed(storeSchema, text);
  return data === undefined ? undefined : { recipient: data.sops.age[0].recipient, names: Object.keys(data.values).sort() };
}

const sameNames = (a: readonly string[], b: Iterable<string>): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const sameValues = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean =>
  sameNames([...a.keys()], b.keys()) && [...b].every(([name, value]) => a.get(name) === value);

/** Whether a value is in the text, as it is or as JSON writes it. */
function holdsValue(text: string, values: Iterable<string>): boolean {
  // Written again, the text has one spelling: SOPS may write a character as an escape.
  const texts = [text, JSON.stringify(JSON.parse(text))];
  return [...values].some((value) => [value, JSON.stringify(value).slice(1, -1)].some((form) => texts.some((t) => t.includes(form))));
}

/** Whether what `sops --version` printed names `MIN_SOPS` or newer. */
function isRecentSops(stdout: string): boolean {
  const [, major, minor] = /^sops v?(\d{1,6})\.(\d{1,6})\./.exec(stdout) ?? [];
  return Number(major) > 3 || (Number(major) === 3 && Number(minor) >= 10);
}

/** Klyro's own refusal: that of `safeCommand` names a runtime's setting. */
const notFound = (name: string, install: string): Refusal =>
  new Refusal(`${name} was not found in the usual system folders or on PATH, outside the folders a session can write. ${install}, and try again; nothing was changed`);

/** Where the programs are looked for. */
interface Folders {
  /** The folders in Klyro's order, without those a session can write; also the `PATH` the programs get. */
  readonly path: string;
  /** The folders a session can write. */
  readonly roots: readonly string[];
}

/** The programs of one command, each in a folder no session can write. */
interface Tools extends Folders {
  readonly sops: string;
  readonly keychain: Keychain;
}

export class SopsAgeStore implements SecretStore {
  readonly file: string;

  constructor(private readonly deps: SopsAgeDeps) {
    this.file = join(deps.configDir, STORE_FILE);
  }

  /** From the file alone: SOPS leaves names readable, so this needs no key and starts no program. */
  async list(): Promise<string[]> {
    this.checkPlatform();
    return [...((await this.current())?.names ?? [])];
  }

  async read(name: string): Promise<string | undefined> {
    checkSecretName(name);
    return this.locked(async () => {
      const current = await this.current();
      if (current?.names.includes(name) !== true) return undefined;
      return (await this.open(await this.tools(), current)).get(name);
    });
  }

  /** One decryption, however many values there are. */
  async readAll(): Promise<ReadonlyMap<string, string>> {
    return this.locked(async () => {
      const current = await this.current();
      return current === undefined || current.names.length === 0 ? new Map<string, string>() : this.open(await this.tools(), current);
    });
  }

  async write(name: string, value: string, replace?: boolean): Promise<{ readonly replaced: boolean }> {
    checkSecretName(name);
    checkSecretValue(value);
    return this.locked(async () => {
      const current = await this.current();
      const tools = await this.tools();
      const values = current === undefined ? new Map<string, string>() : await this.open(tools, current);
      const replaced = values.has(name);
      if (replace !== undefined) checkReplace(name, replaced, replace);
      const recipient = current?.recipient ?? (await this.makeKey(tools));
      await this.save(tools, recipient, values.set(name, value));
      return { replaced };
    });
  }

  async delete(name: string): Promise<boolean> {
    checkSecretName(name);
    return this.locked(async () => {
      const current = await this.current();
      if (current?.names.includes(name) !== true) return false;
      const tools = await this.tools();
      const values = await this.open(tools, current);
      values.delete(name);
      await this.save(tools, current.recipient, values);
      return true;
    });
  }

  /**
   * The old key is removed last, once the file on the disk was read again and
   * decrypted with the new one. So a stop at any point leaves a store file
   * whose key is in the keychain.
   */
  async rotateKey(): Promise<KeyRotation> {
    return this.locked(async () => {
      const old = await this.current();
      if (old === undefined) return { state: "empty" };
      const tools = await this.tools();
      const values = await this.open(tools, old);
      const recipient = await this.makeKey(tools, old.recipient);
      await this.saveToNewKey(tools, { old: old.recipient, recipient }, values);
      const kept = await this.confirmNewKey(tools, recipient, values).catch(() => "unknown" as const);
      if (kept === "missing" && (await this.putBack(tools, old.recipient, values))) {
        throw new Refusal("The key was not rotated: the keychain did not keep the new key. The secrets are the same.");
      }
      if (kept !== "confirmed") return { state: "unconfirmed" };
      // The look-up alone decides, whatever the removal said.
      await tools.keychain.remove(old.recipient).catch(() => {});
      const left = await tools.keychain.find(old.recipient).catch(() => undefined);
      return left?.state === "missing" ? { state: "rotated" } : { state: "old-key-left", how: tools.keychain.removeCommand(old.recipient) };
    });
  }

  /** Saves the values to the new key. When that fails, the new key goes again, but only while the file still names the old one. */
  private async saveToNewKey(tools: Tools, keys: { readonly old: string; readonly recipient: string }, values: ReadonlyMap<string, string>): Promise<void> {
    try {
      await this.save(tools, keys.recipient, values);
    } catch (error) {
      const now = await this.current().catch(() => undefined);
      // The file was replaced, and only what came after it failed.
      if (now?.recipient === keys.recipient) return;
      if (now?.recipient === keys.old) await tools.keychain.remove(keys.recipient).catch(() => {});
      throw error;
    }
  }

  /** Whether the store file, once it is on the disk, opens with the new key to these values. Any error means that nobody can tell. */
  private async confirmNewKey(tools: Tools, recipient: string, values: ReadonlyMap<string, string>): Promise<"confirmed" | "missing" | "unknown"> {
    // Else a power loss could bring the old file back once its key is gone.
    await flushToDisk(this.deps.configDir);
    if ((await this.current())?.recipient !== recipient) return "unknown";
    const { state } = await tools.keychain.find(recipient);
    if (state !== "found") return state;
    const back = await this.decrypt(tools, this.file, recipient);
    return back !== undefined && sameValues(back, values) ? "confirmed" : "unknown";
  }

  /** Encrypts the values to the old key again; whether that worked. */
  private async putBack(tools: Tools, recipient: string, values: ReadonlyMap<string, string>): Promise<boolean> {
    try {
      await this.save(tools, recipient, values);
      await flushToDisk(this.deps.configDir);
      return true;
    } catch {
      return false;
    }
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    this.checkPlatform();
    return withLock(`${this.file}.lock`, { clock: this.deps.clock, waitMs: LOCK_WAIT_MS }, async () => {
      await this.clearLeftovers();
      return work();
    });
  }

  /** Removes what a command left that was stopped while a program ran, such as with Ctrl-C. Under the lock, no other command uses it. */
  private async clearLeftovers(): Promise<void> {
    const names = await readdir(this.deps.configDir);
    const left = names.filter((name) => name.startsWith(RUN_FOLDER) || name === CANDIDATE_FILE);
    await Promise.all(left.map((name) => rm(join(this.deps.configDir, name), { recursive: true, force: true })));
  }

  private checkPlatform(): void {
    if (this.deps.platform !== "darwin" && this.deps.platform !== "linux") throw new Refusal("Klyro stores secrets on macOS and Linux only");
  }

  /** The store file, checked; undefined when there is none. */
  private async current(): Promise<StoreFile | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const store = parseStore(text);
    if (store === undefined) throw new Refusal(`${this.file} is not a file Klyro wrote, or it was changed since: put back a copy of it, or move it away to start over; nothing was changed`);
    return store;
  }

  private async tools(): Promise<Tools> {
    const { run, platform, home } = this.deps;
    const folders = await this.folders();
    const sops = await this.recentSops(folders);
    const keychain = await openKeychain({
      run,
      platform,
      home,
      env: { ...this.baseEnv(folders.path), HOME: home },
      secretTool: () => this.program("secret-tool", folders, "Install it (the package libsecret-tools or libsecret), with a Secret Service such as GNOME Keyring"),
    });
    return { ...folders, sops, keychain };
  }

  /**
   * Klyro's own list first, then the rest of the caller's `PATH`: a session can
   * start this process, and must not choose by its order which program gets
   * the values. It can name another state folder too, so the default one, with
   * its worktrees, counts as writable whatever the caller says.
   */
  private async folders(): Promise<Folders> {
    const { env, home, stateDir, writable, tempRoots = DEFAULT_TEMP_ROOTS, programFolders = PROGRAM_FOLDERS } = this.deps;
    const roots = await sessionWritableRoots({ cwd: stateDir, stateDir, home, tempRoots, writable: [resolvePaths({}, home).stateDir, ...(await writable())] });
    const named = new Set([...programFolders, ...(env.PATH ?? "").split(delimiter)]);
    return { path: await safePath([...named].join(delimiter), roots), roots };
  }

  /** The files of that name, in the order of the folders, without one that a session could have planted. */
  private async *candidates(name: string, { path, roots }: Folders): AsyncGenerator<string> {
    for (const folder of path.split(delimiter)) {
      const found = await safeCommand(name, folder, roots, "");
      if ("file" in found) yield found.file;
    }
  }

  /** The file to start for a program that gets a value or the key. */
  private async program(name: string, folders: Folders, install: string): Promise<string> {
    for await (const file of this.candidates(name, folders)) return file;
    throw notFound(name, install);
  }

  /**
   * The first `sops` that is recent enough: an old package of the system does
   * not hide the one the owner installed. One that does not answer in time
   * ends the search, or a slow machine would move the choice to the caller.
   */
  private async recentSops(folders: Folders): Promise<string> {
    const asked = new Set<string>();
    let old: string | undefined;
    for await (const file of this.candidates("sops", folders)) {
      const real = await realpath(file);
      if (asked.has(real)) continue;
      asked.add(real);
      const { code, stdout } = await this.isolated(file, ["--disable-version-check", "--version"], folders.path);
      if (code === TIMED_OUT) throw new Refusal(`${file} did not say its version within ${PROGRAM_TIMEOUT_MS / 60_000} minutes. Try again, or install SOPS ${MIN_SOPS} or newer; nothing was changed`);
      if (code === 0 && isRecentSops(stdout)) return file;
      old ??= file;
    }
    if (old === undefined) throw notFound("sops", `Install SOPS ${MIN_SOPS} or newer, such as with \`brew install sops\``);
    throw new Refusal(`${old} is older than ${MIN_SOPS}, or does not say its version. Install SOPS ${MIN_SOPS} or newer, such as with \`brew upgrade sops\`, and try again; nothing was changed`);
  }

  /** What every program gets of the owner's environment. */
  private baseEnv(path: string): Env {
    const { env, platform } = this.deps;
    // What secret-tool needs to reach the Secret Service, also when SOPS starts it.
    const service = platform === "linux" ? (["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const).filter((name) => env[name] !== undefined) : [];
    return { PATH: path, LC_ALL: "C", ...Object.fromEntries(service.map((name) => [name, env[name]])) };
  }

  /**
   * Runs a program with an environment built from nothing, in a new, empty
   * folder that is also its home, so it finds no key or config file by
   * itself. The folder is in the config folder, which no session can write.
   */
  private async isolated(program: string, args: readonly string[], path: string, options: { readonly input?: string; readonly keyCommand?: string } = {}): Promise<RunResult> {
    const folder = await mkdtemp(join(this.deps.configDir, RUN_FOLDER));
    try {
      return await this.deps.run(program, args, {
        cwd: folder,
        env: { ...this.baseEnv(path), HOME: folder, XDG_CONFIG_HOME: folder, ...(options.keyCommand !== undefined ? { SOPS_AGE_KEY_CMD: options.keyCommand } : {}) },
        timeoutMs: PROGRAM_TIMEOUT_MS,
        ...(options.input !== undefined ? { input: options.input } : {}),
      });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  /** `--config /dev/null`: a `.sops.yaml` in a folder above could otherwise leave values in clear. */
  private sops(tools: Tools, args: readonly string[], options: { readonly input?: string; readonly keyCommand?: string }): Promise<RunResult> {
    return this.isolated(tools.sops, ["--config", "/dev/null", ...args], tools.path, options);
  }

  /**
   * Makes an age key and puts it in the keychain; returns its recipient once
   * it was read back. With `old`, the recipient in use, the new key replaces
   * that one: it must differ, reach the disk, and not stay after a failure.
   */
  private async makeKey(tools: Tools, old?: string): Promise<string> {
    const { path, keychain } = tools;
    const keygen = await this.program("age-keygen", tools, "Install age, such as with `brew install age`");
    // Newer releases of age make a post-quantum key unless asked not to; older ones do not know the flag and make an X25519 key.
    const classic = await this.isolated(keygen, ["-pq=false"], path);
    const { code, stdout } = classic.code === 0 ? classic : await this.isolated(keygen, [], path);
    const lines = stdout.split("\n");
    const key = lines.find((line) => AGE_PRIVATE_KEY.test(line));
    const recipient = lines.map((line) => line.replace(/^# public key: /, "")).find((line) => RECIPIENT.test(line));
    if (code !== 0 || key === undefined || recipient === undefined) throw new Refusal("age-keygen did not make a key; nothing was stored");
    if (recipient === old) throw new Refusal("age-keygen made no new key, but named the one in use; nothing was changed");
    try {
      await this.keepKey(keychain, recipient, key);
      if (old !== undefined) await keychain.flush();
    } catch (error) {
      if (old !== undefined) await keychain.remove(recipient).catch(() => {});
      throw error;
    }
    return recipient;
  }

  private async keepKey(keychain: Keychain, recipient: string, key: string): Promise<void> {
    await keychain.store(recipient, key);
    const back = await keychain.find(recipient);
    if (back.state === "unknown") throw cannotTell();
    if (back.state === "missing" || back.key !== key) throw new Refusal("the keychain did not keep the key of the secret store; nothing was stored");
  }

  /** The values of the store file, once its key is known to be there. */
  private async open(tools: Tools, { recipient, names }: StoreFile): Promise<Map<string, string>> {
    const { state } = await tools.keychain.find(recipient);
    if (state === "unknown") throw cannotTell();
    if (state === "missing") {
      throw new Refusal(`the key of ${this.file} is not in the keychain, and its values cannot be read without it; nothing was changed. To start over, move that file away and store each secret again with \`klyro secret set\``);
    }
    const values = await this.decrypt(tools, this.file, recipient);
    if (values === undefined || !sameNames(names, values.keys())) throw new Refusal(`sops could not decrypt ${this.file}; nothing was changed`);
    return values;
  }

  private async decrypt(tools: Tools, file: string, recipient: string): Promise<Map<string, string> | undefined> {
    const { code, stdout } = await this.sops(tools, ["decrypt", file], { keyCommand: tools.keychain.readCommand(recipient) });
    const plain = code === 0 ? parsed(plainSchema, stdout) : undefined;
    return plain === undefined ? undefined : new Map(Object.entries(plain.values));
  }

  /** Encrypts the values and puts them in the file's place, only once the encrypted text was checked and decrypted again. */
  private async save(tools: Tools, recipient: string, values: ReadonlyMap<string, string>): Promise<void> {
    const failed = () => new Refusal(`sops did not encrypt the secrets as Klyro asked; ${this.file} was not changed`);
    const input = JSON.stringify({ values: Object.fromEntries(values) });
    const { code, stdout: text } = await this.sops(tools, ["encrypt", "--filename-override", this.file, "--age", recipient], { input });
    const store = code === 0 ? parseStore(text) : undefined;
    if (store === undefined || store.recipient !== recipient || !sameNames(store.names, values.keys()) || holdsValue(text, values.values())) throw failed();
    const candidate = join(this.deps.configDir, CANDIDATE_FILE);
    try {
      await writeFileAtomic(candidate, text);
      const back = await this.decrypt(tools, candidate, recipient);
      if (back === undefined || !sameValues(back, values)) throw failed();
      await writeFileAtomic(this.file, text);
    } finally {
      await rm(candidate, { force: true });
    }
  }
}
