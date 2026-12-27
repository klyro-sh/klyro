import { createHash, createPublicKey, X509Certificate as NodeCertificate, type webcrypto } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import * as tls from "node:tls";
import "reflect-metadata";
import { AsnConvert } from "@peculiar/asn1-schema";
import { NameConstraints, SubjectPublicKeyInfo } from "@peculiar/asn1-x509";
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  ExtendedKeyUsageExtension,
  type Extension,
  type JsonGeneralName,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY, systemClock } from "../src/clock.js";
import { createEgressAuthority, type EgressAuthority, type HostCredentials } from "../src/egress/authority.js";
import { FakeClock } from "./helpers.js";
import { stripComments } from "./strip-comments.js";

const HOUR = 60 * 60_000;
const HOST = "api.example.com";
const NOW = Date.UTC(2026, 11, 1, 12);
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const ECDSA_SHA256 = { name: "ECDSA", hash: "SHA-256" };

const make = (hosts: readonly string[] = [HOST], clock: { now(): number } = systemClock): Promise<EgressAuthority> => createEgressAuthority({ hosts, clock });

const sockets: tls.TLSSocket[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
});

/** A TLS handshake in memory, with a client that trusts only `ca`: no port, no network, no key files. */
async function handshake(ca: string, { key, cert }: HostCredentials, servername: string): Promise<boolean> {
  const [here, peer] = duplexPair();
  const server = new tls.TLSSocket(here, { isServer: true, key, cert });
  server.on("error", () => {});
  const client = tls.connect({ socket: peer, ca, servername });
  sockets.push(server, client);
  return new Promise((resolve, reject) => {
    client.once("secureConnect", () => resolve(client.authorized));
    client.on("error", reject);
  });
}

/** An authority made with a pair the test holds, and a way to sign any name with that pair. */
async function withKeys(): Promise<{ authority: EgressAuthority; signed: (name: JsonGeneralName) => Promise<HostCredentials> }> {
  const keys = await crypto.subtle.generateKey(ECDSA, false, ["sign", "verify"]);
  const authority = await createEgressAuthority({ hosts: [HOST], clock: systemClock, keys });
  const signed = async (name: JsonGeneralName): Promise<HostCredentials> => {
    const { key } = await authority.credentialsFor(HOST);
    const certificate = await X509CertificateGenerator.create({
      issuer: new X509Certificate(authority.certificate).subjectName,
      publicKey: createPublicKey(key).export({ type: "spki", format: "der" }),
      signingKey: keys.privateKey,
      signingAlgorithm: ECDSA_SHA256,
      notBefore: new Date(Date.now() - HOUR),
      notAfter: new Date(Date.now() + DAY),
      extensions: [new SubjectAlternativeNameExtension([name], true), new BasicConstraintsExtension(false, undefined, true)],
    });
    return { key, cert: certificate.toString("pem") };
  };
  return { authority, signed };
}

describe("a TLS client that trusts only the authority", () => {
  it("accepts a listed host's certificate, and refuses it for another name", async () => {
    const authority = await make();
    const credentials = await authority.credentialsFor(HOST);
    expect(await handshake(authority.certificate, credentials, HOST)).toBe(true);
    await expect(handshake(authority.certificate, credentials, "other.example.com")).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  it("refuses what the authority's own key signed for another name or an address, by the name constraints", async () => {
    const { authority, signed } = await withKeys();
    // The same signing by hand is accepted for the listed host, so only the name makes the difference.
    expect(await handshake(authority.certificate, await signed({ type: "dns", value: HOST }), HOST)).toBe(true);
    await expect(handshake(authority.certificate, await signed({ type: "dns", value: "evil.test" }), "evil.test")).rejects.toThrow("permitted subtree violation");
    await expect(handshake(authority.certificate, await signed({ type: "ip", value: "127.0.0.1" }), "")).rejects.toThrow("excluded subtree violation");
    await expect(handshake(authority.certificate, await signed({ type: "ip", value: "::1" }), "")).rejects.toThrow("excluded subtree violation");
  });

  it("refuses a certificate that a host's certificate issued", async () => {
    const authority = await make();
    const host = await authority.credentialsFor(HOST);
    const pkcs8 = Buffer.from(host.key.replace(/-----[^-]+-----|\s/g, ""), "base64");
    const signingKey = await crypto.subtle.importKey("pkcs8", pkcs8, ECDSA, false, ["sign"]);
    const issuer = new X509Certificate(host.cert);
    const below = await X509CertificateGenerator.create({
      subject: "CN=below",
      issuer: issuer.subjectName,
      publicKey: issuer.publicKey,
      signingKey,
      signingAlgorithm: ECDSA_SHA256,
      notBefore: new Date(Date.now() - HOUR),
      notAfter: new Date(Date.now() + DAY),
      extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: HOST }])],
    });
    expect(await below.verify({ publicKey: issuer.publicKey, signatureOnly: true })).toBe(true);
    const chain = `${below.toString("pem")}\n${host.cert}\n`;
    await expect(handshake(authority.certificate, { key: host.key, cert: chain }, HOST)).rejects.toThrow("key usage does not include certificate signing");
    expect(await handshake(authority.certificate, host, HOST)).toBe(true);
  });
});

describe("the hosts", () => {
  const altName = async (authority: EgressAuthority, host: string) => new NodeCertificate((await authority.credentialsFor(host)).cert).subjectAltName;
  const refuses = async (authority: EgressAuthority, hosts: readonly string[]) => {
    for (const host of hosts) {
      expect(authority.covers(host), host).toBe(false);
      await expect(authority.credentialsFor(host), host).rejects.toThrow("makes no certificate for that host");
    }
  };

  it("under a wildcard get a certificate for the exact name, at any depth", async () => {
    const authority = await make(["*.example.com"]);
    expect(authority.covers("a.b.example.com")).toBe(true);
    expect(await altName(authority, "a.b.example.com")).toBe("DNS:a.b.example.com");
    await refuses(authority, ["example.com", "badexample.com", "example.com.evil.test"]);
  });

  it("that are exact match nothing else", async () => {
    await refuses(await make(), ["x.api.example.com", "example.com", "127.0.0.1", ""]);
  });

  it("are refused under a wildcard when they are no DNS name", async () => {
    const long = `${"a".repeat(63)}.`.repeat(4);
    const name254 = `${long.slice(0, 254 - ".example.com".length - 1)}b.example.com`;
    expect(name254).toHaveLength(254);
    const authority = await make(["*.example.com"]);
    await refuses(authority, ["*.example.com", "*.a.example.com", "a..example.com", "a_b.example.com", ".example.com", "a\u0000.example.com", `${"a".repeat(64)}.example.com`, name254]);
    // One character less is a name.
    expect(authority.covers(name254.slice(1))).toBe(true);
  });

  it("are compared in lower case and without a dot at the end", async () => {
    const authority = await make();
    expect(authority.covers("API.Example.com.")).toBe(true);
    expect(await authority.credentialsFor("API.Example.com.")).toEqual(await authority.credentialsFor(HOST));
  });

  it("are checked when the authority is made", async () => {
    for (const hosts of [[], ["*"], ["https://api.example.com"], ["127.0.0.1"], ["API.example.com"], ["api.example.com:443"], [HOST, "*.*.example.com"]]) {
      await expect(make(hosts), JSON.stringify(hosts)).rejects.toThrow(/an egress authority/);
    }
  });
});

describe("the certificates", () => {
  const extension = <T extends Extension>(certificate: X509Certificate, type: new (...args: never[]) => T): T => {
    const found = certificate.extensions.filter((e): e is T => e instanceof type);
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it("are a CA and a host's certificate, with their dates", async () => {
    const clock = new FakeClock(NOW);
    const authority = await make([HOST, "*.example.org"], clock);
    const root = new NodeCertificate(authority.certificate);
    const host = new NodeCertificate((await authority.credentialsFor(HOST)).cert);
    expect(root.ca).toBe(true);
    expect(host.ca).toBe(false);
    for (const certificate of [root, host]) {
      expect(certificate.validFromDate.getTime()).toBe(NOW - HOUR);
      expect(certificate.validToDate.getTime()).toBe(NOW + 365 * DAY);
    }
    // A later certificate ends with its authority.
    clock.advance(10 * DAY);
    const later = new NodeCertificate((await authority.credentialsFor("a.example.org")).cert);
    expect(later.validFromDate.getTime()).toBe(NOW + 10 * DAY - HOUR);
    expect(later.validToDate.getTime()).toBe(NOW + 365 * DAY);
    expect(new NodeCertificate((await make()).certificate).subject).not.toBe(root.subject);
  });

  it("hold the authority's extensions", async () => {
    const root = new X509Certificate((await make([HOST, "*.example.org"])).certificate);
    expect(root.subject).toMatch(/^CN=Klyro egress [0-9a-f]{16}$/);
    expect(root.signatureAlgorithm).toMatchObject({ name: "ECDSA", hash: { name: "SHA-256" } });
    expect(root.publicKey.algorithm).toMatchObject(ECDSA);
    expect(root.extensions).toHaveLength(4);
    expect(extension(root, BasicConstraintsExtension)).toMatchObject({ critical: true, ca: true, pathLength: 0 });
    expect(extension(root, KeyUsagesExtension)).toMatchObject({ critical: true, usages: KeyUsageFlags.keyCertSign });

    const bits = AsnConvert.parse(root.publicKey.rawData, SubjectPublicKeyInfo).subjectPublicKey;
    const keyId = createHash("sha256").update(new Uint8Array(bits)).digest("hex").slice(0, 40);
    expect(extension(root, SubjectKeyIdentifierExtension)).toMatchObject({ critical: false, keyId });

    const constraints = root.getExtension("2.5.29.30");
    expect(constraints?.critical).toBe(true);
    const { permittedSubtrees, excludedSubtrees } = AsnConvert.parse(constraints!.value, NameConstraints);
    expect(permittedSubtrees?.map((s) => s.base.dNSName)).toEqual([HOST, "example.org"]);
    expect(excludedSubtrees?.map((s) => s.base.iPAddress)).toEqual(["0.0.0.0/0", "::/0"]);
  });

  it("hold a host's extensions, with a serial number of its own and the key all hosts share", async () => {
    const authority = await make(["*.example.com"]);
    const root = new X509Certificate(authority.certificate);
    const first = new X509Certificate((await authority.credentialsFor("a.example.com")).cert);
    const second = new X509Certificate((await authority.credentialsFor("b.example.com")).cert);
    expect(first.subject).toBe("");
    expect(first.issuer).toBe(root.subject);
    expect(first.signatureAlgorithm).toMatchObject({ name: "ECDSA", hash: { name: "SHA-256" } });
    expect(first.extensions).toHaveLength(5);
    const names = extension(first, SubjectAlternativeNameExtension);
    expect(names.critical).toBe(true);
    expect(names.names.toJSON()).toEqual([{ type: "dns", value: "a.example.com" }]);
    expect(extension(first, BasicConstraintsExtension)).toMatchObject({ critical: true, ca: false, pathLength: undefined });
    expect(extension(first, KeyUsagesExtension)).toMatchObject({ critical: true, usages: KeyUsageFlags.digitalSignature });
    expect(extension(first, ExtendedKeyUsageExtension)).toMatchObject({ critical: false, usages: ["1.3.6.1.5.5.7.3.1"] });
    expect(extension(first, AuthorityKeyIdentifierExtension)).toMatchObject({ critical: false, keyId: extension(root, SubjectKeyIdentifierExtension).keyId });

    expect(first.serialNumber).not.toBe(second.serialNumber);
    expect(first.publicKey.equal(second.publicKey)).toBe(true);
    expect(first.publicKey.equal(root.publicKey)).toBe(false);

    const long = `${"a".repeat(63)}.example.com`;
    const { cert } = await authority.credentialsFor(long);
    expect(new X509Certificate(cert).subject).toBe("");
    expect(new NodeCertificate(cert).subjectAltName).toBe(`DNS:${long}`);
  });
});

describe("credentials", () => {
  it("are refused once less than a day of the authority is left, also for a host that had some", async () => {
    const clock = new FakeClock(NOW);
    const authority = await make(["*.example.com"], clock);
    const before = await authority.credentialsFor("a.example.com");
    clock.advance(364 * DAY);
    expect(await authority.credentialsFor("a.example.com")).toBe(before);
    clock.advance(1);
    await expect(authority.credentialsFor("a.example.com")).rejects.toThrow("about to end");
    await expect(authority.credentialsFor("b.example.com")).rejects.toThrow("about to end");
  });

  it("are made once for two calls at once", async () => {
    const authority = await make();
    const [one, two] = await Promise.all([authority.credentialsFor(HOST), authority.credentialsFor(HOST)]);
    expect(one.cert).toBe(two.cert);
  });

  it("are kept for the 100 hosts used last", async () => {
    const authority = await make(["*.example.com"]);
    const cert = async (host: string) => (await authority.credentialsFor(`${host}.example.com`)).cert;
    const others = (prefix: string, count: number) => Promise.all(Array.from({ length: count }, (_, i) => cert(`${prefix}${i}`)));
    const first = await cert("first");
    await others("a", 100);
    const again = await cert("first");
    expect(again).not.toBe(first);
    await others("b", 99);
    expect(await cert("first")).toBe(again);
    await cert("one-more");
    expect(await cert("first")).toBe(again);
  });

  it("are made again after a signing that failed", async () => {
    const authority = await make();
    vi.spyOn(crypto.subtle, "sign").mockRejectedValueOnce(new Error("no signature"));
    await expect(authority.credentialsFor(HOST)).rejects.toThrow("no signature");
    expect(await handshake(authority.certificate, await authority.credentialsFor(HOST), HOST)).toBe(true);
  });
});

it("makes its own key as one that cannot be exported, and gives no CryptoKey out", async () => {
  const generate = vi.spyOn(crypto.subtle, "generateKey");
  const authority = await make();
  const pairs = await Promise.all(generate.mock.results.map((result) => result.value as Promise<webcrypto.CryptoKeyPair>));
  expect(generate.mock.calls.map(([, extractable]) => extractable).sort()).toEqual([false, true]);
  const spki = async (pair: webcrypto.CryptoKeyPair) => Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
  const publicKey = (pem: string) => Buffer.from(new X509Certificate(pem).publicKey.rawData).toString("base64");
  const own = pairs[generate.mock.calls.findIndex(([, extractable]) => !extractable)]!;
  const shared = pairs[generate.mock.calls.findIndex(([, extractable]) => extractable)]!;

  expect(await spki(own)).toBe(publicKey(authority.certificate));
  await expect(crypto.subtle.exportKey("pkcs8", own.privateKey)).rejects.toThrow();
  const credentials = await authority.credentialsFor(HOST);
  expect(await spki(shared)).toBe(publicKey(credentials.cert));
  expect(generate).toHaveBeenCalledTimes(2);

  expect(Object.keys(authority).sort()).toEqual(["certificate", "covers", "credentialsFor"]);
  for (const value of [...Object.values(authority), ...Object.values(credentials)]) expect(value).not.toBeInstanceOf(CryptoKey);
});

it("is the only file under src/ that imports the certificate library or what it needs", async () => {
  const LIBRARY = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](?:@peculiar\/(?:x509|asn1-x509|asn1-schema)|reflect-metadata)(?:\/[^"']*)?["']/;
  for (const line of ['import "reflect-metadata";', "import { X } from '@peculiar/x509';", 'await import("@peculiar/asn1-schema")', 'require("@peculiar/asn1-x509/build")']) expect(line).toMatch(LIBRARY);
  const src = join(import.meta.dirname, "../src");
  const found: string[] = [];
  for (const file of await readdir(src, { recursive: true })) {
    if (/\.tsx?$/.test(file) && LIBRARY.test(stripComments(await readFile(join(src, file), "utf8"), file))) found.push(file);
  }
  expect(found).toEqual([join("egress", "authority.ts")]);
});
