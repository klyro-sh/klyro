import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { CRYPTO_INVENTORY, type CryptoAlgorithm, type WithKeyKind } from "./inventory.js";

/** The COSE algorithm (`alg`, label 3) of a base64url COSE public key. Throws when the key does not decode or names none. */
export function coseAlgorithm(publicKey: string): number {
  let alg: unknown;
  try {
    alg = decodeCredentialPublicKey(new Uint8Array(Buffer.from(publicKey, "base64url"))).get(3);
  } catch {
    throw new Error("the passkey's public key does not decode");
  }
  if (typeof alg !== "number" || !Number.isInteger(alg)) throw new Error("the passkey's public key names no algorithm");
  return alg;
}

/** The kind of a key with this COSE algorithm id; empty for one the inventory does not name. */
export function algorithmKind(coseId: number): WithKeyKind {
  const entry = CRYPTO_INVENTORY.find((e: CryptoAlgorithm) => e.coseId === coseId);
  return entry === undefined ? {} : { keyKind: { algorithm: entry.name, quantumSafe: entry.quantumSafe } };
}

/** The kind of a key whose algorithm is recorded by its name in the inventory, as the app's signing keys are; empty for one it does not name. */
export function namedKind(name: string): WithKeyKind {
  const entry = CRYPTO_INVENTORY.find((e: CryptoAlgorithm) => e.name === name);
  return entry === undefined ? {} : { keyKind: { algorithm: entry.name, quantumSafe: entry.quantumSafe } };
}

/** The kind of a stored key, for a view: empty, never an error, for a key that does not decode. */
export function publicKeyKind(publicKey: string): WithKeyKind {
  try {
    return algorithmKind(coseAlgorithm(publicKey));
  } catch {
    return {};
  }
}
