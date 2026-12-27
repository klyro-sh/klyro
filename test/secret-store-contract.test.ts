import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Runner, runProcess, type RunResult } from "../src/exec.js";
import { InvalidRequest, Refusal } from "../src/refusal.js";
import type { SecretStoreId } from "../src/secret-store/registry.js";
import { isSecretValue, SECRET_NAME } from "../src/secret-store/store.js";
import { FakeSecretData, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock } from "./helpers.js";
import { SECRET_STORE_CASES, secretStoreContract, type SecretStorePart, type SecretStoreWorld } from "./secret-store-contract.js";
import { type Platform, REAL, realWorld, world } from "./secret-store-world.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

interface ProgramPart extends SecretStorePart {
  /** Whether a call of a program is a call of this part. */
  is(program: string, args: readonly string[]): boolean;
}

/** What is behind the SOPS and age store. */
const SOPS_AGE_PARTS: readonly ProgramPart[] = [
  { name: "the version check of sops", neededByRead: true, is: (program, args) => program === "sops" && args.includes("--version") },
  { name: "the keychain", neededByRead: true, is: (program) => program === "security" || program === "secret-tool" },
  { name: "sops decrypt", neededByRead: true, is: (program, args) => program === "sops" && args.includes("decrypt") },
  { name: "sops encrypt", neededByRead: false, is: (program, args) => program === "sops" && args.includes("encrypt") },
];

/** SopsAgeStore over the fake programs of a system, or over the real ones. */
async function sopsAgeWorld(programs: Platform | "real"): Promise<SecretStoreWorld> {
  let failing: { readonly part: SecretStorePart; readonly text: string } | undefined;
  const answer = (program: string, args: readonly string[]): RunResult | undefined => {
    const part = SOPS_AGE_PARTS.find((p) => p.is(program, args));
    return failing !== undefined && part === failing.part ? { code: 1, stdout: failing.text, stderr: failing.text } : undefined;
  };
  const real: Runner = async (program, args, options) => answer(basename(program), args) ?? runProcess(program, args, options);
  const w = programs === "real" ? await realWorld(real) : await world({ platform: programs });
  w.fake.answer = answer;
  // A writer that waits for the lock lets the other one work, and never gives up.
  const clock = new FakeClock();
  clock.sleep = () => new Promise((resolve) => setImmediate(resolve));
  return {
    store: () => w.store({ clock }),
    parts: SOPS_AGE_PARTS,
    failWith: (part, text) => void (failing = { part, text }),
    works: () => void (failing = undefined),
  };
}

/** A world over FakeSecretStore, or a subclass of it. */
function fakeWorld(Store: new (data: FakeSecretData) => FakeSecretStore = FakeSecretStore): SecretStoreWorld {
  const data = new FakeSecretData();
  return {
    store: () => new Store(data),
    parts: [{ name: "its one part", neededByRead: true }],
    failWith: (_, text) => void (data.failure = text),
    works: () => void (data.failure = undefined),
  };
}

interface Run {
  readonly label: string;
  readonly make: () => Promise<SecretStoreWorld>;
  readonly timeoutMs?: number;
  readonly skip?: boolean;
}

/** The runs of each store Klyro has: a store added to the registry needs one here. */
const RUNS: Readonly<Record<SecretStoreId, readonly [Run, ...Run[]]>> = {
  "sops-age": [
    { label: "SopsAgeStore on darwin", make: () => sopsAgeWorld("darwin") },
    { label: "SopsAgeStore on linux", make: () => sopsAgeWorld("linux") },
    { label: `SopsAgeStore with the real sops and age-keygen${REAL.why}`, make: () => sopsAgeWorld("real"), timeoutMs: 60_000, skip: REAL.path === undefined },
  ],
};

describe("the secret store contract", () => {
  it("has 10 cases with distinct names", () => {
    expect(SECRET_STORE_CASES).toHaveLength(10);
    expect(new Set(SECRET_STORE_CASES.map((c) => c.name)).size).toBe(10);
  });
});

for (const [id, runs] of Object.entries(RUNS)) {
  for (const { label, make, timeoutMs, skip = false } of runs) {
    describe.skipIf(skip)(id, () => secretStoreContract(label, make, timeoutMs));
  }
}

/** Makes two spaces in a row into one. */
class OneSpace extends FakeSecretStore {
  override write(name: string, value: string) {
    return super.write(name, value.replaceAll("  ", " "));
  }
}

/** Lists in the order of the writes. */
class WriteOrder extends FakeSecretStore {
  override async list() {
    return [...this.data.values.keys()];
  }
}

/** Always says that nothing was replaced. */
class NeverReplaced extends FakeSecretStore {
  override async write(name: string, value: string) {
    await super.write(name, value);
    return { replaced: false };
  }
}

/** Always says that there was one to delete. */
class AlwaysDeleted extends FakeSecretStore {
  override async delete(name: string) {
    await super.delete(name);
    return true;
  }
}

/** Repeats a bad name. */
class RepeatsName extends FakeSecretStore {
  override async read(name: string) {
    if (!SECRET_NAME.test(name)) throw new InvalidRequest(`${name} is not a name`);
    return super.read(name);
  }
}

/** Repeats a bad value. */
class RepeatsValue extends FakeSecretStore {
  override async write(name: string, value: string) {
    if (SECRET_NAME.test(name) && !isSecretValue(value)) throw new InvalidRequest(`${value} is not a value`);
    return super.write(name, value);
  }
}

/** Reads all, waits, and writes all back without a lock. */
class NoLock extends FakeSecretStore {
  private async change<T>(work: (values: Map<string, string>) => T): Promise<T> {
    const values = new Map(this.data.values);
    await new Promise((resolve) => setImmediate(resolve));
    const result = work(values);
    this.data.values.clear();
    for (const [name, value] of values) this.data.values.set(name, value);
    return result;
  }
  override async write(name: string, value: string) {
    return this.change((values) => {
      const replaced = values.has(name);
      values.set(name, value);
      return { replaced };
    });
  }
  override async delete(name: string) {
    return this.change((values) => values.delete(name));
  }
}

/** Keeps what the failing part said as the cause of its error. */
class TextInCause extends FakeSecretStore {
  protected override checkPart() {
    if (this.data.failure !== undefined) throw new Refusal("the part failed", { cause: this.data.failure });
  }
}

/** Reads a secret as one that is not there while the part fails. */
class ReadsNothing extends FakeSecretStore {
  override async read(name: string) {
    return this.data.failure === undefined ? super.read(name) : undefined;
  }
}

/** Reads nothing at all while the part fails, as if the store were empty. */
class ReadsAllAsEmpty extends FakeSecretStore {
  override async readAll() {
    return this.data.failure === undefined ? super.readAll() : new Map<string, string>();
  }
}

/** Loses the last value when the key is rotated. */
class RotationLosesValue extends FakeSecretStore {
  override async rotateKey() {
    const rotation = await super.rotateKey();
    const last = [...this.data.values.keys()].at(-1);
    if (last !== undefined) this.data.values.delete(last);
    return rotation;
  }
}

describe("FakeSecretStore with the network off", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("FakeSecretStore reached the network");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  secretStoreContract("FakeSecretStore", () => fakeWorld());

  it("imports nothing that reaches a file, a program or a lock", async () => {
    const text = await readFile(new URL("./fake-secret-store.ts", import.meta.url), "utf8");
    const imports = [...text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);
    expect(imports).toContain("../src/secret-store/store.js");
    expect(imports.filter((name) => name.startsWith("node:") || /\/(?:exec|lock|fsutil)\.js$/.test(name))).toEqual([]);
  });

  describe("a broken FakeSecretStore fails its case", () => {
    const mutations: ReadonlyArray<{ broken: string; Store: typeof FakeSecretStore; fails: string }> = [
      { broken: "makes two spaces in a row into one", Store: OneSpace, fails: "exact values" },
      { broken: "lists in the order of the writes", Store: WriteOrder, fails: "names" },
      { broken: "always says replaced: false", Store: NeverReplaced, fails: "replacing" },
      { broken: "delete always says true", Store: AlwaysDeleted, fails: "deleting" },
      { broken: "repeats a bad name", Store: RepeatsName, fails: "refusals" },
      { broken: "repeats a bad value", Store: RepeatsValue, fails: "refusals" },
      { broken: "writes all back without a lock", Store: NoLock, fails: "writes at the same time" },
      { broken: "puts the failing part's text into the cause", Store: TextInCause, fails: "failures" },
      { broken: "read gives undefined while its part fails", Store: ReadsNothing, fails: "failures" },
      { broken: "readAll gives an empty map while its part fails", Store: ReadsAllAsEmpty, fails: "reading all" },
      { broken: "loses a value when the key is rotated", Store: RotationLosesValue, fails: "rotating the key" },
    ];
    for (const { broken, Store, fails } of mutations) {
      it(`${broken}: "${fails}" fails`, async () => {
        const c = SECRET_STORE_CASES.find((x) => x.name === fails);
        if (c === undefined) throw new Error(`no case ${fails}`);
        await expect(c.run(fakeWorld(Store))).rejects.toMatchObject({ name: "AssertionError" });
        await expect(c.run(fakeWorld())).resolves.toBeUndefined();
      });
    }
  });
});
