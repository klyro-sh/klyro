import { describe, expect, it } from "vitest";
import { type Address, allowedAddresses, fixedLookup, isRefusedAddress, ownAddresses, SESSION_PORTS } from "../src/egress/addresses.js";
import { parseAllowlist } from "../src/egress/allowlist.js";

const as = (address: string): Address => ({ address, family: address.includes(":") ? 6 : 4 });

/** The addresses a request for `host` may go to when its name resolves to `answers`. */
async function pick(hosts: string[], host: string, port: number, answers: string[]): Promise<string[]> {
  const picked = await allowedAddresses(host, port, parseAllowlist(hosts), async () => answers.map(as));
  return picked.map((a) => a.address);
}

/** What node:net gets from a lookup, in the form it asks for. */
const ask = (lookup: ReturnType<typeof fixedLookup>, all: boolean): Promise<unknown> =>
  new Promise((resolve, reject) => lookup("ignored.test", { all }, (error, address, family) => (error ? reject(error) : resolve(all ? address : [address, family]))));

describe("the addresses a name may not resolve to", () => {
  it.each([
    "127.0.0.1", "127.0.0.2", "127.255.255.255", "0.0.0.0", "0.1.2.3", "::", "::1",
    "169.254.169.254", "169.254.0.1", "fe80::1", "fe80::1%en0", "febf::1", "224.0.0.1", "239.255.255.255", "ff02::1", "255.255.255.255",
    "100.100.100.200", "168.63.129.16", "192.0.0.192", "fd00:ec2::254", "fd00:ec2:1::1", "fd20:ce::254", "fd00:c1::a9fe:a9fe",
    "fd00:42::42", "fd00:a9fe:a9fe::1", "fd00:100::100:200", "100.100.100.100",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::169.254.169.254",
    "2002:7f00:1::", "2002:a9fe:a9fe::1", "::ffff:100.100.100.100",
    "::ffff:0:7f00:1", "::ffff:0:a9fe:a9fe",
    "", "example.com", "127.1",
  ])("refuses %s", (address) => {
    expect(isRefusedAddress(address, [])).toBe(true);
  });

  it.each([
    "93.184.216.34", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "100.100.100.101", "223.255.255.255",
    "2606:4700::1111", "fd12:3456::1", "fd00:ec3::1", "::ffff:10.0.0.1", "::ffff:0:10.0.0.1", "64:ff9b::5db8:d822", "2002:5db8:d822::1", "64:ff9b:1::7f00:1",
  ])("allows %s", (address) => {
    expect(isRefusedAddress(address, [])).toBe(false);
  });

  it("refuses an address of the machine's own interfaces, however it is written", () => {
    const own = ["192.168.1.5", "fd12:3456:0:0::1", "fe80::aa%en0"];
    for (const address of ["192.168.1.5", "::ffff:192.168.1.5", "64:ff9b::c0a8:105", "fd12:3456::1", "FD12:3456::0:1"]) {
      expect(isRefusedAddress(address, own), address).toBe(true);
    }
    expect(isRefusedAddress("192.168.1.6", own)).toBe(false);
  });

  it("reads the machine's own interfaces, loopback among them", () => {
    expect(ownAddresses()).toContain("127.0.0.1");
  });
});

describe("the addresses a request may go to", () => {
  it("leaves refused ones out of an answer that has others", async () => {
    expect(await pick(["example.com"], "example.com", 443, ["127.0.0.1", "93.184.216.34", "::1"])).toEqual(["93.184.216.34"]);
    expect(await pick(["example.com"], "example.com", 443, ["127.0.0.1", "::1"])).toEqual([]);
  });

  it("allows a refused address only when an entry names it on that port", async () => {
    const hosts = ["example.com", "127.0.0.1:3000"];
    expect(await pick(hosts, "example.com", 3000, ["127.0.0.1", "127.0.0.2"])).toEqual(["127.0.0.1"]);
    expect(await pick(hosts, "example.com", 3001, ["127.0.0.1"])).toEqual([]);
    expect(await pick(["*.example.com", "*.0.0.1"], "a.example.com", 3000, ["127.0.0.1"])).toEqual([]);
  });

  it("lets localhost and names under it resolve to loopback, and to no other refused address", async () => {
    const answers = ["127.0.0.1", "::1", "0.0.0.0", "169.254.169.254"];
    expect(await pick(["localhost"], "localhost", 80, answers)).toEqual(["127.0.0.1", "::1"]);
    expect(await pick(["*.localhost"], "app.localhost", 80, answers)).toEqual(["127.0.0.1", "::1"]);
    expect(await pick(["notlocalhost"], "notlocalhost", 80, answers)).toEqual([]);
  });

  const own = ownAddresses().find((a) => !a.includes(":") && !a.startsWith("127."));
  const OWN_PORTS = [SESSION_PORTS.first, 26_500, SESSION_PORTS.last];

  it.each<[string[], string, string[]]>([
    [["localhost"], "localhost", ["127.0.0.1", "::1"]],
    [["*.localhost"], "app.localhost", ["127.0.0.1", "::1"]],
    [["127.0.0.1"], "127.0.0.1", []],
    [["127.0.0.2"], "127.0.0.2", []],
    [["0.0.0.0"], "0.0.0.0", []],
    [["example.com", "127.0.0.1"], "example.com", ["::1", "::ffff:127.0.0.1", "::", "127.0.0.1"]],
    // A sandbox may show no interface but loopback.
    ...(own === undefined ? [] : ([[[own], own, []], [["example.com", own], "example.com", [own, `::ffff:${own}`]]] as [string[], string, string[]][])),
  ])("gives none of this machine on a session's port, though the list has %j: %s", async (hosts, host, answers) => {
    for (const port of OWN_PORTS) {
      expect(await pick(hosts, host, port, answers), String(port)).toEqual([]);
      expect(await pick(hosts.map((entry) => `${entry}:${port}`), host, port, answers), `named with ${port}`).toEqual([]);
    }
  });

  it("answers on the ports beside the range as on any other", async () => {
    for (const port of [25_999, 27_000]) {
      expect(await pick(["localhost"], "localhost", port, ["127.0.0.1", "::1", "0.0.0.0"])).toEqual(["127.0.0.1", "::1"]);
      for (const address of ["127.0.0.1", "127.0.0.2", "0.0.0.0", ...(own === undefined ? [] : [own])]) expect(await pick([address], address, port, [])).toEqual([address]);
      expect(await pick(["example.com"], "example.com", port, ["::1", "::ffff:127.0.0.1"])).toEqual([]);
    }
  });

  it("leaves a session's port open on another machine", async () => {
    for (const port of OWN_PORTS) {
      // 192.0.2.0/24 is for documentation, so no interface has an address of it.
      expect(await pick(["192.0.2.7"], "192.0.2.7", port, [])).toEqual(["192.0.2.7"]);
      expect(await pick(["example.com"], "example.com", port, ["127.0.0.1", "192.0.2.7"])).toEqual(["192.0.2.7"]);
    }
  });

  it("asks once, so a name that changes its answer cannot rebind", async () => {
    const answers = ["93.184.216.34", "127.0.0.1"];
    let asked = 0;
    const picked = await allowedAddresses("example.com", 443, parseAllowlist(["example.com"]), async () => [as(answers[asked++]!)]);
    const lookup = fixedLookup(picked);
    expect(await ask(lookup, true)).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(await ask(lookup, false)).toEqual(["93.184.216.34", 4]);
    expect(await ask(lookup, true)).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(asked).toBe(1);
  });

  it("does not look up an address", async () => {
    const never = () => Promise.reject(new Error("looked up"));
    expect(await allowedAddresses("127.0.0.1", 3000, parseAllowlist(["127.0.0.1:3000"]), never)).toEqual([{ address: "127.0.0.1", family: 4 }]);
  });

  it("hands out an error when there is no address", async () => {
    await expect(ask(fixedLookup([]), true)).rejects.toMatchObject({ code: "ENOTFOUND" });
  });
});
