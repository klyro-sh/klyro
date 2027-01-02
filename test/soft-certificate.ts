import { type KeyObject, sign } from "node:crypto";

/**
 * X.509 certificates for tests, written byte by byte and signed by node:crypto.
 * No certificate package has a part in them, so they can test one.
 */

const tlv = (tag: number, content: Buffer): Buffer => {
  const { length } = content;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
};

export const der = {
  seq: (...parts: readonly Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts)),
  set: (...parts: readonly Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts)),
  int: (value: number): Buffer => tlv(0x02, Buffer.from([value])),
  enumerated: (value: number): Buffer => tlv(0x0a, Buffer.from([value])),
  bool: (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0])),
  octets: (value: Buffer): Buffer => tlv(0x04, value),
  bits: (value: Buffer, unused = 0): Buffer => tlv(0x03, Buffer.concat([Buffer.from([unused]), value])),
  text: (value: string): Buffer => tlv(0x0c, Buffer.from(value, "utf8")),
  null: (): Buffer => tlv(0x05, Buffer.alloc(0)),
  /** A constructed context tag, for tags over 30 in the long form. */
  tagged: (tag: number, content: Buffer): Buffer => {
    if (tag < 31) return tlv(0xa0 | tag, content);
    const rest = tlv(0, content).subarray(1);
    return Buffer.concat([Buffer.from([0xbf, 0x80 | (tag >> 7), tag & 127]), rest]);
  },
  oid: (dotted: string): Buffer => {
    const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
    const bytes = [first * 40 + second, ...rest].flatMap((n) => {
      const groups = [n % 128];
      for (let left = Math.floor(n / 128); left > 0; left = Math.floor(left / 128)) groups.unshift((left % 128) | 128);
      return groups;
    });
    return tlv(0x06, Buffer.from(bytes));
  },
};

/** A name, each attribute by its OID. */
export type SoftName = ReadonlyArray<readonly [oid: string, value: string]>;

export const nameOf = (name: SoftName): Buffer => der.seq(...name.map(([oid, value]) => der.set(der.seq(der.oid(oid), der.text(value)))));

export const extension = (oid: string, value: Buffer, critical = false): Buffer => der.seq(der.oid(oid), ...(critical ? [der.bool(true)] : []), der.octets(value));

export const caExtension = (ca: boolean): Buffer => extension("2.5.29.19", der.seq(...(ca ? [der.bool(true)] : [])), true);

const ECDSA_SHA256 = der.seq(der.oid("1.2.840.10045.4.3.2"));

export interface SoftCertificate {
  readonly subject: SoftName;
  readonly issuer: SoftName;
  readonly publicKey: KeyObject;
  /** The issuer's P-256 key. */
  readonly signer: KeyObject;
  readonly extensions?: readonly Buffer[];
  /** UTC times as `YYMMDDhhmmssZ`. */
  readonly from?: string;
  readonly until?: string;
}

let serial = 0;

export function softCertificate({ subject, issuer, publicKey, signer, extensions = [], from = "200101000000Z", until = "491231235959Z" }: SoftCertificate): Buffer {
  serial = (serial % 127) + 1;
  const time = (value: string): Buffer => tlv(0x17, Buffer.from(value, "ascii"));
  const body = der.seq(
    der.tagged(0, der.int(2)),
    der.int(serial),
    ECDSA_SHA256,
    nameOf(issuer),
    der.seq(time(from), time(until)),
    nameOf(subject),
    publicKey.export({ format: "der", type: "spki" }),
    ...(extensions.length > 0 ? [der.tagged(3, der.seq(...extensions))] : []),
  );
  return der.seq(body, ECDSA_SHA256, der.bits(sign("sha256", body, signer)));
}
