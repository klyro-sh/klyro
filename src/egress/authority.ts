import { createHash, randomBytes, type webcrypto } from "node:crypto";
// Before @peculiar/x509, which throws without it.
import "reflect-metadata";
import { AsnConvert } from "@peculiar/asn1-schema";
import { GeneralName, GeneralSubtree, GeneralSubtrees, id_ce_nameConstraints, NameConstraints } from "@peculiar/asn1-x509";
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  Extension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { type Clock, DAY } from "../clock.js";
import { DNS_NAME } from "../environments/model.js";
import { hostKey } from "./allowlist.js";

/**
 * A certificate authority limited to a list of hosts (SPEC "Injection"), for
 * the egress proxy to end TLS for the hosts that have a secret. Its private
 * key cannot be exported, stays in this process's memory, and nothing here
 * gives it out. So it is neither stored nor rotated: a process that needs a
 * new authority makes one. serve.ts makes one for each session whose file names
 * an environment, and authority-files.ts writes its certificate for the
 * session's tools.
 */

const HOUR = 60 * 60_000;
const LIFETIME = 365 * DAY;
/** An authority with less than this left gives no more credentials. */
const LAST_DAY = DAY;
/** A wildcard allows any number of names, so only this many hosts' credentials are kept. */
const MAX_KEPT = 100;

/** Every address of both families. */
const ALL_ADDRESSES = ["0.0.0.0/0", "::/0"];

/** What a TLS server needs to answer as one host, both PEM. */
export interface HostCredentials {
  readonly key: string;
  readonly cert: string;
}

export interface EgressAuthority {
  /** The authority's certificate, as PEM. */
  readonly certificate: string;
  /** Whether `host` matches one of the authority's hosts; false for anything that is not a DNS name. */
  covers(host: string): boolean;
  /** Rejects for a host `covers` says no to, and once less than a day of the authority is left. */
  credentialsFor(host: string): Promise<HostCredentials>;
}

export interface EgressAuthorityOptions {
  /** Exact names, and `*.example.com` for the subdomains of a name at any depth, as an environment's entry holds them. */
  readonly hosts: readonly string[];
  readonly clock: Pick<Clock, "now">;
  /** For tests only: the authority's key pair. Without it the authority makes one that cannot be exported. */
  readonly keys?: webcrypto.CryptoKeyPair;
}

const WILDCARD = "*.";
/** An entry's name, for a wildcard what stands after its `*.`. */
const baseOf = (entry: string): string => (entry.startsWith(WILDCARD) ? entry.slice(WILDCARD.length) : entry);

/** The names this authority may sign for. A kind of name that is not listed is unlimited, so addresses are excluded. */
function nameConstraints(hosts: readonly string[]): Extension {
  const subtrees = (names: GeneralName[]) => new GeneralSubtrees(names.map((base) => new GeneralSubtree({ base })));
  const constraints = new NameConstraints({
    permittedSubtrees: subtrees(hosts.map((host) => new GeneralName({ dNSName: baseOf(host) }))),
    excludedSubtrees: subtrees(ALL_ADDRESSES.map((iPAddress) => new GeneralName({ iPAddress }))),
  });
  return new Extension(id_ce_nameConstraints, true, AsnConvert.serialize(constraints));
}

/** What can be wrong with a session's certificate, in the words doctor shows. */
export type CertificateProblem = "not readable" | "expired" | "not limited to its hosts";

/**
 * What is wrong at `now` with the certificates in a session's file, which must
 * each be of an authority for exactly `hosts` with a day left; undefined when
 * nothing is.
 */
export function certificateProblem(pem: string, hosts: readonly string[], now: number): CertificateProblem | undefined {
  let certificates: X509Certificate[];
  try {
    certificates = PemConverter.decodeWithHeaders(pem).flatMap(({ type, rawData }) => (type === PemConverter.CertificateTag ? [new X509Certificate(rawData)] : []));
  } catch {
    return "not readable";
  }
  if (certificates.length === 0) return "not readable";
  if (certificates.some(({ notBefore, notAfter }) => now < notBefore.getTime() || notAfter.getTime() - now < LAST_DAY)) return "expired";
  return certificates.every((certificate) => limitedTo(certificate, hosts)) ? undefined : "not limited to its hosts";
}

/** Whether this is an authority that may sign for `hosts`, for all of them, and for no other name or address. */
function limitedTo(certificate: X509Certificate, hosts: readonly string[]): boolean {
  try {
    if (certificate.getExtension(BasicConstraintsExtension)?.ca !== true) return false;
    const [limits, ...others] = certificate.extensions.filter(({ type }) => type === id_ce_nameConstraints);
    if (limits === undefined || others.length > 0 || !limits.critical) return false;
    const { permittedSubtrees, excludedSubtrees } = AsnConvert.parse(limits.value, NameConstraints);
    // Another kind of name has no dNSName, so it is in no set of hosts.
    const permitted = new Set([...(permittedSubtrees ?? [])].map(({ base }) => base.dNSName));
    const excluded = new Set([...(excludedSubtrees ?? [])].map(({ base }) => base.iPAddress));
    const wanted = new Set(hosts.map(baseOf));
    return permitted.size === wanted.size && [...wanted].every((name) => permitted.has(name)) && ALL_ADDRESSES.every((all) => excluded.has(all));
  } catch {
    return false;
  }
}

export async function createEgressAuthority({ hosts, clock, keys }: EgressAuthorityOptions): Promise<EgressAuthority> {
  if (hosts.length === 0) throw new Error("an egress authority needs at least one host");
  if (!hosts.every((host) => DNS_NAME.test(baseOf(host)))) {
    throw new Error("a host of an egress authority is an exact name such as api.example.com, or *. before one, in lower case, with no port or address");
  }
  const exact = new Set(hosts.filter((host) => !host.startsWith(WILDCARD)));
  const suffixes = hosts.filter((host) => host.startsWith(WILDCARD)).map((host) => `.${baseOf(host)}`);
  const matches = (name: string): boolean => DNS_NAME.test(name) && (exact.has(name) || suffixes.some((suffix) => name.endsWith(suffix)));

  const authority = keys ?? (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]));
  // node:tls takes a key as PEM, so the hosts' own pair can be exported.
  const shared = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = PemConverter.encode(await crypto.subtle.exportKey("pkcs8", shared.privateKey), "PRIVATE KEY");

  // RFC 7093, method 1. For an elliptic curve key, the raw form is the bits of subjectPublicKey.
  const point = await crypto.subtle.exportKey("raw", authority.publicKey);
  const keyId = createHash("sha256").update(new Uint8Array(point)).digest("hex").slice(0, 40);

  const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" };
  const made = clock.now();
  const end = made + LIFETIME;
  const root = await X509CertificateGenerator.createSelfSigned({
    name: `CN=Klyro egress ${randomBytes(8).toString("hex")}`,
    keys: authority,
    signingAlgorithm,
    notBefore: new Date(made - HOUR),
    notAfter: new Date(end),
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true),
      new SubjectKeyIdentifierExtension(keyId),
      nameConstraints(hosts),
    ],
  });

  async function issue(host: string, now: number): Promise<HostCredentials> {
    // No subject: a common name holds 64 characters at most. The alternative name is critical because of it.
    const certificate = await X509CertificateGenerator.create({
      issuer: root.subjectName,
      publicKey: shared.publicKey,
      signingKey: authority.privateKey,
      signingAlgorithm,
      notBefore: new Date(now - HOUR),
      notAfter: new Date(Math.min(now + LIFETIME, end)),
      extensions: [
        new SubjectAlternativeNameExtension([{ type: "dns", value: host }], true),
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth]),
        new AuthorityKeyIdentifierExtension(keyId),
      ],
    });
    return { key, cert: certificate.toString("pem") };
  }

  /** By host, the one used longest ago first. */
  const kept = new Map<string, Promise<HostCredentials>>();

  return {
    certificate: root.toString("pem"),
    covers: (host) => matches(hostKey(host)),
    async credentialsFor(host) {
      const name = hostKey(host);
      if (!matches(name)) throw new Error("the egress authority makes no certificate for that host");
      const now = clock.now();
      if (end - now < LAST_DAY) throw new Error("the egress authority is about to end; make a new one");
      const credentials = kept.get(name) ?? issue(name, now);
      kept.delete(name);
      kept.set(name, credentials);
      const [oldest] = kept.keys();
      if (kept.size > MAX_KEPT && oldest !== undefined) kept.delete(oldest);
      try {
        return await credentials;
      } catch (error) {
        if (kept.get(name) === credentials) kept.delete(name);
        throw error;
      }
    },
  };
}
