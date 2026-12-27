import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ContextDeps, createWebViews } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { DecisionStore } from "../src/decisions/store.js";
import { IdentityStore } from "../src/identity/store.js";
import { nowSchema } from "../src/web/schemas.js";
import { devicesBody } from "../src/web/schemas-admin.js";
import { deviceActionText } from "../src/web/shared-admin.js";
import { actionCommand } from "../src/web/shared-actions.js";
import { sampleDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempPaths } from "./helpers.js";

const LOCAL = "http://localhost:6767";
const TAILSCALE = "https://mac.tail1234.ts.net:8443";
const CALLBACK = "http://127.0.0.1:4567/MARKER-redirect";
const APP = "sh.klyro.app:/oauth/callback";
const { publicKey } = new SoftAuthenticator(LOCAL);

async function world() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const store = new IdentityStore(paths.stateDir, clock);
  const file = store.notices.file;
  let n = 0;
  const add = async (kind: "local-browser" | "remote-browser") => {
    clock.advance(1_000);
    return store.addDevice({ kind, label: "MARKER-label", credentialId: `MARKER-credential-${(n += 1)}`, publicKey });
  };
  const register = async (origin = LOCAL, redirectUri = CALLBACK) => {
    clock.advance(1_000);
    const client = await store.clients.register({ origin, name: "MARKER-name", redirectUris: [redirectUri] });
    if ("retryAfter" in client) throw new Error("no place for a client");
    return client;
  };
  const approve = async (origin?: string, redirectUri?: string) => {
    const client = await register(origin, redirectUri);
    await store.clients.confirm(client, { credentialId: "MARKER-credential-0", registered: async () => true, scopes: ["read"] });
    return client;
  };
  const text = () => readFile(file, "utf8").catch(() => undefined);
  const settled = async () => (JSON.parse((await text()) ?? "") as { settled: string[] }).settled;
  const write = async (...ids: string[]) => {
    await mkdir(join(paths.stateDir, "identity"), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, settled: ids }));
  };
  const open = async () => (await store.notices.open()).map((x) => x.id);
  const settle = (id: string, by: string | undefined) => store.notices.settle(id, async () => by);
  return { paths, clock, store, file, add, register, approve, text, settled, write, open, settle };
}
const of = (d: { readonly id: string }) => `device:${d.id}`;
const ofClient = (c: { readonly id: string }) => `client:${c.id}`;
const DONE = { state: "settled", changed: true };

describe("which devices and clients are new", () => {
  it("lists each that is not settled, devices before clients, oldest first, and no client that waits", async () => {
    const w = await world();
    const client = await w.approve();
    const known = await w.add("local-browser");
    const [first, second] = [await w.add("remote-browser"), await w.add("local-browser")];
    await w.register();
    await w.write(of(known));
    expect(await w.store.notices.open()).toEqual([
      { id: of(first), about: "device", page: "tailscale", since: first.enrolledAt },
      { id: of(second), about: "device", page: "localhost", since: second.enrolledAt },
      { id: ofClient(client), about: "mcp", page: "localhost", since: expect.any(String) },
    ]);
  });

  it.each([["no file", undefined], ["a file that is not JSON", "{"], ["another version", '{"version":2,"settled":[]}'], ["an unknown field", '{"version":1,"settled":[],"x":1}']])("counts nothing as settled with %s", async (_name, content) => {
    const w = await world();
    const [device, client] = [await w.add("local-browser"), await w.approve()];
    if (content !== undefined) await writeFile(w.file, content);
    expect(await w.open()).toEqual([of(device), ofClient(client)]);
  });

  it("gives none of a kind whose file cannot be read, and still the other", async () => {
    const w = await world();
    const [device, client] = [await w.add("local-browser"), await w.approve()];
    const oauth = await readFile(w.store.clients.file, "utf8");
    await writeFile(w.store.clients.file, "{");
    expect(await w.open()).toEqual([of(device)]);
    await writeFile(w.store.clients.file, oauth);
    await writeFile(w.store.devicesFile, "{");
    expect(await w.open()).toEqual([ofClient(client)]);
  });
});

describe("the first start", () => {
  const seed = async (w: Awaited<ReturnType<typeof world>>) => {
    const lines: string[] = [];
    await w.store.notices.seed((line) => void lines.push(line));
    return lines;
  };

  it("records every device and approved client, for the owner only, and never changes the file again", async () => {
    const w = await world();
    const [device, client] = [await w.add("remote-browser"), await w.approve()];
    await w.register();
    expect(await seed(w)).toEqual([]);
    expect(await w.settled()).toEqual([of(device), ofClient(client)]);
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    expect(await w.open()).toEqual([]);
    const before = await w.text();
    const next = await w.add("remote-browser");
    expect(await seed(w)).toEqual([]);
    expect(await w.text()).toBe(before);
    expect(await w.open()).toEqual([of(next)]);
  });

  it("leaves a broken file as it is", async () => {
    const w = await world();
    await w.add("local-browser");
    await writeFile(w.file, "{");
    expect(await seed(w)).toEqual([]);
    expect(await w.text()).toBe("{");
  });

  it("records the kind it can read and says so in one line; the other shows as new once it can be read, after another start too", async () => {
    for (const broken of ["clients", "devices"] as const) {
      const w = await world();
      const [device, client] = [await w.add("local-browser"), await w.approve()];
      const file = broken === "clients" ? w.store.clients.file : w.store.devicesFile;
      const kept = await readFile(file, "utf8");
      await writeFile(file, "{");
      expect(await seed(w), broken).toEqual([expect.stringContaining("could not be read")]);
      expect(await w.settled()).toEqual([broken === "clients" ? of(device) : ofClient(client)]);
      await writeFile(file, kept);
      expect(await seed(w)).toEqual([]);
      expect(await w.open()).toEqual([broken === "clients" ? ofClient(client) : of(device)]);
    }
  });

  it("says in one line that the file could not be written, and throws nothing", async () => {
    const w = await world();
    await mkdir(w.paths.stateDir, { recursive: true });
    // A file where the folder should be.
    await writeFile(join(w.paths.stateDir, "identity"), "");
    expect(await seed(w)).toEqual([expect.stringContaining("could not be recorded")]);
  });
});

describe("who may confirm a new device or client", () => {
  it("lets a confirmed device confirm any, once, and touches nothing else", async () => {
    const w = await world();
    const [phone, other, client] = [await w.add("remote-browser"), await w.add("remote-browser"), await w.approve()];
    await w.write(of(phone));
    const files = () => Promise.all([w.store.devicesFile, w.store.clients.file].map((f) => readFile(f, "utf8")));
    const before = await files();
    expect(await w.settle(of(other), phone.id)).toEqual(DONE);
    expect(await w.open()).toEqual([ofClient(client)]);
    const once = await w.text();
    expect(await w.settle(of(other), phone.id)).toEqual({ state: "settled", changed: false });
    expect(await w.text()).toBe(once);
    expect(await w.settle(ofClient(client), phone.id)).toEqual(DONE);
    expect(await w.settled()).toEqual([of(phone), of(other), ofClient(client)]);
    expect(await files()).toEqual(before);
  });

  it.each(["remote-browser", "local-browser"] as const)("refuses a new Tailscale device beside a known one (%s): for itself, another and a client", async (kind) => {
    const w = await world();
    // The newcomer signed in first, so only the known device keeps it out.
    const stranger = await w.add("remote-browser");
    const [known, other, client] = [await w.add(kind), await w.add("remote-browser"), await w.approve(TAILSCALE)];
    await w.write(...(kind === "remote-browser" ? [of(known)] : []));
    const before = await w.text();
    for (const id of [of(stranger), of(other), ofClient(client)]) expect(await w.settle(id, stranger.id)).toEqual({ state: "new-device" });
    expect(await w.text()).toBe(before);
  });

  it("lets a new browser on Klyro's Mac confirm itself", async () => {
    const w = await world();
    const [phone, mac] = [await w.add("remote-browser"), await w.add("local-browser")];
    await w.write(of(phone));
    expect(await w.settle(of(mac), mac.id)).toEqual(DONE);
    expect(await w.open()).toEqual([]);
  });

  it.each([["no file", undefined], ["a broken file", "{"]])("lets only the first of several phones speak where none is known, with %s", async (_name, content) => {
    const w = await world();
    const [older, newer] = [await w.add("remote-browser"), await w.add("remote-browser")];
    if (content !== undefined) await writeFile(w.file, content);
    for (const id of [of(newer), of(older)]) expect(await w.settle(id, newer.id)).toEqual({ state: "new-device" });
    expect(await w.text()).toBe(content);
    expect(await w.settle(of(newer), older.id)).toEqual(DONE);
    expect(await w.settled()).toEqual([of(newer), of(older)]);
  });

  it("takes the first in the file when two signed in at the same moment", async () => {
    const w = await world();
    const [a, b] = [await w.add("remote-browser"), await w.add("remote-browser")];
    await writeFile(w.store.devicesFile, JSON.stringify({ version: 1, devices: [a, { ...b, enrolledAt: a.enrolledAt }] }));
    expect(await w.settle(of(b), b.id)).toEqual({ state: "new-device" });
    expect(await w.settle(of(a), a.id)).toEqual(DONE);
  });

  it.each([
    ["a reset", (w: Awaited<ReturnType<typeof world>>) => w.store.reset()],
    ["the revoke of every known device", async (w: Awaited<ReturnType<typeof world>>) => void (await Promise.all((await w.store.devices()).slice(0, 1).map((d) => w.store.revokeDevice(d.id))))],
  ])("counts no device that is gone as known, after %s", async (_name, end) => {
    const w = await world();
    const old = await w.add("remote-browser");
    await w.write(of(old));
    await end(w);
    const phone = await w.add("remote-browser");
    expect(await w.settled()).toEqual([of(old)]);
    expect(await w.settle(of(phone), phone.id)).toEqual(DONE);
    expect(await w.settled()).toEqual([of(phone)]);
  });

  it("changes nothing for a caller with no device, and for an id that is not there or waits", async () => {
    const w = await world();
    const [mac, waiting] = [await w.add("local-browser"), await w.register()];
    for (const by of [undefined, "00000000-0000-4000-8000-000000000000"]) expect(await w.settle(of(mac), by)).toEqual({ state: "no-device" });
    for (const id of ["device:00000000-0000-4000-8000-000000000000", "client:00000000-0000-4000-8000-000000000000", ofClient(waiting), `client:${mac.id}`]) expect(await w.settle(id, mac.id), id).toEqual({ state: "gone" });
    expect(await w.text()).toBeUndefined();
  });

  it("asks who the caller is while it holds the lock", async () => {
    const w = await world();
    const mac = await w.add("local-browser");
    let held: string | undefined;
    await w.store.notices.settle(of(mac), async () => {
      held = await readFile(`${w.file}.lock`, "utf8");
      return mac.id;
    });
    expect(held).toBe(`${process.pid}\n`);
  });

  it("drops what is gone, but no client while the clients cannot be read", async () => {
    const w = await world();
    const [mac, one, two] = [await w.add("local-browser"), await w.add("remote-browser"), await w.add("remote-browser")];
    const client = await w.approve();
    await w.write("device:gone", "client:gone", of(mac), ofClient(client));
    const kept = await readFile(w.store.clients.file, "utf8");
    await writeFile(w.store.clients.file, "{");
    expect(await w.settle(ofClient(client), mac.id)).toEqual({ state: "clients-unreadable", error: expect.any(Error) });
    expect(await w.settle(of(one), mac.id)).toEqual(DONE);
    expect(await w.settled()).toEqual(["client:gone", of(mac), ofClient(client), of(one)]);
    await writeFile(w.store.clients.file, kept);
    expect(await w.settle(of(two), mac.id)).toEqual(DONE);
    expect(await w.settled()).toEqual([of(mac), ofClient(client), of(one), of(two)]);
  });

  it("keeps both of two at the same time, from two store objects", async () => {
    const w = await world();
    const [mac, phone] = [await w.add("local-browser"), await w.add("remote-browser")];
    const other = new IdentityStore(w.paths.stateDir, w.clock);
    w.clock.standStill();
    expect(await Promise.all([w.settle(of(mac), mac.id), other.notices.settle(of(phone), async () => mac.id)])).toEqual([DONE, DONE]);
    expect((await w.settled()).sort()).toEqual([of(mac), of(phone)].sort());
  });
});

describe("the Inbox items for new devices and clients", () => {
  /** The views as `klyro inbox serve` wires them. */
  async function shown(w: Awaited<ReturnType<typeof world>>, signIn = true) {
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn } }));
    const store = new DecisionStore({ dir: join(w.paths.stateDir, "decisions"), clock: w.clock });
    await store.post(sampleDecision({ id: "cache" }));
    const deps = { paths: w.paths, clock: w.clock, env: {}, run: async () => ({ code: 1, stdout: "", stderr: "" }), localFetch: async () => Promise.reject(new Error("off")) } as unknown as ContextDeps;
    const views = createWebViews(deps, { store, viewOf: async () => ({ settled: false }) } as unknown as Inbox);
    const now = await views.now();
    nowSchema.parse(now);
    return { now, count: (await views.waiting()).waiting, access: now.needsYou.filter((n) => n.kind === "access") };
  }

  it("asks about each right after the decisions, counted, and names none by a text someone else chose", async () => {
    const w = await world();
    const [mac, phone] = [await w.add("local-browser"), await w.add("remote-browser")];
    const [mcp, app] = [await w.approve(), await w.approve(TAILSCALE, APP)];
    await w.register();
    const approvals = (await w.store.clients.list()).map((c) => c.approval?.at);
    const { now, count, access } = await shown(w);
    const item = (id: string, label: string, title: string, text: string, since: string | undefined) => ({
      kind: "access", id, label, title, text: `${text} If it was not you, revoke it in Settings > Access.`, since, link: "/settings?section=access", actions: [{ id: "settle-notice", label: "It was me", notice: id }], related: [],
    });
    const short = (x: { id: string }) => x.id.slice(0, 8);
    expect(access).toEqual([
      item(of(mac), "New device", "Did you sign in on a new browser?", `A browser was added on the localhost page (device ${short(mac)}).`, mac.enrolledAt),
      item(of(phone), "New device", "Did you sign in on a new browser?", `A browser was added on the Tailscale page (device ${short(phone)}).`, phone.enrolledAt),
      item(ofClient(mcp), "New client", "Did you approve a new MCP client?", `It was approved on the localhost page (client ${short(mcp)}).`, approvals[0]),
      item(ofClient(app), "New client", "Did you approve the mobile app?", `It was approved on the Tailscale page (client ${short(app)}).`, approvals[1]),
    ]);
    expect(now.needsYou.slice(0, 5).map((n) => n.kind)).toEqual(["decision", "access", "access", "access", "access"]);
    expect(count).toBe(now.needsYou.length);
    expect(JSON.stringify(now)).not.toMatch(/MARKER|sh\.klyro\.app/);
  });

  it("asks nothing while sign-in is off, nor about what the first start recorded or the owner revoked", async () => {
    const w = await world();
    const [mac, client] = [await w.add("local-browser"), await w.approve()];
    expect((await shown(w, false)).access).toEqual([]);
    await w.store.notices.seed(() => {});
    expect((await shown(w)).access).toEqual([]);
    await rm(w.file);
    await w.store.revokeDevice(mac.id);
    await w.store.clients.remove(client.id);
    expect((await shown(w)).access).toEqual([]);
  });
});

describe("the action that confirms", () => {
  const ID = "0f0f0f0f-1111-4222-8333-444444444444";
  it("takes exactly device: or client: and a UUID", () => {
    const takes = (notice: unknown) => devicesBody.safeParse({ action: { id: "settle-notice", notice } }).success;
    for (const kind of ["device", "client"]) expect(takes(`${kind}:${ID}`), kind).toBe(true);
    for (const notice of [ID, `session:${ID}`, `device:${ID.slice(0, 8)}`, `device:${ID}\n`, ` device:${ID}`, `device:${ID}x`, "device:", undefined]) expect(takes(notice), String(notice)).toBe(false);
  });

  it("is named by the short id, and no command does it", () => {
    expect(deviceActionText({ id: "settle-notice", notice: `device:${ID}` })).toBe("confirming device 0f0f0f0f");
    expect(deviceActionText({ id: "settle-notice", notice: `client:${ID}` })).toBe("confirming client 0f0f0f0f");
    expect(actionCommand({ kind: "settle-notice", notice: `device:${ID}` })).toBeUndefined();
  });
});
