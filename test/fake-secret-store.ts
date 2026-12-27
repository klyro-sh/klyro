import { Refusal } from "../src/refusal.js";
import { checkSecretName, checkSecretValue, type SecretStore } from "../src/secret-store/store.js";

/** What the instances of one FakeSecretStore share. */
export class FakeSecretData {
  readonly values = new Map<string, string>();
  /** What the part behind the store says while it fails; undefined while it works. */
  failure: string | undefined;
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
    return [...this.data.values.keys()].sort();
  }

  async read(name: string): Promise<string | undefined> {
    checkSecretName(name);
    this.checkPart();
    return this.data.values.get(name);
  }

  async write(name: string, value: string): Promise<{ readonly replaced: boolean }> {
    checkSecretName(name);
    checkSecretValue(value);
    this.checkPart();
    const replaced = this.data.values.has(name);
    this.data.values.set(name, value);
    return { replaced };
  }

  async delete(name: string): Promise<boolean> {
    checkSecretName(name);
    this.checkPart();
    return this.data.values.delete(name);
  }

  /** Refuses while the part behind the store fails, without what it said. */
  protected checkPart(): void {
    if (this.data.failure !== undefined) throw new Refusal("what is behind the secret store failed; nothing was changed");
  }
}
