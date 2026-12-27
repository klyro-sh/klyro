import { describe, expect, it } from "vitest";
import { hostKey, parseAllowlist } from "../src/egress/allowlist.js";

/** Whether `hosts` allow a request for `host`, written as a client might. */
const allows = (hosts: string[], host: string, port = 443): boolean => parseAllowlist(hosts).allows(hostKey(host), port);

describe("the egress proxy's list", () => {
  it("allows an exact name, in any case and with one trailing dot", () => {
    for (const host of ["example.com", "EXAMPLE.com", "example.com."]) expect(allows(["Example.com"], host), host).toBe(true);
    expect(allows(["example.com."], "example.com")).toBe(true);
    for (const host of ["example.com..", "www.example.com", "notexample.com", "example.co", "example.com.evil.test", ""]) {
      expect(allows(["example.com"], host), host).toBe(false);
    }
  });

  it("lets a wildcard match subdomains at any depth, and never the name itself", () => {
    for (const host of ["a.example.com", "a.b.example.com", "_x.example.com"]) expect(allows(["*.example.com"], host), host).toBe(true);
    for (const host of ["example.com", ".example.com", "a..example.com", "evilexample.com", "a%00.example.com", "a/b.example.com"]) {
      expect(allows(["*.example.com"], host), host).toBe(false);
    }
  });

  it("allows only the port an entry names, and every port without one", () => {
    expect(allows(["example.com:8080"], "example.com", 8080)).toBe(true);
    expect(allows(["example.com:8080"], "example.com", 443)).toBe(false);
    expect(allows(["*.example.com:8080"], "a.example.com", 443)).toBe(false);
    expect(allows(["example.com"], "example.com", 1)).toBe(true);
    expect(allows(["example.com:1", "example.com:2"], "example.com", 2)).toBe(true);
  });

  it("allows an IPv4 address only by an exact entry, in its usual spelling", () => {
    expect(allows(["10.0.0.1"], "10.0.0.1")).toBe(true);
    expect(allows(["10.0.0.1:80"], "10.0.0.1", 443)).toBe(false);
    expect(allows(["10.0.0.1"], "10.0.0.2")).toBe(false);
    expect(allows(["*.0.0.1"], "127.0.0.1")).toBe(false);
    for (const spelling of ["0x7f.1", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "127.0.0.01"]) {
      expect(allows(["127.0.0.1", spelling, "*.1", "*.0.0.01"], spelling), spelling).toBe(false);
    }
  });

  it("refuses every IPv6 literal", () => {
    for (const host of ["[::1]", "::1", "[::ffff:127.0.0.1]"]) expect(allows(["127.0.0.1", "*.1"], host), host).toBe(false);
  });

  it("names an address only by an exact entry that allows the port", () => {
    const list = parseAllowlist(["127.0.0.1:3000", "*.0.0.2", "10.0.0.1"]);
    expect(list.namesAddress("127.0.0.1", 3000)).toBe(true);
    expect(list.namesAddress("127.0.0.1", 3001)).toBe(false);
    expect(list.namesAddress("127.0.0.2", 3000)).toBe(false);
    expect(list.namesAddress("10.0.0.1", 1)).toBe(true);
    expect(list.namesAddress("::ffff:127.0.0.1", 3000)).toBe(false);
  });

  it("takes the highest port there is", () => {
    expect(allows(["example.com:65535"], "example.com", 65_535)).toBe(true);
  });

  it("throws on an entry without the form of sessions.network.allow", () => {
    for (const entry of ["", "https://example.com", "example.com/path", "*", "a.*.com", "[::1]", "example.com:", "example.com:x", "example.com:0", "example.com:65536", "a b"]) {
      expect(() => parseAllowlist(["example.com", entry]), entry).toThrow(`"${entry}" is not a host`);
    }
  });
});
