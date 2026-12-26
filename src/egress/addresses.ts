import { BlockList, isIPv4, isIPv6, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import type { Allowlist } from "./allowlist.js";

/** One address of a lookup's answer, as `dns.lookup` gives it. */
export interface Address {
  readonly address: string;
  readonly family: number;
}

const REFUSED_SUBNETS = [
  // This machine.
  ["0.0.0.0", 8, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  // Link-local, which holds most clouds' metadata address, and multicast and broadcast.
  ["169.254.0.0", 16, "ipv4"],
  ["fe80::", 10, "ipv6"],
  ["224.0.0.0", 4, "ipv4"],
  ["ff00::", 8, "ipv6"],
  ["255.255.255.255", 32, "ipv4"],
  // Metadata addresses outside link-local.
  ["100.100.100.200", 32, "ipv4"],
  ["168.63.129.16", 32, "ipv4"],
  ["192.0.0.192", 32, "ipv4"],
  ["fd00:ec2::", 32, "ipv6"],
  ["fd20:ce::254", 128, "ipv6"],
  ["fd00:c1::a9fe:a9fe", 128, "ipv6"],
  ["fd00:42::42", 128, "ipv6"],
  ["fd00:a9fe:a9fe::1", 128, "ipv6"],
  ["fd00:100::100:200", 128, "ipv6"],
  // Tailscale's own service on this machine.
  ["100.100.100.100", 32, "ipv4"],
] as const;

const refused = new BlockList();
for (const [net, prefix, family] of REFUSED_SUBNETS) refused.addSubnet(net, prefix, family);

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");

/** The eight 16-bit groups of an IPv6 address. */
function ipv6Groups(address: string): number[] {
  // The URL parser writes every spelling, a dotted tail included, as hex groups with at most one "::".
  const [head = "", tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const groups = (text: string): number[] => (text === "" ? [] : text.split(":").map((g) => Number.parseInt(g, 16)));
  const left = groups(head);
  const right = groups(tail ?? "");
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** What stands before the IPv4 address in an IPv6 one that ends in it: mapped, translated, compatible and NAT64. */
const IPV4_PREFIXES = new Set(["0,0,0,0,0,65535", "0,0,0,0,65535,0", "0,0,0,0,0,0", [0x64, 0xff9b, 0, 0, 0, 0].join()]);

/** The IPv4 address an IPv6 one carries, 6to4 included. */
function embeddedIpv4(groups: readonly number[]): string | undefined {
  const dotted = (high = 0, low = 0): string => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  if (groups[0] === 0x2002) return dotted(groups[1], groups[2]);
  return IPV4_PREFIXES.has(groups.slice(0, 6).join()) ? dotted(groups[6], groups[7]) : undefined;
}

const withoutZone = (address: string): string => address.replace(/%.*$/, "");

/** Whether no name may lead to `address`; `own` are the addresses of this machine's interfaces. */
export function isRefusedAddress(address: string, own: readonly string[]): boolean {
  if (isIPv4(address)) return refused.check(address, "ipv4") || own.includes(address);
  const plain = withoutZone(address);
  if (!isIPv6(plain)) return true;
  const groups = ipv6Groups(plain);
  const isOwn = own.some((o) => isIPv6(withoutZone(o)) && ipv6Groups(withoutZone(o)).join() === groups.join());
  const ipv4 = embeddedIpv4(groups);
  return isOwn || refused.check(plain, "ipv6") || (ipv4 !== undefined && isRefusedAddress(ipv4, own));
}

/** The addresses of this machine's interfaces now. */
export function ownAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((i) => i.address));
}

const isLocalhost = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");
const isLoopback = (address: string): boolean => (isIPv4(address) ? loopback.check(address, "ipv4") : address === "::1");

/**
 * Asks `resolve` once for `host`, which the list allows on `port`, and returns
 * the addresses a request may go to: none when every one is refused.
 */
export async function allowedAddresses(
  host: string,
  port: number,
  list: Allowlist,
  resolve: (host: string) => Promise<readonly Address[]>,
): Promise<Address[]> {
  const answers = isIPv4(host) ? [{ address: host, family: 4 }] : await resolve(host);
  const own = ownAddresses();
  return answers.filter(
    ({ address }) => !isRefusedAddress(address, own) || list.namesAddress(address, port) || (isLocalhost(host) && isLoopback(address)),
  );
}

/** A `lookup` for node:net that only hands out `addresses`, in both forms Node asks for, and never looks anything up. */
export function fixedLookup(addresses: readonly Address[]): LookupFunction {
  return (_host, options, callback) => {
    process.nextTick(() => {
      const [first] = addresses;
      if (first === undefined) callback(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), "");
      else if (options.all === true) callback(null, addresses.map((a) => ({ ...a })));
      else callback(null, first.address, first.family);
    });
  };
}
