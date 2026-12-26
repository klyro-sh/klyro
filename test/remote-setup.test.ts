import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type KlyroConfig, parseConfig } from "../src/config.js";
import { type RemoteAdminDeps, remoteOff, remoteSetup, remoteState } from "../src/remote/admin.js";
import { planServe, type ServeRecord, ServeRecordStore, type ServeStatus } from "../src/remote/serve.js";
import { FakeClock, tempDir } from "./helpers.js";

const HOST = "mac.tail1234.ts.net";
const OLD = "http://127.0.0.1:6780";
const NEW = "http://127.0.0.1:6790";
const FOREIGN = "http://127.0.0.1:3000";

/** A node's serve config: each HTTPS port with the backend of its `/` route, plus what `extra` adds. */
function status(routes: Record<number, string>, extra: Partial<ServeStatus> = {}): ServeStatus {
  return {
    TCP: Object.fromEntries(Object.keys(routes).map((port) => [port, { HTTPS: true }])),
    Web: Object.fromEntries(Object.entries(routes).map(([port, Proxy]) => [`${HOST}:${port}`, { Handlers: { "/": { Proxy } } }])),
    ...extra,
  };
}

const recorded = (port: number, more: Partial<ServeRecord> = {}): ServeRecord => ({ host: HOST, port, backend: OLD, adopted: false, addedAt: "2026-12-10T12:00:00.000Z", ...more });

/** Setup over a node that holds `routes`, with `record` as Klyro's own and `remote.port` 6790 unless told otherwise. */
async function node(routes: Record<number, string>, record?: ServeRecord, options: { port?: number; extra?: Partial<ServeStatus> } = {}) {
  const records = new ServeRecordStore(join(await tempDir(), "remote-serve.json"));
  if (record !== undefined) await records.save(record);
  const calls: string[] = [];
  const fail: { add?: Error; remove?: Error; statusAfterAdd?: Error; ignoreAdd?: boolean } = {};
  const set: string[] = [];
  const config: KlyroConfig = parseConfig({ remote: { enabled: true, login: "o@x", port: options.port ?? 6790 } });
  const deps: RemoteAdminDeps = {
    tailscale: {
      self: async () => ({ ipv4: "100.101.1.2", dnsName: HOST, login: "o@x" }),
      serveStatus: async () => {
        if (fail.statusAfterAdd !== undefined && calls.length > 0) throw fail.statusAfterAdd;
        return status(routes, options.extra);
      },
      serveAdd: async (port, backend) => {
        calls.push(`add ${port} ${backend}`);
        if (fail.add !== undefined) throw fail.add;
        if (fail.ignoreAdd !== true) routes[port] = backend;
      },
      serveRemove: async (port) => {
        calls.push(`remove ${port}`);
        if (fail.remove !== undefined) throw fail.remove;
        delete routes[port];
      },
    },
    records,
    settings: { setConfig: async (key: string) => void set.push(key) } as unknown as RemoteAdminDeps["settings"],
    config: async () => config,
    clock: new FakeClock(),
  };
  const setup = (httpsPort?: number) => remoteSetup(deps, httpsPort !== undefined ? { httpsPort } : {}, "cli");
  return { routes, records, calls, fail, set, deps, setup };
}

describe("a port named with --https-port", () => {
  it("wins over the recorded one: the new route is added first, then Klyro's old one is removed", async () => {
    const n = await node({ 8443: OLD, 443: FOREIGN }, recorded(8443), { port: 6780 });
    const lines = (await n.setup(10443)).join("\n");
    expect(n.calls).toEqual([`add 10443 ${OLD}`, "remove 8443"]);
    expect(n.routes).toEqual({ 443: FOREIGN, 10443: OLD });
    expect(await n.records.read()).toMatchObject({ port: 10443, backend: OLD, adopted: false });
    expect(lines).toContain(`The address was https://${HOST}:8443 before: each device opens the new one and registers its passkey again.`);
  });

  it("moves the route and its backend at once after a change of remote.port", async () => {
    const n = await node({ 8443: OLD }, recorded(8443));
    await n.setup(10443);
    expect(n.routes).toEqual({ 10443: NEW });
  });

  it("changes nothing when it is the recorded port, and nothing when something else uses it", async () => {
    const same = await node({ 8443: OLD }, recorded(8443), { port: 6780 });
    await same.setup(8443);
    expect(same.calls).toEqual([]);
    expect(await same.records.read()).toMatchObject({ port: 8443, adopted: false });

    const taken = await node({ 8443: OLD, 10443: FOREIGN }, recorded(8443), { port: 6780 });
    await expect(taken.setup(10443)).rejects.toThrow("already uses HTTPS port 10443");
    expect(taken.calls).toEqual([]);
    expect(await taken.records.read()).toEqual(recorded(8443));
  });

  it("never removes an adopted old route, or one that was changed", async () => {
    const adopted = await node({ 8443: OLD }, recorded(8443, { adopted: true }), { port: 6780 });
    expect((await adopted.setup(10443)).join("\n")).toContain("was there before Klyro; it stays");
    expect(adopted.routes).toEqual({ 8443: OLD, 10443: OLD });

    const changed = await node({ 8443: FOREIGN }, recorded(8443), { port: 6780 });
    expect((await changed.setup(10443)).join("\n")).toContain("it was left as it is");
    expect(changed.routes).toEqual({ 8443: FOREIGN, 10443: OLD });
  });

  it("finishes and says how to remove the old route when that fails", async () => {
    const n = await node({ 8443: OLD }, recorded(8443), { port: 6780 });
    n.fail.remove = new Error("tailscaled is busy");
    const lines = (await n.setup(10443)).join("\n");
    expect(lines).toContain("could not be removed (tailscaled is busy)");
    expect(lines).toContain("`tailscale serve --https=8443 off` removes it");
    expect(await n.records.read()).toMatchObject({ port: 10443 });
    expect(n.set).toEqual(["remote.login", "remote.enabled"]);
  });

  it("keeps the old route, and names it, when the new one does not show or cannot be checked", async () => {
    for (const fail of [{ ignoreAdd: true }, { statusAfterAdd: new Error("no answer") }]) {
      const n = await node({ 8443: OLD }, recorded(8443), { port: 6780 });
      Object.assign(n.fail, fail);
      await expect(n.setup(10443)).rejects.toThrow("`tailscale serve --https=8443 off` removes it");
      expect(n.routes[8443]).toBe(OLD);
      expect(n.calls).toEqual([`add 10443 ${OLD}`]);
    }
  });
});

describe("setup after a change of remote.port", () => {
  it("points Klyro's own route at the new port in place, on whatever HTTPS port it has, and off removes it later", async () => {
    for (const port of [443, 8443, 10443]) {
      const n = await node({ [port]: OLD, 9000: FOREIGN }, recorded(port));
      const before = await remoteState(n.deps);
      expect(before.route).toMatchObject({ ok: false, detail: expect.stringContaining("points it there at the same address") });
      const lines = (await n.setup()).join("\n");
      expect(n.calls).toEqual([`add ${port} ${NEW}`]);
      expect(n.routes).toEqual({ [port]: NEW, 9000: FOREIGN });
      expect(await n.records.read()).toMatchObject({ port, backend: NEW, adopted: false });
      expect(lines).toContain(`now points at ${NEW}, at the same address`);
      expect(lines).not.toContain("registers its passkey again");
      expect((await remoteState(n.deps)).route?.ok).toBe(true);
      await remoteOff(n.deps, "cli");
      expect(n.routes).toEqual({ 9000: FOREIGN });
    }
  });

  it("does the same when the recorded port is named", async () => {
    const n = await node({ 8443: OLD }, recorded(8443));
    await n.setup(8443);
    expect(n.routes).toEqual({ 8443: NEW });
  });

  it("leaves the old route and its record when tailscale serve refuses", async () => {
    const n = await node({ 8443: OLD }, recorded(8443));
    n.fail.add = new Error("refused");
    await expect(n.setup()).rejects.toThrow("refused");
    expect(n.routes).toEqual({ 8443: OLD });
    expect(await n.records.read()).toEqual(recorded(8443));
    delete n.fail.add;
    await n.setup();
    expect(n.routes).toEqual({ 8443: NEW });
  });

  it("stays on the port, without calling the route its own, when it already has the new backend but the record does not", async () => {
    const n = await node({ 10443: NEW }, recorded(10443));
    await n.setup();
    expect(n.calls).toEqual([]);
    expect(await n.records.read()).toMatchObject({ port: 10443, backend: NEW, adopted: true });
  });

  const own = status({ 8443: OLD });
  const web = own.Web?.[`${HOST}:8443`];
  it.each<[string, ServeStatus, ServeRecord]>([
    ["adopted", own, recorded(8443, { adopted: true })],
    ["pointed elsewhere", status({ 8443: FOREIGN }), recorded(8443)],
    ["another path beside it", { ...own, Web: { [`${HOST}:8443`]: { Handlers: { ...web?.Handlers, "/x": { Proxy: FOREIGN } } } } }, recorded(8443)],
    ["funnel on", { ...own, AllowFunnel: { [`${HOST}:8443`]: true } }, recorded(8443)],
    ["a TCP forward", { TCP: { "8443": { TCPForward: "127.0.0.1:6780" } } }, recorded(8443)],
    ["a foreground serve on the port", { ...own, Foreground: { s: own } }, recorded(8443)],
    ["recorded for another machine name", own, recorded(8443, { host: "old.tail1234.ts.net" })],
  ])("never overwrites a route that is not exactly the one Klyro added: %s", (_, config, record) => {
    expect(planServe(config, { host: HOST, backend: NEW, ports: [443, 8443], record })).toEqual({ action: "add", port: 443 });
    expect(planServe(config, { host: HOST, backend: NEW, ports: [443, 8443], named: 8443, record })).toMatchObject({ action: "refuse" });
  });

  it("leaves an adopted route with the old backend and takes a free port", async () => {
    const n = await node({ 443: OLD }, recorded(443, { adopted: true }));
    expect((await remoteState(n.deps)).route?.detail).toContain("Klyro leaves it alone");
    await n.setup();
    expect(n.routes).toEqual({ 443: OLD, 8443: NEW });
  });
});
