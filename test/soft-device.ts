import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { checkDeviceSignature, deviceSignedBytes, readDevicePublicKey, registrationChallenge, type SignedParts } from "../src/crypto/device-signature.js";

/** The order of P-256's group. */
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** A software phone for tests: a real P-256 key, made anew each time, that signs as the mobile app does. */
export class SoftDevice {
  private readonly privateKey: KeyObject;
  readonly publicKey: string;
  readonly id: string;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = privateKey;
    this.publicKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    const id = readDevicePublicKey(this.publicKey)?.id;
    if (id === undefined) throw new Error("the soft device's key was not accepted");
    this.id = id;
  }

  /** The DER signature. */
  signDer(parts: SignedParts): Buffer {
    return sign("sha256", deviceSignedBytes(parts), { key: this.privateKey, dsaEncoding: "der" });
  }

  sign(parts: SignedParts): string {
    return this.signDer(parts).toString("base64url");
  }

  /** The raw 64-byte form, r then s, which Klyro refuses. */
  signRaw(parts: SignedParts): string {
    return sign("sha256", deviceSignedBytes(parts), { key: this.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  }

  /** The proof that registers this key for `client`. */
  proof(client: string, origin: string): string {
    return this.sign({ origin, challenge: registrationChallenge(client, this.id), counter: 1 });
  }
}

/** The same signature with S replaced by n - S, which is as valid. */
export function withOtherS(der: Buffer): Buffer {
  const rLength = der[3]!;
  const s = der.subarray(6 + rLength);
  return sequence(der.subarray(2, 4 + rLength), integer(N - BigInt(`0x${s.toString("hex")}`)));
}

function integer(value: bigint): Buffer {
  const hex = value.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
  const body = bytes[0]! >= 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
  return Buffer.concat([Buffer.from([2, body.length]), body]);
}

function sequence(...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** Another base64url text that decodes to the same bytes. It needs a byte count that is not a multiple of 3. */
export function otherSpelling(text: string): string {
  if (text.length % 4 === 0) throw new Error("this text has one spelling only");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const other = text.slice(0, -1) + alphabet[alphabet.indexOf(text.at(-1)!) + 1];
  if (!Buffer.from(other, "base64url").equals(Buffer.from(text, "base64url"))) throw new Error("the other spelling holds other bytes");
  return other;
}

/** SPKI texts Klyro refuses, by why. Made from fresh keys. */
export function refusedPublicKeys(): Record<string, string> {
  const spki = (key: KeyObject) => key.export({ format: "der", type: "spki" });
  const p256 = spki(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey);
  const text = p256.toString("base64url");
  const point = p256.subarray(-65);
  const odd = point[64]! & 1;
  const offCurve = Buffer.from(p256);
  offCurve[90]! ^= 1;
  const hybrid = Buffer.from(p256);
  hybrid[26] = 6 + odd;
  const compressed = Buffer.concat([Buffer.from("3039301306072a8648ce3d020106082a8648ce3d030107032200", "hex"), Buffer.from([2 + odd]), point.subarray(1, 33)]);
  return {
    "a P-384 key": spki(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey).toString("base64url"),
    "a secp256k1 key": spki(generateKeyPairSync("ec", { namedCurve: "secp256k1" }).publicKey).toString("base64url"),
    "an Ed25519 key": spki(generateKeyPairSync("ed25519").publicKey).toString("base64url"),
    "an RSA key": spki(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey).toString("base64url"),
    "a compressed point": compressed.toString("base64url"),
    "a hybrid point": hybrid.toString("base64url"),
    "a point off the curve": offCurve.toString("base64url"),
    "a trailing byte": Buffer.concat([p256, Buffer.from([0])]).toString("base64url"),
    "padding": `${text}==`,
    "a second base64url spelling": otherSpelling(text),
    "the bare point": point.toString("base64url"),
    "no text": "",
  };
}

/** Signature texts Klyro refuses over parts the device signed, by why. */
export function refusedSignatures(device: SoftDevice, parts: SignedParts): Record<string, string> {
  let der = device.signDer(parts);
  // A length that leaves room for padding and a second spelling.
  while (der.length % 3 === 0) der = device.signDer(parts);
  const text = der.toString("base64url");
  const r = der.subarray(4, 4 + der[3]!);
  // The same r with one more zero byte in front, which DER does not allow.
  const longR = Buffer.concat([Buffer.from([2, r.length + 1, 0]), r]);
  if (!checkDeviceSignature(device.publicKey, text, parts)) throw new Error("the signature these are made from is not valid");
  return {
    "a raw 64-byte signature": device.signRaw(parts),
    "a trailing byte": Buffer.concat([der, Buffer.from([0])]).toString("base64url"),
    "padding": text.padEnd(Math.ceil(text.length / 4) * 4, "="),
    "a second base64url spelling": otherSpelling(text),
    "an integer with a needless zero byte": sequence(longR, der.subarray(4 + der[3]!)).toString("base64url"),
    "no text": "",
  };
}
