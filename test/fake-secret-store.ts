import { Refusal } from "../src/refusal.js";
import { checkReplace, checkSecretName, checkSecretValue, type KeyRotation, type SecretStore } from "../src/secret-store/store.js";

/** What the instances of one FakeSecretStore share. */
export class FakeSecretData {
  readonly values = new Map<string, string>();
  /** How many keys the store had: the first write makes one, and each rotation another. */
  keys = 0;
  /** What the part behind the store says while it fails; undefined while it works. */
  failure: string | undefined;
  /** What `list` alone fails with; undefined while it works. */
  listFailure: string | undefined;
  /** How often a value was read, one by one or all at once. */
  reads = 0;
}

/**
 * A `SecretStore` in memory, for tests of code that uses one: no file,
 * program, clock or network. Two instances over one FakeSecretData are two
 * commands on the same store. It passes the secret store contract
 * (test/secret-store-contract.ts).
 */
export class FakeSecretStore implements SecretStore {
  constructor(readonly data: FakeSecretData = new FakeSecretData()) {}

  async list(): Promise<string[]> {
    if (this.data.listFailure !== undefined) throw new Refusal("the secret store could not be listed");
    return [...this.data.values.keys()].sort();
  }

  async read(name: string): Promise<string | undefined> {
    checkSecretName(name);
    this.checkPart();
    this.data.reads += 1;
    return this.data.values.get(name);
  }

  async readAll(): Promise<ReadonlyMap<string, string>> {
    this.checkPart();
    this.data.reads += this.data.values.size;
    return new Map(this.data.values);
  }

  async write(name: string, value: string, replace?: boolean): Promise<{ readonly replaced: boolean }> {
    checkSecretName(name);
    checkSecretValue(value);
    this.checkPart();
    const replaced = this.data.values.has(name);
    if (replace !== undefined) checkReplace(name, replaced, replace);
    this.data.values.set(name, value);
    this.data.keys ||= 1;
    return { replaced };
  }

  async delete(name: string): Promise<boolean> {
    checkSecretName(name);
    this.checkPart();
    return this.data.values.delete(name);
  }

  async rotateKey(): Promise<KeyRotation> {
    if (this.data.keys === 0) return { state: "empty" };
    this.checkPart();
    this.data.keys += 1;
    return { state: "rotated" };
  }

  /** Refuses while the part behind the store fails, without what it said. */
  protected checkPart(): void {
    if (this.data.failure !== undefined) throw new Refusal("what is behind the secret store failed; nothing was changed");
  }
}

/** A store that no code may open: `opened` names each method that was called, also when the caller drops its error. */
export function closedSecretStore(): { readonly store: SecretStore; readonly opened: readonly string[] } {
  const opened: string[] = [];
  const closed = (name: string) => (): never => {
    opened.push(name);
    throw new Error(`the secret store was opened: ${name}`);
  };
  return { opened, store: { list: closed("list"), read: closed("read"), readAll: closed("readAll"), write: closed("write"), delete: closed("delete"), rotateKey: closed("rotateKey") } };
}
