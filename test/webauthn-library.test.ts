import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign, X509Certificate } from "node:crypto";
import { SettingsService, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Attestation, type MadeCredential, type RegistrationJson, SoftAuthenticator } from "./soft-authenticator.js";
import { caExtension, der, extension, nameOf, type SoftCertificate, type SoftName, softCertificate } from "./soft-certificate.js";

/**
 * The passkey library on the certificate packages that package.json's
 * `overrides` gives it, a major version it does not name itself. Klyro asks
 * for no attestation, but the library checks any that a registration brings.
 * So each format that reads a certificate is run here, with data that must
 * pass and data that must not.
 */

const ORIGIN = "http://localhost:6767";
const RP_ID = "localhost";
const ES256 = -7;
const FORMATS = ["packed", "android-key", "tpm", "apple"] as const;

const ROOT: SoftName = [["2.5.4.3", "Test Root"]];
const MIDDLE: SoftName = [["2.5.4.3", "Test Intermediate"]];
const AUTHENTICATOR: SoftName = [
  ["2.5.4.6", "BG"],
  ["2.5.4.10", "Test"],
  ["2.5.4.11", "Authenticator Attestation"],
  ["2.5.4.3", "Test Key"],
];

const p256 = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const sha256 = (...parts: readonly Buffer[]): Buffer => createHash("sha256").update(Buffer.concat(parts)).digest();
const keys = { root: p256(), middle: p256(), leaf: p256(), other: p256() };

const root = softCertificate({ subject: ROOT, issuer: ROOT, publicKey: keys.root.publicKey, signer: keys.root.privateKey, extensions: [caExtension(true)] });
const middle = (made: Partial<SoftCertificate> = {}): Buffer =>
  softCertificate({ subject: MIDDLE, issuer: ROOT, publicKey: keys.middle.publicKey, signer: keys.root.privateKey, extensions: [caExtension(true)], ...made });
const leaf = (made: Partial<SoftCertificate> = {}): Buffer =>
  softCertificate({ subject: AUTHENTICATOR, issuer: MIDDLE, publicKey: keys.leaf.publicKey, signer: keys.middle.privateKey, extensions: [caExtension(false)], ...made });

/** Registers with `attest`'s attestation, which `change` may alter on the way, and returns the library's answer. */
async function register(attest: (made: MadeCredential) => Attestation, change: (sent: RegistrationJson) => RegistrationJson = (sent) => sent) {
  const challenge = randomBytes(32).toString("base64url");
  const response = change(new SoftAuthenticator(ORIGIN, RP_ID).register({ challenge }, attest));
  return verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true });
}

const statement = (fmt: string, entries: Record<string, unknown>): Attestation => ({ fmt, attStmt: new Map(Object.entries(entries)) });

beforeAll(() => {
  for (const identifier of FORMATS) SettingsService.setRootCertificates({ identifier, certificates: [new Uint8Array(root)] });
});

afterAll(() => {
  for (const identifier of FORMATS) SettingsService.setRootCertificates({ identifier, certificates: [] });
});

it("makes certificates that node:crypto reads and verifies too", () => {
  const made = new X509Certificate(leaf());
  expect(made.subject).toContain("OU=Authenticator Attestation");
  expect(made.ca).toBe(false);
  expect(made.verify(keys.middle.publicKey)).toBe(true);
  expect(new X509Certificate(middle()).verify(keys.root.publicKey)).toBe(true);
});

describe("packed attestation", () => {
  const packed =
    (x5c: readonly Buffer[], signer: KeyObject = keys.leaf.privateKey) =>
    ({ authData, clientDataHash }: MadeCredential): Attestation =>
      statement("packed", { alg: ES256, sig: sign("sha256", Buffer.concat([authData, clientDataHash]), signer), x5c });

  it("passes with a chain to the root", async () => {
    expect((await register(packed([leaf(), middle()]))).verified).toBe(true);
  });

  it("passes when the credential signs for itself", async () => {
    const own = ({ authData, clientDataHash, privateKey }: MadeCredential) => statement("packed", { alg: ES256, sig: sign("sha256", Buffer.concat([authData, clientDataHash]), privateKey) });
    expect((await register(own)).verified).toBe(true);
  });

  it("does not verify a signature of another key", async () => {
    expect((await register(packed([leaf(), middle()], keys.other.privateKey))).verified).toBe(false);
  });

  const aaguid = (value: Buffer) => extension("1.3.6.1.4.1.45724.1.1.4", der.octets(value));

  it("passes when the certificate names the authenticator's own model", async () => {
    expect((await register(packed([leaf({ extensions: [caExtension(false), aaguid(Buffer.alloc(16))] }), middle()]))).verified).toBe(true);
  });

  it.each<[string, () => readonly Buffer[], RegExp]>([
    ["a leaf another key signed", () => [leaf({ signer: keys.other.privateKey }), middle()], /chain|certificate path/],
    ["an intermediate another key signed", () => [leaf(), middle({ signer: keys.other.privateKey })], /chain|certificate path/],
    ["a chain without its intermediate", () => [leaf()], /chain|certificate path/],
    ["an intermediate that is no authority", () => [leaf(), middle({ extensions: [caExtension(false)] })], /basicConstraints/],
    ["an intermediate without basic constraints", () => [leaf(), middle({ extensions: [] })], /basicConstraints/],
    ["an intermediate that may not sign certificates", () => [leaf(), middle({ extensions: [caExtension(true), extension("2.5.29.15", der.bits(Buffer.from([0x80]), 7), true)] })], /keyCertSign/],
    ["a leaf that is an authority", () => [leaf({ extensions: [caExtension(true)] }), middle()], /basic constraints CA/],
    ["a leaf that may sign certificates", () => [leaf({ extensions: [caExtension(false), extension("2.5.29.15", der.bits(Buffer.from([0x04]), 2), true)] }), middle()], /keyCertSign/],
    ["an expired leaf", () => [leaf({ from: "200101000000Z", until: "210101000000Z" }), middle()], /not good after/],
    ["an expired intermediate", () => [leaf(), middle({ from: "200101000000Z", until: "210101000000Z" })], /validity period/],
    ["a leaf that is not valid yet", () => [leaf({ from: "490101000000Z" }), middle()], /not good before/],
    ["a leaf with another unit", () => [leaf({ subject: AUTHENTICATOR.map(([oid, value]) => [oid, oid === "2.5.4.11" ? "Other" : value] as const) }), middle()], /OU was not/],
    ["a certificate of another authenticator model", () => [leaf({ extensions: [caExtension(false), aaguid(Buffer.alloc(16, 1))] }), middle()], /AAGUID/],
    ["a certificate that ends early", () => [leaf().subarray(0, -8), middle()], /./],
    ["bytes that are no certificate", () => [Buffer.from("no certificate"), middle()], /./],
  ])("refuses %s", async (_name, x5c, why) => {
    await expect(register(packed(x5c()))).rejects.toThrow(why);
  });
});

describe("android-key attestation", () => {
  const ALL_APPLICATIONS = der.tagged(600, der.null());

  /** The key's own certificate, with Android's description of the key. */
  const android =
    ({ challenge, key, software = [], tee = [] }: { challenge?: Buffer; key?: KeyObject; software?: readonly Buffer[]; tee?: readonly Buffer[] } = {}) =>
    ({ authData, clientDataHash, publicKey, privateKey }: MadeCredential): Attestation => {
      const description = der.seq(der.int(3), der.enumerated(1), der.int(4), der.enumerated(1), der.octets(challenge ?? clientDataHash), der.octets(Buffer.alloc(0)), der.seq(...software), der.seq(...tee));
      const own = leaf({ publicKey: key ?? publicKey, extensions: [caExtension(false), extension("1.3.6.1.4.1.11129.2.1.17", description)] });
      return statement("android-key", { alg: ES256, sig: sign("sha256", Buffer.concat([authData, clientDataHash]), privateKey), x5c: [own, middle(), root] });
    };

  it("passes with the key's own description", async () => {
    expect((await register(android())).verified).toBe(true);
  });

  it.each<[string, Parameters<typeof android>[0], RegExp]>([
    ["another challenge", { challenge: randomBytes(32) }, /challenge was not equal/],
    ["a certificate of another key", { key: keys.other.publicKey }, /does not equal leaf cert/],
    ["a key that all applications may use, by software", { software: [ALL_APPLICATIONS] }, /softwareEnforced contained "allApplications/],
    ["a key that all applications may use, by hardware", { tee: [ALL_APPLICATIONS] }, /teeEnforced contained "allApplications/],
  ])("refuses %s", async (_name, options, why) => {
    await expect(register(android(options))).rejects.toThrow(why);
  });
});

describe("TPM attestation", () => {
  const u16 = (...values: readonly number[]): Buffer => Buffer.concat(values.map((value) => Buffer.from([value >> 8, value & 255])));
  const sized = (value: Buffer): Buffer => Buffer.concat([u16(value.length), value]);
  const SHA256 = 0x000b;
  const NULL = 0x0010;
  const AIK = "2.23.133.8.3";
  const AMD = "id:414D4400";

  const tpm =
    ({ manufacturer = AMD, usage = AIK, key, signer = keys.leaf.privateKey, over }: { manufacturer?: string; usage?: string; key?: KeyObject; signer?: KeyObject; over?: Buffer } = {}) =>
    ({ authData, clientDataHash, publicKey }: MadeCredential): Attestation => {
      const { x = "", y = "" } = (key ?? publicKey).export({ format: "jwk" });
      const point = [x, y].map((part) => sized(Buffer.from(part, "base64url")));
      const pubArea = Buffer.concat([u16(0x0023, SHA256), Buffer.alloc(4), sized(Buffer.alloc(0)), u16(NULL, NULL, 0x0003, NULL), ...point]);
      const name = Buffer.concat([u16(SHA256), sha256(pubArea)]);
      const certInfo = Buffer.concat([
        Buffer.from("ff5443478017", "hex"),
        sized(Buffer.alloc(0)),
        sized(over ?? sha256(authData, clientDataHash)),
        Buffer.alloc(17 + 8),
        sized(name),
        sized(Buffer.alloc(0)),
      ]);
      const tcg: SoftName = [
        ["2.23.133.2.1", manufacturer],
        ["2.23.133.2.2", "Test"],
        ["2.23.133.2.3", "id:13"],
      ];
      const own = leaf({
        subject: [],
        extensions: [caExtension(false), extension("2.5.29.17", der.seq(der.tagged(4, nameOf(tcg))), true), extension("2.5.29.37", der.seq(der.oid(usage)))],
      });
      return statement("tpm", { ver: "2.0", alg: ES256, sig: sign("sha256", certInfo, signer), x5c: [own, middle()], pubArea, certInfo });
    };

  it("passes with a TPM's certificate", async () => {
    expect((await register(tpm())).verified).toBe(true);
  });

  it("does not verify a signature of another key", async () => {
    expect((await register(tpm({ signer: keys.other.privateKey }))).verified).toBe(false);
  });

  it.each<[string, Parameters<typeof tpm>[0], RegExp]>([
    ["an unknown manufacturer", { manufacturer: "id:00000000" }, /manufacturer/],
    ["a certificate for another use", { usage: "1.3.6.1.5.5.7.3.1" }, /extKeyUsage/],
    ["another public key", { key: keys.other.publicKey }, /not same as public key/],
    ["an attestation of other data", { over: randomBytes(32) }, /extra data/],
  ])("refuses %s", async (_name, options, why) => {
    await expect(register(tpm(options))).rejects.toThrow(why);
  });
});

describe("Apple attestation", () => {
  const apple =
    ({ nonce, key }: { nonce?: Buffer; key?: KeyObject } = {}) =>
    ({ authData, clientDataHash, publicKey }: MadeCredential): Attestation => {
      const value = der.seq(der.tagged(1, der.octets(nonce ?? sha256(authData, clientDataHash))));
      return statement("apple", { x5c: [leaf({ publicKey: key ?? publicKey, extensions: [caExtension(false), extension("1.2.840.113635.100.8.2", value)] }), middle()] });
    };

  it("passes with the credential's certificate", async () => {
    expect((await register(apple())).verified).toBe(true);
  });

  it.each<[string, Parameters<typeof apple>[0], RegExp]>([
    ["another nonce", { nonce: randomBytes(32) }, /nonce/],
    ["a certificate of another key", { key: keys.other.publicKey }, /does not equal credCert/],
  ])("refuses %s", async (_name, options, why) => {
    await expect(register(apple(options))).rejects.toThrow(why);
  });
});

describe("a sign-in with a passkey", () => {
  const challenge = randomBytes(32).toString("base64url");
  const key = new SoftAuthenticator(ORIGIN, RP_ID);
  /** The library's answer to an assertion whose DER signature `change` may alter. */
  const signIn = async (change: (signature: Buffer) => Buffer = (signature) => signature, signer = key) => {
    const sent = signer.sign({ challenge });
    const signature = change(Buffer.from(sent.response.signature, "base64url")).toString("base64url");
    const response = { ...sent, id: key.id, rawId: key.id, response: { ...sent.response, signature } };
    const credential = { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: 0 };
    return verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true, credential });
  };
  /** Whether it passed; an error is a refusal too. */
  const passes = (...given: Parameters<typeof signIn>): Promise<boolean> => signIn(...given).then(({ verified }) => verified, () => false);

  it("passes with the registered key's signature", async () => {
    expect(await passes()).toBe(true);
  });

  it.each<[string, (signature: Buffer) => Buffer]>([
    ["a changed signature", (signature) => Buffer.concat([signature.subarray(0, -1), Buffer.from([(signature.at(-1) ?? 0) ^ 1])])],
    ["a signature that ends early", (signature) => signature.subarray(0, -4)],
    ["a signature of zeros", () => der.seq(der.int(0), der.int(0))],
    ["a signature with one number", (signature) => der.seq(signature.subarray(2, 4 + (signature[3] ?? 0)))],
    ["an empty signature", () => Buffer.alloc(0)],
  ])("refuses %s", async (_name, change) => {
    expect(await passes(change)).toBe(false);
  });

  it("refuses the signature of another key", async () => {
    expect(await passes(undefined, new SoftAuthenticator(ORIGIN, RP_ID))).toBe(false);
  });
});
