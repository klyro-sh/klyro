import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  createEgressFile,
  type CreateEgressFileOptions,
  egressFile,
  type EgressFileHandle,
  type EgressFileSecrets,
  type EgressFileSystem,
  readEgressFile,
  renewEgressFile,
} from "../src/egress/session-file.js";
import { part } from "./egress-serve-fakes.js";
import { FakeClock, tempDir } from "./helpers.js";

const TOKEN = "t".repeat(43);
const FIRST = 26_000;
const LAST = 26_999;
const uid = (): number => process.getuid?.() ?? -1;

/** Lets another caller go on while one waits for the lock, without time passing. */
class TurnClock extends FakeClock {
  override async sleep(): Promise<void> {
    await turn();
  }
}

const options = (stateDir: string, more: Partial<CreateEgressFileOptions> = {}): CreateEgressFileOptions => ({
  stateDir,
  session: "a",
  hosts: ["example.com"],
  clock: new FakeClock(),
  portFree: async () => true,
  ...more,
});

const content = (more: Record<string, unknown> = {}): string => JSON.stringify({ version: 1, port: 26_100, token: TOKEN, hosts: ["example.com"], ...more });

/** Writes a session's file as it is given, and returns its path. */
async function put(stateDir: string, session: string, text: string, mode = 0o600): Promise<string> {
  const file = egressFile(stateDir, session);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, mode);
  return file;
}

const failure = (code: string, errno = -1): Error => Object.assign(new Error(`${code}: fake`), { code, errno });

/** The real files, but opening `session`'s fails. */
const failingOpen = (session: string, error: Error): EgressFileSystem => ({
  uid,
  open: (path, flags) => (path.endsWith(`/${session}/egress.json`) ? Promise.reject(error) : open(path, flags)),
});

/** The real files, with `after` run once a handle closed. */
const afterClose = (after: () => Promise<void>): EgressFileSystem => ({
  uid,
  open: async (path, flags): Promise<EgressFileHandle> => {
    const handle = await open(path, flags);
    return {
      stat: (o) => handle.stat(o),
      read: (...args) => handle.read(...args),
      close: async () => {
        await handle.close();
        await after();
      },
    };
  },
});

describe("createEgressFile", () => {
  it("writes an owner-only file that reads back, with a port of the range and a random token", async () => {
    const stateDir = await tempDir();
    const access = await createEgressFile(options(stateDir));
    expect(access.port).toBeGreaterThanOrEqual(FIRST);
    expect(access.port).toBeLessThanOrEqual(LAST);
    expect(access.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const info = await stat(egressFile(stateDir, "a"));
    expect(info.mode & 0o777).toBe(0o600);
    expect((await stat(dirname(egressFile(stateDir, "a")))).mode & 0o777).toBe(0o700);
    const read = await readEgressFile(stateDir, "a");
    expect(read).toMatchObject({ kind: "ok", ...access, hosts: ["example.com"] });
    expect(read.kind === "ok" && read.stat.ino).toBe(BigInt(info.ino));
    expect(await readdir(dirname(egressFile(stateDir, "a")))).toEqual(["egress.json"]);
  });

  it("replaces the file of an earlier run, with a new token", async () => {
    const stateDir = await tempDir();
    const first = await createEgressFile(options(stateDir));
    const second = await createEgressFile(options(stateDir, { hosts: ["b.test"] }));
    expect(second.token).not.toBe(first.token);
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "ok", ...second, hosts: ["b.test"] });
  });

  it("gives two sessions two ports and two tokens at the same time", async () => {
    const stateDir = await tempDir();
    const clock = new TurnClock();
    // Only two ports are free, so without the lock both calls would often take the same one.
    const portFree = async (port: number): Promise<boolean> => port === FIRST || port === LAST;
    const [a, b] = await Promise.all(["a", "b"].map((session) => createEgressFile(options(stateDir, { session, clock, portFree }))));
    expect([a?.port, b?.port].sort()).toEqual([FIRST, LAST]);
    expect(a?.token).not.toBe(b?.token);
  });

  it("skips a port another session's file names, also a bad file's, and one that is held", async () => {
    const stateDir = await tempDir();
    await put(stateDir, "b", content({ port: 26_001 }));
    await put(stateDir, "c", content({ port: 26_002, token: "short" }));
    await put(stateDir, "d", "not json");
    await writeFile(join(stateDir, "sessions", "not a session"), "");
    const asked: number[] = [];
    const portFree = async (port: number): Promise<boolean> => {
      asked.push(port);
      return port === 26_001 || port === 26_002 || port === 26_004;
    };
    expect((await createEgressFile(options(stateDir, { portFree }))).port).toBe(26_004);
    expect(asked).not.toContain(26_001);
    expect(asked).not.toContain(26_002);
  });

  it("throws with every port taken, and writes nothing", async () => {
    const stateDir = await tempDir();
    let asked = 0;
    const portFree = async (): Promise<boolean> => ++asked < 0;
    await expect(createEgressFile(options(stateDir, { portFree }))).rejects.toThrow("no port from 26000 to 26999 is free");
    expect(asked).toBe(1_000);
    expect(existsSync(egressFile(stateDir, "a"))).toBe(false);
  });

  it("passes over another session's file it may not open", async () => {
    const stateDir = await tempDir();
    await put(stateDir, "b", content());
    await createEgressFile(options(stateDir, { files: failingOpen("b", failure("EACCES")) }));
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "ok" });
  });

  it("throws an error of the machine, and writes nothing", async () => {
    const stateDir = await tempDir();
    await put(stateDir, "b", content());
    await expect(createEgressFile(options(stateDir, { files: failingOpen("b", failure("EMFILE")) }))).rejects.toThrow("EMFILE");
    await expect(createEgressFile(options(stateDir, { portFree: () => Promise.reject(failure("EPERM")) }))).rejects.toThrow("EPERM");
    expect(existsSync(egressFile(stateDir, "a"))).toBe(false);
  });

  it("does not write through a link in the place of the session's folder", async () => {
    const stateDir = await tempDir();
    const outside = await tempDir();
    await mkdir(join(stateDir, "sessions"));
    await symlink(outside, join(stateDir, "sessions", "a"));
    await expect(createEgressFile(options(stateDir))).rejects.toThrow("not a real folder");
    expect(await readdir(outside)).toEqual([]);
  });

  it("waits at most 10 seconds for the ports' lock", async () => {
    const stateDir = await tempDir();
    await writeFile(join(stateDir, "egress-ports.lock"), `${process.pid}\n`);
    const clock = new FakeClock(0);
    await expect(createEgressFile(options(stateDir, { clock }))).rejects.toThrow("still holds");
    expect(clock.now()).toBe(10_000);
  });
});

describe("renewEgressFile", () => {
  it("keeps port and token, writes new hosts, and leaves the file alone for the same ones", async () => {
    const stateDir = await tempDir();
    const access = await createEgressFile(options(stateDir));
    const { ino } = await stat(egressFile(stateDir, "a"));
    expect(await renewEgressFile(options(stateDir))).toEqual(access);
    expect((await stat(egressFile(stateDir, "a"))).ino).toBe(ino);
    expect(await renewEgressFile(options(stateDir, { hosts: ["example.com", "b.test"] }))).toEqual(access);
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "ok", ...access, hosts: ["example.com", "b.test"] });
  });

  it("throws without a file or with a bad one, and writes nothing", async () => {
    const stateDir = await tempDir();
    await expect(renewEgressFile(options(stateDir))).rejects.toThrow("is missing");
    expect(existsSync(join(stateDir, "sessions"))).toBe(false);
    const text = content({ token: "short" });
    const file = await put(stateDir, "a", text);
    await expect(renewEgressFile(options(stateDir, { hosts: ["b.test"] }))).rejects.toThrow("bad (token)");
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("does not make the folder of a stopped session again", async () => {
    const stateDir = await tempDir();
    const folder = dirname(await put(stateDir, "a", content()));
    const files = afterClose(() => rm(folder, { recursive: true }));
    await expect(renewEgressFile(options(stateDir, { hosts: ["b.test"], files }))).rejects.toThrow("is gone");
    expect(existsSync(folder)).toBe(false);
  });
});

describe("the hosts of a session's file", () => {
  it.each([
    ["an entry the filter does not take", ["example.com", "example.com:99999"], '"example.com:99999"'],
    ["too many", Array.from({ length: 1_001 }, () => "a.test"), "1001 hosts"],
    ["more text than a file may hold", Array.from({ length: 1_000 }, () => "a".repeat(100)), "too long"],
  ])("refuses %s at a start and at a restore, and writes nothing", async (_name, hosts, message) => {
    const stateDir = await tempDir();
    const file = await put(stateDir, "b", content());
    await expect(createEgressFile(options(stateDir, { hosts }))).rejects.toThrow(message);
    await expect(renewEgressFile(options(stateDir, { session: "b", hosts }))).rejects.toThrow(message);
    expect(existsSync(egressFile(stateDir, "a"))).toBe(false);
    expect(await readFile(file, "utf8")).toBe(content());
  });
});

/** Each breaks a rule of the part; `MARKER` stands where a text of it could be quoted. */
const BAD_PARTS: [string, Record<string, unknown>][] = [
  ["an unknown field", { MARKER: "MARKER" }],
  ["no names", { names: [] }],
  ["51 names", { names: Array.from({ length: 51 }, (_, i) => `n${i}`) }],
  ["a name that is none", { names: ["MARKER"] }],
  ["an environment that is none", { environment: "MARKER" }],
  ["a track in another case", { track: "MARKER/App#1" }],
  ["a track that is none", { track: "MARKER" }],
  ["a repo in another case", { repo: "MARKER/App" }],
  ["no hosts", { hosts: [] }],
  ["1,001 hosts", { hosts: Array.from({ length: 1_001 }, () => "a.test") }],
  ["an IP address", { hosts: ["127.0.0.1"] }],
  ["a host with a port", { hosts: ["marker.test:443"] }],
];

describe("the environment in a session's file", () => {
  it("is read back as it was written, and a file without one is as it was before there were any", async () => {
    const stateDir = await tempDir();
    const { port, token } = await createEgressFile(options(stateDir));
    const plain = `{"version":1,"port":${port},"token":"${token}","hosts":["example.com"]}\n`;
    expect(await readFile(egressFile(stateDir, "a"), "utf8")).toBe(plain);
    expect(await readEgressFile(stateDir, "a")).not.toHaveProperty("secrets");

    const secrets = part({ names: ["openai", "stripe"], hosts: ["*.example.com", "api.stripe.com"] });
    await createEgressFile(options(stateDir, { session: "b", secrets }));
    expect(await readEgressFile(stateDir, "b")).toMatchObject({ kind: "ok", hosts: ["example.com"], secrets });
  });

  it("changes with a renewal, which leaves the file alone for the same one and removes it when there is none", async () => {
    const stateDir = await tempDir();
    const access = await createEgressFile(options(stateDir));
    const plain = await readFile(egressFile(stateDir, "a"), "utf8");
    for (const secrets of [part(), part({ environment: "test" }), part({ track: "acme/app#2" }), part({ repo: "acme/b" }), part({ names: ["b"] }), part({ hosts: ["b.test"] })]) {
      expect(await renewEgressFile(options(stateDir, { secrets }))).toEqual(access);
      expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "ok", ...access, secrets });
      const { ino } = await stat(egressFile(stateDir, "a"));
      const { environment, track, repo, names, hosts } = secrets;
      await renewEgressFile(options(stateDir, { secrets: { hosts, names, repo, track, environment } }));
      expect((await stat(egressFile(stateDir, "a"))).ino).toBe(ino);
    }
    expect(await renewEgressFile(options(stateDir))).toEqual(access);
    expect(await readFile(egressFile(stateDir, "a"), "utf8")).toBe(plain);
  });

  it.each(BAD_PARTS)("makes the file bad with %s, and is refused at a start and a restore, all without a quote", async (_name, own) => {
    const stateDir = await tempDir();
    const secrets = { ...part(), ...own } as EgressFileSecrets;
    await put(stateDir, "a", content({ secrets }));
    const { stat: _stat, ...read } = (await readEgressFile(stateDir, "a")) as { stat?: unknown };
    expect(read).toEqual({ kind: "bad", reason: "secrets", port: 26_100 });
    const file = await put(stateDir, "b", content());
    for (const write of [createEgressFile(options(stateDir, { session: "new", secrets })), renewEgressFile(options(stateDir, { session: "b", secrets }))]) {
      const error: unknown = await write.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(`${(error as Error).stack} ${JSON.stringify(error)} ${String((error as Error).cause)}`).not.toMatch(/MARKER|marker\.test|127\.0\.0\.1/);
    }
    expect(existsSync(egressFile(stateDir, "new"))).toBe(false);
    expect(await readFile(file, "utf8")).toBe(content());
  });

  it("is named in the error when it makes the file too long, and nothing is written", async () => {
    const stateDir = await tempDir();
    const secrets = part({ hosts: Array.from({ length: 1_000 }, (_, i) => `${"a".repeat(60)}.h${i}.test`) });
    await expect(createEgressFile(options(stateDir, { secrets }))).rejects.toThrow("sessions.network.allow or the hosts of the environment's secrets");
    expect(existsSync(egressFile(stateDir, "a"))).toBe(false);
  });

  it("may name a host the session may not reach", async () => {
    const stateDir = await tempDir();
    await createEgressFile(options(stateDir, { secrets: part({ hosts: ["elsewhere.test"] }) }));
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "ok", hosts: ["example.com"] });
  });
});

describe("readEgressFile", () => {
  it("says when there is no file, no folder or no state", async () => {
    const stateDir = await tempDir();
    expect(await readEgressFile(join(stateDir, "none"), "a")).toEqual({ kind: "missing" });
    await mkdir(join(stateDir, "sessions", "a"), { recursive: true });
    expect(await readEgressFile(stateDir, "a")).toEqual({ kind: "missing" });
  });

  it("calls a link, a FIFO and a folder bad, and does not wait on the FIFO", async () => {
    const stateDir = await tempDir();
    const file = await put(stateDir, "a", content());
    await put(stateDir, "b", content());
    await rm(file);
    await symlink(egressFile(stateDir, "b"), file);
    expect(await readEgressFile(stateDir, "a")).toEqual({ kind: "bad", reason: "link" });
    await rm(file);
    execFileSync("mkfifo", ["-m", "600", file]);
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "bad", reason: "fifo", stat: expect.anything() });
    await rm(file);
    await mkdir(file);
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "bad", reason: "folder", stat: expect.anything() });
  });

  it("calls a session folder that is a link or a file bad", async () => {
    const stateDir = await tempDir();
    await put(stateDir, "b", content());
    await symlink(join(stateDir, "sessions", "b"), join(stateDir, "sessions", "a"));
    await writeFile(join(stateDir, "sessions", "c"), "");
    expect(await readEgressFile(stateDir, "a")).toEqual({ kind: "bad", reason: "folder-is-a-link" });
    expect(await readEgressFile(stateDir, "c")).toEqual({ kind: "bad", reason: "not-in-a-folder" });
  });

  it("calls a file with two links, one open to others and one of another user bad, without its port", async () => {
    const stateDir = await tempDir();
    const file = await put(stateDir, "a", content(), 0o640);
    const read = await readEgressFile(stateDir, "a");
    expect(read).toMatchObject({ kind: "bad", reason: "mode", stat: expect.anything() });
    expect(read).not.toHaveProperty("port");
    await chmod(file, 0o600);
    expect(await readEgressFile(stateDir, "a", { open, uid: () => uid() + 1 })).toMatchObject({ kind: "bad", reason: "owner" });
    await link(file, join(stateDir, "second"));
    expect(await readEgressFile(stateDir, "a")).toMatchObject({ kind: "bad", reason: "more-than-one-link" });
  });

  it.each([
    ["EACCES", failure("EACCES"), "no-access"],
    ["EPERM", failure("EPERM"), "no-access"],
    ["ENXIO", failure("ENXIO"), "socket-or-device"],
    ["macOS's error for a socket", failure("Unknown system error -102", -constants.errno.EOPNOTSUPP), "socket-or-device"],
    ["ENOTDIR", failure("ENOTDIR"), "not-in-a-folder"],
  ])("calls a file whose open fails with %s bad, with no stat", async (_name, error, reason) => {
    const stateDir = await tempDir();
    await put(stateDir, "a", content());
    expect(await readEgressFile(stateDir, "a", failingOpen("a", error))).toEqual({ kind: "bad", reason });
  });

  it.each(["EMFILE", "ENFILE", "EIO"])("throws %s, an error of the machine", async (code) => {
    const stateDir = await tempDir();
    await put(stateDir, "a", content());
    await expect(readEgressFile(stateDir, "a", failingOpen("a", failure(code)))).rejects.toThrow(code);
  });

  it.each([
    ["over 64 KiB", content() + " ".repeat(64 * 1024), "too-large", undefined],
    ["that is not JSON", "{", "not-json", undefined],
    ["that is no object", "null", "fields", undefined],
    ["with an extra field", content({ more: 1 }), "fields", 26_100],
    ["of another version", content({ version: 2 }), "version", 26_100],
    ["with a port under 1024", content({ port: 1023 }), "port", undefined],
    ["with a token of 31 characters", content({ token: "t".repeat(31) }), "token", 26_100],
    ["with a token of 257 characters", content({ token: "t".repeat(257) }), "token", 26_100],
    ["with 1,001 hosts", content({ hosts: Array.from({ length: 1_001 }, () => "a.test") }), "hosts", 26_100],
    ["with a bad host", content({ hosts: ["example.com:99999"] }), "host", 26_100],
  ])("calls a file %s bad", async (_name, text, reason, port) => {
    const stateDir = await tempDir();
    await put(stateDir, "a", text);
    const { stat: info, ...read } = (await readEgressFile(stateDir, "a")) as { stat?: unknown };
    expect(info).toBeDefined();
    expect(read).toEqual({ kind: "bad", reason, ...(port === undefined ? {} : { port }) });
  });

  it("refuses a file that grew past the limit after its stat", async () => {
    const stateDir = await tempDir();
    const file = await put(stateDir, "a", content());
    const files: EgressFileSystem = {
      uid,
      open: async (path, flags) => {
        const handle = await open(path, flags);
        return {
          stat: async (o) => {
            const info = await handle.stat(o);
            await writeFile(file, " ".repeat(64 * 1024 + 1));
            return info;
          },
          read: (...args) => handle.read(...args),
          close: () => handle.close(),
        };
      },
    };
    expect(await readEgressFile(stateDir, "a", files)).toMatchObject({ kind: "bad", reason: "too-large" });
  });

  it("never quotes a bad file", async () => {
    const marker = "MARKER-of-the-file";
    const fields = { version: marker, port: marker, token: marker, hosts: [`${marker} `], [marker]: marker };
    const stateDir = await tempDir();
    for (const text of [JSON.stringify(fields), marker, content({ hosts: [`${marker} `] }), content({ [marker]: marker }), content({ token: marker })]) {
      await put(stateDir, "a", text);
      const { stat: _stat, ...read } = (await readEgressFile(stateDir, "a")) as { stat?: unknown };
      expect(read).toMatchObject({ kind: "bad" });
      expect(JSON.stringify(read)).not.toContain(marker);
      const error: unknown = await renewEgressFile(options(stateDir)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(`${(error as Error).stack} ${JSON.stringify(error)} ${String((error as Error).cause)}`).not.toContain(marker);
    }
  });
});
