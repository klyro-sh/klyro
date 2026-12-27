import { type SopsAgeDeps, SopsAgeStore } from "./sops-age.js";
import type { SecretStore } from "./store.js";

/** The stores Klyro has. No config key chooses one while there is only one. */
export type SecretStoreId = "sops-age";
export const DEFAULT_SECRET_STORE: SecretStoreId = "sops-age";

/** One secret store per id. */
export type SecretStores = Readonly<Record<SecretStoreId, SecretStore>>;

export function createSecretStores(deps: SopsAgeDeps): SecretStores {
  return { "sops-age": new SopsAgeStore(deps) };
}

/** The store of an id: the one way callers reach a secret store. */
export function secretStoreFor(stores: SecretStores, id: SecretStoreId = DEFAULT_SECRET_STORE): SecretStore {
  return stores[id];
}
