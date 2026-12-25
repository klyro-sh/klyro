import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * The formats of the mobile app's signing key (SPEC "Remote signing", Native
 * app keys): how its public key is written, the bytes it signs and how a
 * signature is checked. Every check of a device key's signature goes through
 * this file, so the signed bytes have one definition.
 *
 * The key store, `src/identity/device-keys.ts`, the registration,
 * `src/web/signing-keys.ts`, and the check of a decision answer,
 * `src/decisions/passkey.ts`, call it. A registered key signs decision answers
 * and nothing else. The Tailscale page's decision routes take one with the app's
 * access token and the scope `answer`, which no client can be granted until
 * klyro-sh/klyro#779.
 */

/**
 * What every accepted key's DER starts with: a SubjectPublicKeyInfo of an EC
 * key on the named curve P-256, up to and including the 4 that marks an
 * uncompressed point. The point's 64 bytes follow.
 */
const SPKI_START = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex");
const SPKI_BYTES = 91;

/** What a registration proof's challenge starts with. A challenge the server issues has no dot, so it never equals one. */
const REGISTER = "register.";
/** The counter a registration proof signs, and a new key's record starts with. */
export const FIRST_COUNTER = 1;

export interface DevicePublicKey {
  /** Lower-case hex SHA-256 of the key's DER bytes. */
  readonly id: string;
  readonly key: KeyObject;
}

/** What one signature covers. */
export interface SignedParts {
  /** The page's origin the key is bound to. */
  readonly origin: string;
  readonly challenge: string;
  readonly counter: number;
}

/**
 * Reads a public key: base64url without padding of a 91-byte DER
 * SubjectPublicKeyInfo with an uncompressed P-256 point. Undefined for
 * anything else. A key has exactly one accepted spelling, so one key never has two ids.
 */
export function readDevicePublicKey(publicKey: string): DevicePublicKey | undefined {
  const der = canonicalBase64url(publicKey);
  if (der === undefined || der.length !== SPKI_BYTES || !der.subarray(0, SPKI_START.length).equals(SPKI_START)) return undefined;
  try {
    // Refuses a point that is not on the curve.
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return { id: createHash("sha256").update(der).digest("hex"), key };
  } catch {
    return undefined;
  }
}

/**
 * The bytes a device key signs: `klyro-device`, the origin, the challenge and
 * the counter in decimal, with a NUL between them, as UTF-8. Throws for parts
 * that have no such bytes, or that would share them with other parts.
 */
export function deviceSignedBytes({ origin, challenge, counter }: SignedParts): Buffer {
  for (const [name, text] of Object.entries({ origin, challenge })) {
    if (text.includes("\0")) throw new RangeError(`the ${name} of a device signature cannot hold a NUL`);
    // A lone surrogate has no UTF-8 of its own: every one would be written as the same replacement character.
    if (Buffer.from(text, "utf8").toString("utf8") !== text) throw new RangeError(`the ${name} of a device signature is not valid Unicode text`);
  }
  if (!Number.isSafeInteger(counter) || counter < FIRST_COUNTER) throw new RangeError("the counter of a device signature must be a whole number from 1 up");
  return Buffer.from(["klyro-device", origin, challenge, String(counter)].join("\0"), "utf8");
}

/**
 * Whether `signature` (DER, base64url without padding) is `publicKey`'s
 * ECDSA P-256 signature with SHA-256 over exactly these parts. False for
 * anything malformed.
 *
 * Both values of S pass, since secure hardware does not normalize it. Anyone
 * can turn one valid signature into the other, so never use a signature's
 * bytes as an identifier or to detect reuse: that is what the counter is for.
 */
export function checkDeviceSignature(publicKey: string, signature: string, parts: SignedParts): boolean {
  const read = readDevicePublicKey(publicKey);
  const der = canonicalBase64url(signature);
  if (read === undefined || der === undefined) return false;
  let signed: Buffer;
  try {
    signed = deviceSignedBytes(parts);
  } catch {
    return false;
  }
  return verify("sha256", signed, { key: read.key, dsaEncoding: "der" }, der);
}

/** The challenge the app signs to prove that it holds the key it asks to register for its client. */
export function registrationChallenge(clientId: string, keyId: string): string {
  return `${REGISTER}${clientId}.${keyId}`;
}

/** Whether `proof` shows that the holder of `publicKey` asked to register it for this client on this origin. */
export function checkRegistrationProof(input: { readonly client: string; readonly origin: string; readonly publicKey: string; readonly proof: string }): boolean {
  const read = readDevicePublicKey(input.publicKey);
  if (read === undefined) return false;
  return checkDeviceSignature(input.publicKey, input.proof, {
    origin: input.origin,
    challenge: registrationChallenge(input.client, read.id),
    counter: FIRST_COUNTER,
  });
}

/** The bytes of base64url text without padding, or undefined unless it is their one canonical spelling. */
function canonicalBase64url(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, "base64url");
  return bytes.length > 0 && bytes.toString("base64url") === text ? bytes : undefined;
}
