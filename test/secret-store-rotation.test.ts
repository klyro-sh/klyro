import { spawnSync } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runner, runProcess } from "../src/exec.js";
import { fakePair } from "./fake-secret-programs.js";
import { FakeClock } from "./helpers.js";
import { formsOf } from "./secret-store-contract.js";
import { type Platform, REAL, realWorld, world } from "./secret-store-world.js";

/**
 * `klyro secret rotate-key` (SPEC "The secret store"): what each failure and
 * a stop after each step leave. Every program and every file call that
 * changes or flushes something is a step with a label, and a test can act
 * before or after any of them.
 */

type Act = (label: string, nth: number) => unknown;

const steps = vi.hoisted(() => ({
  /** The labels of the steps while `on`. */
  seen: [] as string[],
  on: false,
  before: (() => undefined) as (label: string, nth: number) => unknown,
  after: (() => undefined) as (label: string, nth: number) => unknown,
  /** Kept, so that the handles of a stopped command are closed by the test and not by the garbage collector. */
  handles: [] as FileHandle[],
  async step<T>(label: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!this.on || label === undefined) return work();
    const nth = this.seen.filter((l) => l === label).length + 1;
    await this.before(label, nth);
    this.seen.push(label);
    const result = await work();
    await this.after(label, nth);
    return result;
  },
}));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  /** The path as a label names it, without what is random in it. */
  const named = (path: unknown) => String(path).replace(/^.*\//, "").replace(/^\.(.*)\.[0-9a-f]{12}\.tmp$/, "new $1").replace(/^\.secret-run-.*$/, "run folder");
  const lock = (path: unknown) => /\.lock$/.test(String(path));
  const label = (what: string, path: unknown) => (lock(path) ? undefined : `${what} ${named(path)}`);
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      steps.handles.push(handle);
      const sync = handle.sync.bind(handle);
      handle.sync = () => steps.step(label("sync", args[0]), sync);
      return handle;
    },
    rename: (from: string, to: string) => steps.step(label("rename to", to), () => real.rename(from, to)),
    rm: (...args: Parameters<typeof real.rm>) => steps.step(label("rm", args[0]), () => real.rm(...args)),
    mkdtemp: (prefix: string) => steps.step("make run folder", () => real.mkdtemp(prefix)),
  };
});

const V = 'made-up "value" & more/1';
const V2 = "another made-up value";
const V3 = "a third made-up value";
const OLD = fakePair(0);
const NEW = fakePair(1);
const ROTATED = "Rotated the key of the secret store. The secrets are the same.\n";
const UNCONFIRMED =
  "Klyro could not make sure that the new key opens the secret store. It removed no key: do not remove one by hand. Run `klyro secret rotate-key` again. Once that works, `SPEC.md` says how to find a key that was left.";

function reset(): void {
  steps.on = false;
  steps.seen.length = 0;
  steps.before = () => undefined;
  steps.after = () => undefined;
}

afterEach(async () => {
  reset();
  await Promise.all(steps.handles.splice(0).map((handle) => handle.close().catch(() => {})));
  vi.unstubAllEnvs();
});

/** What a program call does, and to which of the two keys. */
function programLabel(program: string, args: readonly string[], input = ""): string {
  const text = [...args, input].join(" ");
  const key = text.includes(OLD.recipient) ? " old" : text.includes(NEW.recipient) ? " new" : "";
  const name = basename(program);
  if (name === "sops") return args.includes("--version") ? "sops version" : args.includes("encrypt") ? `sops encrypt${key}` : `sops decrypt ${basename(args.at(-1)!)}`;
  if (name === "age-keygen") return "age-keygen";
  const verbs: Record<string, string> = { "-i": "store", "find-generic-password": "find", lookup: "find", "delete-generic-password": "remove", clear: "remove" };
  return `keychain ${verbs[args[0]!] ?? args[0]}${key}`;
}

/** A world with two secrets, whose next commands go step by step. */
async function stored(platform: Platform) {
  let run: Runner | undefined;
  const w = await world({ platform, run: (program, args, options) => steps.step(programLabel(program, args, options?.input), () => run!(program, args, options)) });
  run = w.fake.run;
  await w.store().write("a", V);
  await w.store().write("b", V2);
  const before = await readFile(w.file, "utf8");
  const accounts = () => [...w.fake.entries.keys()].map((id) => (id.endsWith(OLD.recipient) ? "old" : id.endsWith(NEW.recipient) ? "new" : id.slice(-62)));
  const drop = (which: typeof OLD) => {
    for (const id of [...w.fake.entries.keys()].filter((i) => i.endsWith(which.recipient))) w.fake.entries.delete(id);
  };
  const recipients = async () => (JSON.parse(await readFile(w.file, "utf8")) as { sops: { age: { recipient: string }[] } }).sops.age.map((a) => a.recipient);
  /** Every value as a new instance reads it. */
  const values = async () => {
    const read: Record<string, string | undefined> = {};
    for (const name of await w.store().list()) read[name] = await w.store().read(name);
    return read;
  };
  /** Rotates by the command, with the steps on. */
  const rotate = async (acts: { before?: Act; after?: Act } = {}) => {
    reset();
    Object.assign(steps, acts);
    steps.on = true;
    const result = await w.klyro(["rotate-key"]);
    const seen = [...steps.seen];
    reset();
    return { ...result, seen };
  };
  return { ...w, before, accounts, drop, recipients, values, rotate };
}

/** A command that waits for the lock lets the other one work. */
function busyClock(): FakeClock {
  const clock = new FakeClock();
  clock.sleep = () => new Promise((resolve) => setImmediate(resolve));
  return clock;
}

const SAME = { a: V, b: V2 };
const eio = () => {
  throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
};
/** Acts once, at the n-th step with the label. */
const at = (label: string, act: () => unknown, nth = 1): Act => (l, n) => (l === label && n === nth ? act() : undefined);

/** A process that has ended, as a killed command leaves its pid. */
const ENDED = spawnSync(process.execPath, ["-e", ""]).pid;

describe.each<Platform>(["darwin", "linux"])("klyro secret rotate-key on %s", (platform) => {
  const mac = platform === "darwin";
  const keychainProgram = mac ? "security" : "secret-tool";
  /** Whether a keychain call looks an entry up. */
  const looksUp = (args: readonly string[]) => ["find-generic-password", "lookup", "search"].includes(args[0]!);
  const removes = (args: readonly string[]) => ["delete-generic-password", "clear"].includes(args[0]!);

  it("moves the file and the keychain to a new key, twice, and keeps every value", async () => {
    const w = await stored(platform);
    const { out, error } = await w.rotate();
    expect(error).toBeUndefined();
    expect(out).toBe(
      `${ROTATED}A copy of the store file made before this cannot be opened any more. If the old key may have leaked, also replace each secret with \`klyro secret set\`: whoever has the key and an old copy can read the old values.\n`,
    );
    expect(await w.recipients()).toEqual([NEW.recipient]);
    expect(w.accounts()).toEqual(["new"]);
    expect(await w.config()).toEqual(["secrets.sops.json"]);
    expect(await w.values()).toEqual(SAME);
    expect((await w.klyro(["rotate-key"])).error).toBeUndefined();
    expect(await w.recipients()).toEqual([fakePair(2).recipient]);
    expect(w.accounts()).toEqual([fakePair(2).recipient]);
    expect(await w.values()).toEqual(SAME);
    expect(await w.activity()).toEqual([["secret rotate-key", undefined, true], ["secret rotate-key", undefined, true]]);
  });

  it("removes the old key only after the new one and the new file are safe", async () => {
    const w = await stored(platform);
    const { seen } = await w.rotate();
    const missing = mac ? [] : ["keychain search old"];
    expect(seen.filter((l) => !/run folder|sops version/.test(l))).toEqual([
      "keychain find old",
      "sops decrypt secrets.sops.json",
      "age-keygen",
      "keychain store new",
      "keychain find new",
      ...(mac ? ["sync login.keychain-db", "sync Keychains"] : []),
      "sops encrypt new",
      "sync new .secrets.next.sops.json",
      "rename to .secrets.next.sops.json",
      "sops decrypt .secrets.next.sops.json",
      "sync new secrets.sops.json",
      "rename to secrets.sops.json",
      "rm .secrets.next.sops.json",
      "sync config",
      "keychain find new",
      "sops decrypt secrets.sops.json",
      "keychain remove old",
      "keychain find old",
      ...missing,
    ]);
  });

  it("loses nothing when it is stopped before the first step or after any step", async () => {
    const { seen } = await (await stored(platform)).rotate();
    for (const label of ["keychain store new", "rename to .secrets.next.sops.json", "rename to secrets.sops.json", "keychain remove old"]) expect(seen).toContain(label);
    for (let stop = 0; stop <= seen.length; stop++) {
      const what = stop === 0 ? "before the first step" : `after step ${stop}, ${seen[stop - 1]}`;
      const w = await stored(platform);
      let count = 0;
      const never = new Promise<never>(() => {});
      const stopped = new Promise<void>((resolve) => {
        const hang = () => (resolve(), never);
        steps.before = () => (stop === 0 ? hang() : undefined);
        steps.after = () => (++count === stop ? hang() : undefined);
      });
      steps.on = true;
      const command = w.store().rotateKey();
      if (stop < seen.length) await Promise.race([stopped, command.then(() => expect.fail(`not stopped ${what}`))]);
      else await stopped;
      reset();
      await writeFile(`${w.file}.lock`, `${ENDED}\n`);

      expect(await w.values(), what).toEqual(SAME);
      expect(await w.store().write("c", V3), what).toEqual({ replaced: false });
      expect(await w.store().delete("a"), what).toBe(true);
      expect(await w.store().rotateKey(), what).toEqual({ state: "rotated" });
      expect(await w.values(), what).toEqual({ b: V2, c: V3 });
      // A stop inside a write leaves its encrypted temporary file, as for any file Klyro writes.
      expect((await w.config()).filter((name) => !name.endsWith(".tmp")), what).toEqual(["secrets.sops.json"]);
      const all = await w.everything();
      for (const text of [V, V2, V3, "AGE-SECRET"]) for (const form of formsOf(text)) expect(all.includes(form), what).toBe(false);
    }
  }, 120_000);

  it("does not touch the keychain when age-keygen names the key in use", async () => {
    const w = await stored(platform);
    w.fake.answer = (name) => (name === "age-keygen" ? { stdout: `# public key: ${OLD.recipient}\n${fakePair(5).key}\n` } : undefined);
    const { error, seen } = await w.rotate();
    expect(error).toContain("age-keygen made no new key");
    expect(seen.filter((l) => /^keychain (store|remove)/.test(l))).toEqual([]);
    expect(await readFile(w.file, "utf8")).toBe(w.before);
    expect(await w.values()).toEqual(SAME);
  });

  it("keeps the file and the old key, and drops the new one, when it fails before the file is replaced", async () => {
    type World = Awaited<ReturnType<typeof stored>>;
    const readBack = (w: World, answer: object) => ({ before: at("keychain find new", () => void (w.fake.answer = (name, args) => (name === keychainProgram && looksUp(args) ? answer : undefined))) });
    const failing: Record<string, readonly [(w: World) => { before?: Act }, string]> = {
      "the read-back gives another key": [(w) => readBack(w, { stdout: `${fakePair(9).key}\n` }), "did not keep the key"],
      "the read-back gives no answer": [(w) => readBack(w, { code: 36, stderr: "locked" }), "Unlock the keychain"],
      ...(mac
        ? {
            "the sync of the login keychain fails": [() => ({ before: at("sync login.keychain-db", eio) }), "EIO"],
            "the sync of its folder fails": [() => ({ before: at("sync Keychains", eio) }), "EIO"],
          }
        : { "the store call fails": [(w) => ({ before: at("keychain store new", () => void (w.fake.answer = (_, args) => (args[0] === "store" ? { code: 1 } : undefined))) }), "Unlock the keychain"] }),
      "sops encrypt fails": [(w) => ((w.fake.answer = (_, args) => (args.includes("encrypt") ? { code: 1 } : undefined)), {}), "sops did not encrypt"],
      "sops encrypts to another key": [(w) => ((w.fake.change = (t) => (t.sops.age = [{ recipient: fakePair(5).recipient, enc: "x" }])), {}), "sops did not encrypt"],
      "sops leaves a name out": [(w) => ((w.fake.change = (t) => delete t.values.a), {}), "sops did not encrypt"],
      "the store file cannot be replaced": [() => ({ before: at("rename to secrets.sops.json", eio) }), "EIO"],
    };
    for (const [what, [make, message]] of Object.entries(failing)) {
      for (const removal of ["works", "fails"]) {
        const w = await stored(platform);
        const acts = make(w);
        const failed = await w.rotate({
          before: (label, nth) => {
            if (label === "keychain remove new" && removal === "fails") throw new Error("the removal failed");
            return acts.before?.(label, nth);
          },
        });
        expect(failed.error, what).toContain(message);
        expect(failed.out, what).not.toContain("Rotated");
        expect(failed.seen, what).not.toContain("keychain remove old");
        expect(await readFile(w.file, "utf8"), what).toBe(w.before);
        // A store call that failed left no entry in the first place.
        const stays = removal === "fails" && what !== "the store call fails";
        expect(w.accounts(), what).toEqual(stays ? ["old", "new"] : ["old"]);
        Object.assign(w.fake, { answer: () => undefined, change: () => {} });
        expect(await w.values(), what).toEqual(SAME);
        expect(await w.config(), what).toEqual(["secrets.sops.json"]);
      }
    }
  }, 60_000);

  it("keeps both keys when the file cannot be read after a failed save", async () => {
    const w = await stored(platform);
    w.fake.answer = (_, args) => (args.includes("encrypt") ? { code: 1 } : undefined);
    const { error, seen } = await w.rotate({ before: at("sops encrypt new", () => writeFile(w.file, "not a store")) });
    expect(error).toContain("sops did not encrypt");
    expect(w.accounts()).toEqual(["old", "new"]);
    expect(seen.filter((l) => l.startsWith("keychain remove"))).toEqual([]);
  });

  it("goes on when only the candidate file cannot be removed", async () => {
    const w = await stored(platform);
    const { error, out } = await w.rotate({ before: at("rm .secrets.next.sops.json", eio) });
    expect(error).toBeUndefined();
    expect(out).toContain(ROTATED);
    expect(w.accounts()).toEqual(["new"]);
    expect(await w.values()).toEqual(SAME);
    expect(await w.config()).toEqual(["secrets.sops.json"]);
  });

  it("removes no key, and names no command that does, when it cannot make sure of the new one", async () => {
    type World = Awaited<ReturnType<typeof stored>>;
    const noAnswer = (w: World) => void (w.fake.answer = (name, args) => (name === keychainProgram && looksUp(args) ? { code: 36, stderr: "locked" } : undefined));
    const cases: Record<string, (w: World) => unknown> = {
      "the sync of the folder fails": eio,
      "the file names the old recipient again": (w) => writeFile(w.file, w.before),
      "the file cannot be read": (w) => writeFile(w.file, "not a store"),
      "the file is gone": (w) => rm(w.file),
      "the file decrypts to another value": (w) => void (w.fake.changePlain = (values, file) => void (file === w.file && (values.a = V3))),
      "the file does not decrypt": (w) => void (w.fake.answer = (_, args) => (args.includes("decrypt") ? { code: 1 } : undefined)),
      "the keychain gives no answer": noAnswer,
      "the new key is missing and the old file cannot be made again": (w) => {
        w.drop(NEW);
        w.fake.answer = (_, args) => (args.includes("encrypt") ? { code: 1 } : undefined);
      },
    };
    for (const [what, act] of Object.entries(cases)) {
      const w = await stored(platform);
      const { error, out, seen } = await w.rotate({ before: at("sync config", () => act(w)) });
      expect(error, what).toBe(UNCONFIRMED);
      expect(out, what).toBe(`klyro: ${UNCONFIRMED}\n`);
      expect(out, what).not.toMatch(/delete-generic-password|secret-tool clear/);
      expect(seen.filter((l) => l.startsWith("keychain remove")), what).toEqual([]);
      expect(w.accounts(), what).toContain("old");
      expect(await w.activity(), what).toEqual([["secret rotate-key", undefined, false]]);
    }
  }, 60_000);

  it("goes back to the old key when the keychain lost the new one", async () => {
    const w = await stored(platform);
    const { error, out, seen } = await w.rotate({ before: at("sync config", () => w.drop(NEW)) });
    expect(error).toBe("The key was not rotated: the keychain did not keep the new key. The secrets are the same.");
    expect(out).not.toContain("Rotated");
    expect(await w.recipients()).toEqual([OLD.recipient]);
    expect(w.accounts()).toEqual(["old"]);
    expect(seen.slice(seen.lastIndexOf("rename to secrets.sops.json"))).toContain("sync config");
    expect(await w.values()).toEqual(SAME);
  });

  it("says how to remove an old key that is still there, or may be", async () => {
    const how = mac
      ? `security delete-generic-password -s klyro-secret-store -a ${OLD.recipient} ~/Library/Keychains/login.keychain-db`
      : `secret-tool clear service klyro-secret-store account ${OLD.recipient}`;
    const w0 = await stored(platform);
    const noAnswer = (w: typeof w0) => void (w.fake.answer = (name, args) => (name === keychainProgram && looksUp(args) ? { code: 36, stderr: "locked" } : undefined));
    const cases: Record<string, (w: typeof w0) => { before?: Act; after?: Act }> = {
      "the removal does nothing": (w) => ((w.fake.answer = (_, args) => (removes(args) ? { code: 0 } : undefined)), {}),
      "the removal fails": (w) => ((w.fake.answer = (_, args) => (removes(args) ? { code: 1 } : undefined)), {}),
      "the look-up gives no answer": (w) => ({ after: at("keychain remove old", () => noAnswer(w)) }),
    };
    for (const [what, make] of Object.entries(cases)) {
      const w = await stored(platform);
      const { error, out } = await w.rotate(make(w));
      expect(out.startsWith(ROTATED), what).toBe(true);
      expect(error, what).toContain("The old key is still in the keychain");
      expect(error!.endsWith(how), what).toBe(true);
      expect(await w.activity(), what).toEqual([["secret rotate-key", undefined, false]]);
      w.fake.answer = () => undefined;
      expect(await w.recipients(), what).toEqual([NEW.recipient]);
      expect(await w.values(), what).toEqual(SAME);
    }
  });

  it("is done when the removal gives an error and the old key is gone", async () => {
    const w = await stored(platform);
    const { error } = await w.rotate({ after: at("keychain remove old", eio) });
    expect(error).toBeUndefined();
    expect(w.accounts()).toEqual(["new"]);
  });

  it("fails as `klyro secret set` does, and changes nothing, with a locked keychain, no old key or no key made", async () => {
    const w = await stored(platform);
    const same = async (what: string, setError: string | undefined) => {
      const { error } = await w.rotate();
      expect(error, what).toBeDefined();
      expect(error, what).toBe(setError);
      expect(await readFile(w.file, "utf8"), what).toBe(w.before);
    };
    w.fake.answer = (name) => (name === keychainProgram ? { code: 36, stderr: "locked" } : undefined);
    await same("locked", (await w.klyro(["set", "a"], V)).error);
    const kept = new Map(w.fake.entries);
    w.fake.answer = () => undefined;
    w.fake.entries.clear();
    await same("missing", (await w.klyro(["set", "a"], V)).error);
    expect(w.accounts()).toEqual([]);
    for (const [id, key] of kept) w.fake.entries.set(id, key);
    const first = await world({ platform });
    first.fake.answer = w.fake.answer = (name) => (name === "age-keygen" ? { code: 1 } : undefined);
    await same("no key", (await first.klyro(["set", "a"], V)).error);
    expect(w.accounts()).toEqual(["old"]);
    expect(await w.values()).toEqual(SAME);
  });

  it("refuses without a store file, and rotates one with no secret left", async () => {
    const empty = await world({ platform });
    expect((await empty.klyro(["rotate-key"])).error).toBe("No secrets are stored, so there is no key to rotate.");
    expect([empty.fake.calls, await empty.config(), await empty.activity()]).toEqual([[], [], []]);
    const w = await stored(platform);
    for (const name of ["a", "b"]) await w.store().delete(name);
    expect((await w.rotate()).error).toBeUndefined();
    expect([await w.recipients(), w.accounts(), await w.values()]).toEqual([[NEW.recipient], ["new"], {}]);
  });

  it("keeps the value of a set that runs at the same time, whichever is first", async () => {
    for (const first of ["set", "rotation"]) {
      const w = await stored(platform);
      const set = () => w.store({ clock: busyClock() }).write("c", V3);
      const rotation = () => w.store({ clock: busyClock() }).rotateKey();
      let second: Promise<unknown> | undefined;
      // The second one starts while the first holds the lock.
      steps.before = () => void (second ??= first === "set" ? rotation() : set());
      steps.on = true;
      await (first === "set" ? set() : rotation());
      await second;
      reset();
      expect(second, first).toBeDefined();
      expect(await w.recipients(), first).toEqual([NEW.recipient]);
      expect(w.accounts(), first).toEqual(["new"]);
      expect(await w.values(), first).toEqual({ ...SAME, c: V3 });
    }
  });

  it("puts no value and no key in an output, a file, an argument or the environment", async () => {
    const w = await stored(platform);
    const leak = { code: 1, stdout: `${V}\n${NEW.key}`, stderr: `${V2}\n${OLD.key}` };
    const { seen } = await w.rotate();
    const labels = [...new Set(seen)].filter((l) => /^(keychain|sops|age-keygen)/.test(l));
    for (const label of labels) {
      const failing = await stored(platform);
      // Every program that starts from this step on fails, and says all it knows.
      await failing.rotate({ before: at(label, () => void (failing.fake.answer = () => leak)) });
      await check(failing, `everything fails from ${label}`);
    }
    await check(w, "a rotation");
    async function check(one: typeof w, what: string) {
      const all = await one.everything();
      const given = JSON.stringify(one.fake.calls.map((c) => [c.program, c.args, c.env]));
      for (const text of [V, V2, OLD.key, NEW.key]) {
        for (const form of formsOf(text)) expect([all.includes(form), given.includes(form)], what).toEqual([false, false]);
      }
    }
  }, 60_000);
});

describe.skipIf(REAL.path === undefined)(`klyro secret rotate-key with the real sops and age-keygen${REAL.why}`, () => {
  it("keeps the values; the old key opens the old copy of the file, not the new file", async () => {
    const w = await realWorld();
    await w.store().write("openai", V);
    await w.store().write("sops", V2);
    const [oldAccount] = await readdir(w.keys);
    const oldKey = (await readFile(join(w.keys, oldAccount!), "utf8")).trim();
    const copy = join(dirname(w.keys), "copy.json");
    await copyFile(w.file, copy);
    expect((await w.klyro(["rotate-key"])).error).toBeUndefined();
    expect([await w.store().read("openai"), await w.store().read("sops")]).toEqual([V, V2]);
    const accounts = await readdir(w.keys);
    expect(accounts).toHaveLength(1);
    expect(accounts).not.toContain(oldAccount);
    const opens = (file: string) => runProcess("sops", ["--config", "/dev/null", "decrypt", file], { env: { PATH: REAL.path, HOME: w.root, SOPS_AGE_KEY: oldKey } });
    expect(JSON.parse((await opens(copy)).stdout)).toEqual({ values: { openai: V, sops: V2 } });
    const refused = await opens(w.file);
    expect([refused.code === 0, refused.stdout]).toEqual([false, ""]);
    expect((await w.klyro(["rotate-key"])).error).toBeUndefined();
    expect(await w.store().read("openai")).toBe(V);
  }, 60_000);
});
