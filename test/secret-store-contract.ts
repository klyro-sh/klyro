/**
 * The secret store contract: what every `SecretStore`
 * (src/secret-store/store.ts) must do, written only against that interface
 * and its rules for names and values. A new store implements `SecretStore`
 * and passes `secretStoreContract`, run from
 * test/secret-store-contract.test.ts with a world that can make what is
 * behind the store fail.
 *
 * Every case runs on a fresh world. The values are made up.
 */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { InvalidRequest } from "../src/refusal.js";
import { MAX_SECRET_LENGTH, type SecretStore } from "../src/secret-store/store.js";

/** Something behind a store that can fail, such as a program or a service. */
export interface SecretStorePart {
  readonly name: string;
  /** Whether a `read` and a `readAll` need it; a `write`, a `delete` and a `rotateKey` need every part. */
  readonly neededByRead: boolean;
}

/** One set of data, and the hooks that make what is behind it fail. */
export interface SecretStoreWorld {
  /** A new instance over the world's one set of data, as another command would make. */
  store(): SecretStore;
  readonly parts: readonly SecretStorePart[];
  /** From now on every call of the part ends with exit code 1 and says `text`, on every output it has. */
  failWith(part: SecretStorePart, text: string): void;
  /** Ends what `failWith` began. */
  works(): void;
}

export interface SecretStoreCase {
  readonly name: string;
  run(world: SecretStoreWorld): Promise<void>;
}

/** The forms a text can be in where it must not be: as it is, and as JSON, base64, a URL and hex write it. */
export const formsOf = (text: string) => [text, JSON.stringify(text).slice(1, -1), Buffer.from(text).toString("base64").replace(/=+$/, ""), encodeURIComponent(text), Buffer.from(text).toString("hex")];

const A = 'made-up "first" & more/1';
const B = "made-up second value";
const C = "made-up third value";

/** What a promise rejected with; fails when it resolves. */
async function rejection(promise: Promise<unknown>, what: string): Promise<unknown> {
  return promise.then(
    () => expect.fail(`expected a rejection, but it resolved: ${what}`),
    (error: unknown) => error,
  );
}

/** Fails when the error, its stack or anything under it holds one of the texts in any form. */
function expectHoldsNone(error: unknown, texts: readonly string[], what: string): void {
  // One line per string, however long: inspect otherwise cuts it or breaks it at its line ends.
  const shown = inspect(error, { depth: Infinity, showHidden: true, maxStringLength: Infinity, maxArrayLength: Infinity, breakLength: Infinity });
  const all = [shown, String(error), error instanceof Error ? error.stack : ""].join("\n");
  for (const text of texts) for (const form of formsOf(text)) expect(all.includes(form), `${what}: the error holds what it must not`).toBe(false);
}

/** The store holds these secrets and no others, as a new instance sees it. */
async function expectSecrets(world: SecretStoreWorld, secrets: Readonly<Record<string, string>>, what = "the secrets"): Promise<void> {
  const store = world.store();
  expect(await store.list(), what).toEqual(Object.keys(secrets).sort());
  for (const [name, value] of Object.entries(secrets)) expect(await store.read(name), `${what}: ${name}`).toBe(value);
}

export const SECRET_STORE_CASES: readonly SecretStoreCase[] = [
  {
    name: "empty",
    async run(world) {
      const store = world.store();
      expect(await store.list()).toEqual([]);
      expect(await store.read("openai")).toBeUndefined();
      expect(await store.delete("openai")).toBe(false);
    },
  },
  {
    name: "exact values",
    async run(world) {
      const values = {
        shortest: "twelve chars",
        longest: "made-up/".repeat(MAX_SECRET_LENGTH / 8),
        quotes: `it's "made" \`up\` \\ \\\\ \\n $HOME \${x} 100% %41`,
        spaces: "one space  two spaces  and one",
        json: '{"values": {"a": "made-up"}, "b": [1, null]}',
        encrypted: "ENC[AES256_GCM,data:bWFkZS11cA==,iv:eA==,tag:eA==,type:str]",
        shell: 'export A="$(printf made-up)" && echo "$A" > /dev/null; # done',
      };
      expect([values.shortest.length, values.longest.length]).toEqual([12, 8192]);
      const store = world.store();
      for (const [name, value] of Object.entries(values)) {
        await store.write(name, value);
        expect(await store.read(name), name).toBe(value);
      }
      await expectSecrets(world, values);
    },
  },
  {
    name: "reading all",
    async run(world) {
      const store = world.store();
      expect([...(await store.readAll())], "nothing is stored").toEqual([]);
      const values = { b: `it's "made" \\ \\n 100% %41`, a: "one space  two spaces", constructor: "x".repeat(MAX_SECRET_LENGTH) };
      for (const [name, value] of Object.entries(values)) await store.write(name, value);
      const sorted = (all: ReadonlyMap<string, string>) => [...all].sort(([a], [b]) => (a < b ? -1 : 1));
      const expected = sorted(new Map(Object.entries(values)));
      expect(sorted(await store.readAll())).toEqual(expected);
      expect(sorted(await world.store().readAll()), "a new instance").toEqual(expected);

      const said = [...Object.values(values), "made-up-marker-of-a-program"];
      for (const part of world.parts.filter((p) => p.neededByRead)) {
        const what = `readAll while ${part.name} fails`;
        world.failWith(part, said.join("\n"));
        expectHoldsNone(await rejection(world.store().readAll(), what), said, what);
        world.works();
        expect(sorted(await store.readAll()), `after a ${what}`).toEqual(expected);
      }
    },
  },
  {
    name: "names",
    async run(world) {
      // Neither in order nor in the opposite order.
      const names = ["sops", "k9", "a", "values", "n".repeat(63), "constructor", "k10", "a-b"];
      const store = world.store();
      const values = names.map((_, i) => `made-up value ${i}`);
      for (const [i, name] of names.entries()) await store.write(name, values[i]!);
      const listed = await store.list();
      expect(listed).toEqual([...names].sort());
      expect(await world.store().list()).toEqual(listed);
      for (const value of values) expect(inspect(listed, { showHidden: true })).not.toContain(value);
    },
  },
  {
    name: "replacing",
    async run(world) {
      const store = world.store();
      expect(await store.write("a", A)).toEqual({ replaced: false });
      expect(await store.write("b", B)).toEqual({ replaced: false });
      expect(await store.write("a", C)).toEqual({ replaced: true });
      expect(await store.read("a")).toBe(C);
      await expectSecrets(world, { a: C, b: B });
      // A caller that says whether it replaces a value is refused when that does not fit.
      await expect(store.write("a", A, false)).rejects.toThrow("a value is stored under a already");
      await expect(store.write("c", A, true)).rejects.toThrow("no value is stored under c");
      await expectSecrets(world, { a: C, b: B });
      expect(await store.write("a", A, true)).toEqual({ replaced: true });
      expect(await store.write("c", C, false)).toEqual({ replaced: false });
      await expectSecrets(world, { a: A, b: B, c: C });
    },
  },
  {
    name: "deleting",
    async run(world) {
      const store = world.store();
      for (const [name, value] of [["a", A], ["b", B], ["c", C]] as const) await store.write(name, value);
      expect(await store.delete("b")).toBe(true);
      expect(await store.delete("b")).toBe(false);
      expect(await store.read("b")).toBeUndefined();
      await expectSecrets(world, { a: A, c: C });
      for (const name of ["a", "c"]) expect(await store.delete(name)).toBe(true);
      await expectSecrets(world, {});
      expect(await store.write("b", C)).toEqual({ replaced: false });
      await expectSecrets(world, { b: C });
    },
  },
  {
    name: "refusals",
    async run(world) {
      const store = world.store();
      await store.write("a", A);
      const refused = async (work: Promise<unknown>, given: string, what: string) => {
        const error = await rejection(work, what);
        expect(error, what).toBeInstanceOf(InvalidRequest);
        // Other text holds these by chance.
        if (!["", "1a", "-a"].includes(given)) expectHoldsNone(error, [given, given.trim()], what);
      };
      for (const name of ["Openai-Made-Up", "made.up.name", "n".repeat(64), "1a", "-a", ""]) {
        await refused(store.read(name), name, `read of the name "${name}"`);
        await refused(store.write(name, B), name, `write of the name "${name}"`);
        await refused(store.delete(name), name, `delete of the name "${name}"`);
      }
      const values = {
        "11 characters": "made-up-11c",
        "8193 characters": "x".repeat(MAX_SECRET_LENGTH + 1),
        "two lines": "made-up line one\nmade-up line two",
        "a tab": "made-up\twith a tab",
        "a space at the start": " made-up after a space",
        "a space at the end": "made-up before a space ",
        "a letter outside ASCII": "made-up é value",
        nothing: "",
      };
      expect([values["11 characters"].length, values["8193 characters"].length]).toEqual([11, 8193]);
      for (const [what, value] of Object.entries(values)) {
        // A name that is there, and one that is not.
        for (const name of ["a", "b"]) await refused(store.write(name, value), value, `write of a value with ${what}`);
      }
      await expectSecrets(world, { a: A });
    },
  },
  {
    name: "writes at the same time",
    async run(world) {
      await world.store().write("gone", A);
      await world.store().write("kept", B);
      const added = Object.fromEntries(["a", "b", "c", "d"].map((name) => [name, `made-up value of ${name}`]));
      const [deleted, ...written] = await Promise.all([world.store().delete("gone"), ...Object.entries(added).map(([name, value]) => world.store().write(name, value))]);
      expect(deleted).toBe(true);
      expect(written).toEqual(Object.keys(added).map(() => ({ replaced: false })));
      await expectSecrets(world, { kept: B, ...added });

      await Promise.all([world.store().write("kept", A), world.store().write("kept", C)]);
      const last = await world.store().read("kept");
      expect([A, C]).toContain(last);
      await expectSecrets(world, { ...added, kept: last! });
    },
  },
  {
    name: "failures",
    async run(world) {
      const store = world.store();
      await store.write("a", A);
      await store.write("b", B);
      const secret = [A, C, "made-up-marker-of-a-program"];
      expect(world.parts.length, "a world names what is behind its store").toBeGreaterThan(0);
      for (const part of world.parts) {
        const refused = async (work: Promise<unknown>, what: string) => expectHoldsNone(await rejection(work, what), secret, what);
        world.failWith(part, secret.join("\n"));
        await refused(store.write("a", C), `write while ${part.name} fails`);
        await refused(store.delete("a"), `delete while ${part.name} fails`);
        if (part.neededByRead) await refused(store.read("a"), `read while ${part.name} fails`);
        world.works();
        await expectSecrets(world, { a: A, b: B }, `after ${part.name} failed`);
      }
    },
  },
  {
    name: "rotating the key",
    async run(world) {
      const store = world.store();
      expect(await store.rotateKey(), "nothing was ever stored").toEqual({ state: "empty" });
      await store.write("a", A);
      await store.write("b", B);
      expect(await store.rotateKey()).toEqual({ state: "rotated" });
      for (const [name, value] of [["a", A], ["b", B]] as const) expect(await store.read(name), name).toBe(value);
      await expectSecrets(world, { a: A, b: B }, "after a rotation");

      const said = [A, B, "made-up-marker-of-a-program"];
      for (const part of world.parts) {
        const what = `rotation while ${part.name} fails`;
        world.failWith(part, said.join("\n"));
        expectHoldsNone(await rejection(world.store().rotateKey(), what), said, what);
        world.works();
        await expectSecrets(world, { a: A, b: B }, `after a ${what}`);
      }

      expect(await store.write("a", C)).toEqual({ replaced: true });
      expect(await store.delete("b")).toBe(true);
      await expectSecrets(world, { a: C }, "after a later write and delete");
      expect(await store.delete("a")).toBe(true);
      expect(await world.store().rotateKey(), "no secret is left").toEqual({ state: "rotated" });
      await expectSecrets(world, {});
    },
  },
];

/** One describe per store, one test per case, each on a fresh world. */
export function secretStoreContract(label: string, make: () => SecretStoreWorld | Promise<SecretStoreWorld>, timeoutMs?: number): void {
  describe(label, () => {
    for (const c of SECRET_STORE_CASES) {
      it(c.name, async () => c.run(await make()), timeoutMs);
    }
  });
}
