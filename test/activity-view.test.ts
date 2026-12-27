import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIVITY_CLIENTS, ActivityLog } from "../src/activity-log.js";
import { IdentityStore } from "../src/identity/store.js";
import { InvalidRequest } from "../src/refusal.js";
import { RECORDED_ROUTES } from "../src/web/activity.js";
import { activityFilter, activityView } from "../src/web/activity-view.js";
import { activityViewSchema } from "../src/web/schemas-admin.js";
import { ACTION_WORDS, actionWords, CLIENT_WORDS } from "../src/web/shared-activity.js";
import { FakeClock, tempDir } from "./helpers.js";

const AT = "2026-12-10T12:00:00.000Z";

async function setup() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const log = new ActivityLog({ stateDir, clock });
  const identity = new IdentityStore(stateDir, clock);
  const reported: string[] = [];
  const view = async (query = "", remote = false) =>
    activityViewSchema.parse(await activityView({ log, identity, report: (line) => void reported.push(line) }, activityFilter(new URLSearchParams(query)), remote));
  /** Writes the file by hand, oldest line first. */
  const write = (...lines: ReadonlyArray<Record<string, unknown> | string>) => writeFile(log.file, lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""));
  return { stateDir, clock, log, identity, reported, view, write };
}

const line = (client: string, device: string | null, extra: Record<string, unknown> = {}) => ({ at: AT, actor: { client, device }, signed: false, action: "postAway", ok: true, ...extra });
const subjects = (view: { entries: ReadonlyArray<{ subject?: string | undefined }> }) => view.entries.map((e) => e.subject);

describe("the Activity tab's answer", () => {
  /** One line of the Mac, one of a phone revoked since, and one of a terminal, oldest first. */
  async function threeClients() {
    const s = await setup();
    // Any stored device will do: the view reads only its id and label.
    const file = (devices: ReadonlyArray<{ id: string; label: string }>) => ({ devices: async () => devices as never, appKeys: { list: async () => [] } });
    await s.log.append({ actor: { client: "local-browser", device: "mac-1" }, signed: true, action: "postSessionStop", subject: "klyro-worker-x", ok: true });
    s.clock.advance(1_000);
    await s.log.append({ actor: { client: "remote-browser", device: "phone-1" }, signed: false, action: "postAway", ok: false });
    s.clock.advance(1_000);
    await s.log.append({ actor: { client: "cli", device: null }, signed: false, action: "track set", subject: "o/r#1 autoMerge", ok: true });
    const view = (query = "") => activityView({ log: s.log, identity: file([{ id: "mac-1", label: "Office Mac" }]), report: (l) => void s.reported.push(l) }, activityFilter(new URLSearchParams(query)), false);
    return { ...s, view };
  }

  it("lists the lines newest first with their client and device, and the label of a device the store knows", async () => {
    const s = await threeClients();
    expect(await s.view()).toEqual({
      entries: [
        { at: "2026-12-10T12:00:02.000Z", client: "cli", signed: false, action: "track set", subject: "o/r#1 autoMerge", ok: true },
        { at: "2026-12-10T12:00:01.000Z", client: "remote-browser", device: "phone-1", signed: false, action: "postAway", ok: false },
        { at: AT, client: "local-browser", device: "mac-1", signed: true, action: "postSessionStop", subject: "klyro-worker-x", ok: true },
      ],
      more: false,
      clients: ["local-browser", "remote-browser", "cli"],
      devices: [{ id: "phone-1" }, { id: "mac-1", label: "Office Mac" }],
    });
  });

  it.each([
    ["client=remote-browser", ["postAway"]],
    ["device=mac-1", ["postSessionStop"]],
    ["device=none", ["track set"]],
    ["client=remote-browser&device=phone-1", ["postAway"]],
    ["client=cli&device=mac-1", []],
  ])("answers only the lines of %s, with the clients and devices of all", async (query, actions) => {
    const s = await threeClients();
    const [all, some] = [await s.view(), await s.view(query)];
    expect(some.entries.map((e) => e.action)).toEqual(actions);
    expect([some.clients, some.devices, some.more]).toEqual([all.clients, all.devices, false]);
  });

  it("answers the newest 200 that match, past any number of others, and whether older ones match", async () => {
    const s = await setup();
    const old = (n: number) => Array.from({ length: n }, (_, i) => line("local-browser", null, { subject: `s-${i}` }));
    const newer = Array.from({ length: 300 }, () => line("cli", null));
    await s.write(...old(250), ...newer);
    const view = await s.view("client=local-browser");
    expect(subjects(view)).toEqual(Array.from({ length: 200 }, (_, i) => `s-${249 - i}`));
    expect(view.more).toBe(true);
    await s.write(...old(200), ...newer);
    const exact = await s.view("client=local-browser");
    expect([exact.entries.length, exact.more]).toEqual([200, false]);
  });

  it.each(["client=robot", "client=", "device=", `device=${"d".repeat(101)}`])("refuses %s", (query) => {
    expect(() => activityFilter(new URLSearchParams(query))).toThrow(InvalidRequest);
  });

  it("leaves out a line it cannot read, and keeps an action it does not know", async () => {
    const s = await setup();
    await s.write("not json", line("robot", null), line("cli", null, { action: "some new-command" }));
    expect(await s.view()).toEqual({ entries: [{ at: AT, client: "cli", signed: false, action: "some new-command", ok: true }], more: false, clients: ["cli"], devices: [] });
  });

  it("leaves out a device id that is too long or reads none, and finds an escaped one by what it shows", async () => {
    const s = await setup();
    await s.write(line("mcp", "d".repeat(101)), line("mobile", "none"), line("local-browser", "a\u202eb"), line("local-browser", "d".repeat(100)));
    const view = await s.view();
    expect(view.entries.map((e) => e.device)).toEqual(["d".repeat(100), "a\\u202eb"]);
    expect([view.clients, view.devices.map((d) => d.id)]).toEqual([["local-browser"], ["d".repeat(100), "a\\u202eb"]]);
    expect((await s.view(`device=${encodeURIComponent("a\\u202eb")}`)).entries).toHaveLength(1);
    expect((await s.view("device=none")).entries).toEqual([]);
  });

  it("escapes what a hand-written line says, and over Tailscale cuts local paths too", async () => {
    const s = await setup();
    await s.write(line("cli", null, { action: "read /Users/someone/a", subject: "a\u202eb\u001b[2J /Users/someone/b" }));
    const [near, far] = [await s.view(), await s.view("", true)];
    expect(near.entries[0]).toMatchObject({ action: "read /Users/someone/a", subject: "a\\u202eb\\u001b[2J /Users/someone/b" });
    expect(far.entries[0]).toMatchObject({ action: "read <path>", subject: "a\\u202eb\\u001b[2J <path>" });
  });

  it("escapes a device's label, and over Tailscale cuts its local paths", async () => {
    const s = await setup();
    await s.write(line("local-browser", "d-1"));
    const identity = { devices: async () => [{ id: "d-1", label: "Mac\u202e /Users/someone/x" }] as never, appKeys: { list: async () => [] } };
    const label = async (remote: boolean) => (await activityView({ log: s.log, identity, report: () => {} }, {}, remote)).devices[0]?.label;
    expect([await label(false), await label(true)]).toEqual(["Mac\\u202e /Users/someone/x", "Mac\\u202e <path>"]);
  });

  it("is empty with no log yet, and writes nothing however often it is read", async () => {
    const s = await setup();
    expect(await s.view()).toEqual({ entries: [], more: false, clients: [], devices: [] });
    await s.write("torn", line("cli", null));
    const before = await readFile(s.log.file);
    for (let i = 0; i < 10; i += 1) await s.view();
    expect((await readFile(s.log.file)).equals(before)).toBe(true);
  });

  it("shows the lines without labels when the devices cannot be read, and logs why once", async () => {
    const s = await setup();
    await s.write(line("local-browser", "d-1"));
    await mkdir(join(s.stateDir, "identity"), { recursive: true });
    await writeFile(join(s.stateDir, "identity", "devices.json"), "not json");
    expect(await s.view()).toMatchObject({ entries: [{ device: "d-1" }], devices: [{ id: "d-1" }], devicesUnread: true });
    expect(s.reported).toEqual([expect.stringContaining("The activity page shows no device names: ")]);
  });

  it("names a line of the mobile app by its client's key, escaped, whichever other file cannot be read", async () => {
    const s = await setup();
    await s.write(line("mobile", "client-1"), line("local-browser", "d-1"));
    const broken = async () => Promise.reject(new Error("damaged"));
    const devices = async () => [{ id: "d-1", label: "Mac" }] as never;
    const list = async () => [{ client: "client-1", label: "Phone\u202e /Users/someone/x" }] as never;
    const view = async (identity: Parameters<typeof activityView>[0]["identity"], remote = false) => {
      const { devices: shown, devicesUnread } = await activityView({ log: s.log, identity, report: (l) => void s.reported.push(l) }, {}, remote);
      return [Object.fromEntries(shown.map((d) => [d.id, d.label])), devicesUnread];
    };
    const phone = "Phone\\u202e /Users/someone/x";
    expect(await view({ devices, appKeys: { list } })).toEqual([{ "client-1": phone, "d-1": "Mac" }, undefined]);
    expect(await view({ devices, appKeys: { list } }, true)).toEqual([{ "client-1": "Phone\\u202e <path>", "d-1": "Mac" }, undefined]);
    expect(await view({ devices, appKeys: { list: async () => [] } })).toEqual([{ "client-1": undefined, "d-1": "Mac" }, undefined]);
    expect(s.reported).toEqual([]);
    expect(await view({ devices, appKeys: { list: broken } })).toEqual([{ "client-1": undefined, "d-1": "Mac" }, undefined]);
    expect(await view({ devices: broken, appKeys: { list } })).toEqual([{ "client-1": phone, "d-1": undefined }, true]);
    expect(s.reported).toHaveLength(2);
  });

  it("fails with a text that names no path when the log cannot be read, and logs why", async () => {
    const s = await setup();
    await rm(s.log.file, { force: true });
    await symlink(join(s.stateDir, "elsewhere"), s.log.file);
    await expect(s.view()).rejects.toMatchObject({ status: 500, message: "the activity log could not be read; Klyro's log has the reason" });
    expect(s.reported).toEqual([expect.stringMatching(/^The activity log could not be read: .*ELOOP/)]);
  });
});

describe("the Activity tab's words", () => {
  it("has words for exactly the log's clients, in their order", () => {
    expect(Object.keys(CLIENT_WORDS)).toEqual([...ACTIVITY_CLIENTS]);
  });

  it("has a phrase for each recorded route and none left over", () => {
    expect(Object.keys(ACTION_WORDS).sort()).toEqual(Object.keys(RECORDED_ROUTES).sort());
  });

  it("names the two jobs as the Board's buttons do", () => {
    expect(["postRunner", "postClerk"].map(actionWords)).toEqual(["Started ready tickets now", "Checked and merged pull requests now"]);
  });

  it("shows an action it does not know by its name, a property of every object too", () => {
    expect(["postAway", "constructor", "someNewRoute"].map(actionWords)).toEqual(["Changed away mode", "constructor", "someNewRoute"]);
  });
});
