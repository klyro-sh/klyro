import { isIPv4 } from "node:net";
import { HOST_ENTRY } from "../patterns.js";

/** A name as a request may ask for it: labels with nothing empty between the dots. */
const NAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
/** A name that ends in a number is an IPv4 address to a URL parser and to the system's lookup, however it is spelled. */
const ENDS_IN_NUMBER = /(^|\.)(\d+|0x[0-9a-f]*)$/;

interface Entry {
  /** The name or IPv4 address; for a wildcard, what stands after its `*`, with the dot. */
  readonly name: string;
  readonly wildcard: boolean;
  /** Undefined allows every port. */
  readonly port: number | undefined;
}

export interface Allowlist {
  /** Whether a request for `host`, as `hostKey` gives it, may go to `port`. */
  allows(host: string, port: number): boolean;
  /** Whether one entry allows every name that ends in `suffix`, such as `.example.com`, on `port`. */
  allowsBelow(suffix: string, port: number): boolean;
  /** Whether an entry names this very IPv4 address and allows `port`; a wildcard never does. */
  namesAddress(address: string, port: number): boolean;
}

/** A host as the list compares it: in lower case and without one trailing dot. */
export function hostKey(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

function parseEntry(text: string): Entry {
  const [host = "", portText] = text.split(":");
  const port = portText === undefined ? undefined : Number(portText);
  if (!HOST_ENTRY.test(text) || (port !== undefined && (port < 1 || port > 65_535))) {
    throw new Error(`"${text}" is not a host such as example.com, *.example.com or example.com:8080`);
  }
  const wildcard = host.startsWith("*.");
  return { name: hostKey(wildcard ? host.slice(1) : host), wildcard, port };
}

/** Reads the entries of a list; throws on one that does not have the form of `sessions.network.allow`. */
export function parseAllowlist(hosts: readonly string[]): Allowlist {
  const entries = hosts.map(parseEntry);
  const covers = (entry: Entry, port: number): boolean => entry.port === undefined || entry.port === port;
  const namesAddress = (address: string, port: number): boolean =>
    isIPv4(address) && entries.some((e) => !e.wildcard && e.name === address && covers(e, port));
  return {
    namesAddress,
    allowsBelow: (suffix, port) => entries.some((e) => e.wildcard && suffix.endsWith(e.name) && covers(e, port)),
    allows(host, port) {
      if (isIPv4(host)) return namesAddress(host, port);
      if (!NAME.test(host) || ENDS_IN_NUMBER.test(host)) return false;
      return entries.some((e) => (e.wildcard ? host.endsWith(e.name) : host === e.name) && covers(e, port));
    },
  };
}
