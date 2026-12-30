import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createEgressAuthority } from "../src/egress/authority.js";
import type { ReadAuthorities } from "../src/egress/authority-files.js";
import type { EgressProxyOptions } from "../src/egress/proxy.js";
import { EgressServer, type EgressServerDeps } from "../src/egress/serve.js";
import { egressFile } from "../src/egress/session-file.js";
import { content, failingOpenOf, failure, fakeSources, FakePorts, part, put } from "./egress-serve-fakes.js";
import { FakeClock, tempDir } from "./helpers.js";

const P = 26_001;
const Q = 26_002;

/** Three authorities that stand in for the usual ones. */
let usual: string[] = [];
beforeAll(async () => {
  const made = await Promise.all([0, 1, 2].map((i) => createEgressAuthority({ hosts: [`usual${i}.test`], clock: new FakeClock() })));
  usual = made.map(({ certificate }) => certificate.trim());
});

const withPart = (session: string, port: number, more: Record<string, unknown> = {}): string => content(session, port, { secrets: part(), ...more });
const certificates = (pem: string): string[] => pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
const bytes = (pem: string): string => new X509Certificate(pem).raw.toString("base64");

async function setup(more: Partial<EgressServerDeps> = {}) {
  const stateDir = await tempDir();
  const lines: string[] = [];
  const ports = new FakePorts();
  const clock = new FakeClock();
  const sources = fakeSources();
  const asked: string[] = [];
  const readAuthorities: ReadAuthorities = (kind) => {
    asked.push(kind);
    return kind === "default" ? [usual[0]!, usual[1]!] : [usual[1]!, usual[2]!, usual[2]!];
  };
  const server = new EgressServer({ stateDir, clock, write: (text) => lines.push(text), sources, start: ports.start, after: () => () => {}, readAuthorities, ...more });
  const root = join(stateDir, "egress-ca");
  const file = (session: string, name = "ca.pem"): string => join(root, session, name);
  const running = (port: number): string => ports.open.get(port)!.secrets!.authority.certificate;
  return { stateDir, lines, ports, clock, sources, asked, server, root, file, running };
}

describe("the certificate files of a session with an environment", () => {
  it("hold the running authority's certificate, alone and after the usual ones, each once", async () => {
    const { stateDir, server, root, file, running, asked, ports } = await setup();
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    await server.scan();
    expect(ports.ports()).toEqual([P, Q]);
    for (const [session, port] of [["a", P], ["b", Q]] as const) {
      expect(certificates(await readFile(file(session), "utf8")).map(bytes)).toEqual([bytes(running(port))]);
      expect(certificates(await readFile(file(session, "bundle.pem"), "utf8")).map(bytes)).toEqual([...usual, running(port)].map(bytes));
      expect((await stat(join(root, session))).mode & 0o777).toBe(0o700);
      expect((await readdir(join(root, session))).sort()).toEqual(["bundle.pem", "ca.pem"]);
    }
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect(asked).toEqual(["default", "system"]);
    for (const entry of await readdir(stateDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(await readFile(join(entry.parentPath, entry.name), "utf8")).not.toContain("PRIVATE KEY");
    }
  });

  it("go without the system's authorities when those cannot be read, which one line says", async () => {
    const read: ReadAuthorities = (kind) => {
      if (kind === "system") throw failure("EACCES");
      return [usual[0]!];
    };
    const { stateDir, lines, server, file, running } = await setup({ readAuthorities: read });
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    await server.scan();
    expect(certificates(await readFile(file("a", "bundle.pem"), "utf8")).map(bytes)).toEqual([usual[0]!, running(P)].map(bytes));
    expect(lines.filter((line) => line.includes("EACCES"))).toEqual(["the system's certificate authorities cannot be read, so the sessions' bundles go without them: EACCES\n"]);
    expect(lines.join("")).not.toContain("MARKER");
  });

  it("are not made for a session without one, for which nothing is read either", async () => {
    const { stateDir, sources, asked, server, root, ports } = await setup();
    await put(stateDir, "a", content("a", P));
    await server.scan();
    await server.scan();
    expect(ports.open.get(P)).not.toHaveProperty("secrets");
    expect([existsSync(root), asked, sources.environments.asked, sources.store.data.reads]).toEqual([false, [], [], 0]);
  });

  it("are there before the port opens, also after a scan that found the file bad", async () => {
    const ports = new FakePorts();
    const seen: boolean[] = [];
    const { stateDir, server, file } = await setup({
      start: async (options: EgressProxyOptions) => {
        seen.push((await readFile(file("a"), "utf8")).trim() === options.secrets?.authority.certificate.trim() && existsSync(file("a", "bundle.pem")));
        return ports.start(options);
      },
    });
    const path = await put(stateDir, "a", withPart("a", P));
    await server.scan();
    const first = await readFile(file("a"), "utf8");
    await chmod(path, 0o640);
    await server.scan();
    expect(existsSync(file("a"))).toBe(false);
    await chmod(path, 0o600);
    await server.scan();
    expect(seen).toEqual([true, true]);
    expect(await readFile(file("a"), "utf8")).not.toBe(first);
  });

  it("stay the same while the port cannot be opened", async () => {
    const { stateDir, ports, server, file } = await setup();
    ports.held.add(P);
    await put(stateDir, "a", withPart("a", P));
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      await server.scan();
      seen.add(`${(await stat(file("a"))).ino} ${await readFile(file("a"), "utf8")}`);
    }
    expect(ports.started).toHaveLength(3);
    expect(seen.size).toBe(1);
  });

  it("keep the port closed while they cannot be written, and no other session's", async () => {
    const { stateDir, lines, ports, server, root, file } = await setup();
    await mkdir(root);
    await writeFile(join(root, "a"), "in the way");
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    for (let i = 0; i < 3; i++) await server.scan();
    expect(ports.started.map(({ port }) => port)).toEqual([Q]);
    expect(lines.filter((line) => line.startsWith("a:"))).toEqual([`a: port ${P} stays closed: its certificate authority or files cannot be made: ENOTDIR\n`]);
    await rm(join(root, "a"));
    await server.scan();
    expect(ports.ports()).toEqual([P, Q]);
    expect(existsSync(file("a"))).toBe(true);
  });

  it("keep the port closed while the authority cannot be made", async () => {
    let fails = true;
    const { stateDir, lines, ports, server } = await setup({
      makeAuthority: (options) => (fails && options.hosts.includes("bad.test") ? Promise.reject(failure("EFAKE")) : createEgressAuthority(options)),
    });
    await put(stateDir, "a", withPart("a", P, { secrets: part({ hosts: ["bad.test"] }) }));
    await put(stateDir, "b", withPart("b", Q));
    for (let i = 0; i < 3; i++) await server.scan();
    expect(ports.started.map(({ port }) => port)).toEqual([Q]);
    expect(lines.filter((line) => line.startsWith("a:"))).toEqual([`a: port ${P} stays closed: its certificate authority or files cannot be made: EFAKE\n`]);
    fails = false;
    await server.scan();
    expect(ports.ports()).toEqual([P, Q]);
  });

  it("do not lead to a start once the server was stopped", async () => {
    const stopping: { now?: () => Promise<void> } = {};
    const { stateDir, ports, server, lines } = await setup({
      readAuthorities: () => {
        void stopping.now?.();
        return usual;
      },
    });
    stopping.now = () => server.shutdown();
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    expect([ports.started, lines]).toEqual([[], []]);
  });

  it("are made again for a changed, added or removed part, while other sessions' instances stay open", async () => {
    const { stateDir, ports, server, root, file, running } = await setup();
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    await server.scan();
    const [first, other] = [running(P), ports.open.get(Q)];
    await put(stateDir, "a", withPart("a", P, { secrets: part({ environment: "test" }) }));
    await server.scan();
    const second = running(P);
    expect(second).not.toBe(first);
    expect((await readFile(file("a"), "utf8")).trim()).toBe(second.trim());
    await put(stateDir, "a", content("a", P));
    await server.scan();
    expect(ports.open.get(P)).not.toHaveProperty("secrets");
    expect(await readdir(root)).toEqual(["b"]);
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    expect([first, second]).not.toContain(running(P));
    expect(ports.open.get(Q)).toBe(other);
  });
});

describe("the removal of certificate files", () => {
  it.each<[string, (stateDir: string) => Promise<unknown>]>([
    ["missing", (dir) => rm(join(dir, "sessions", "a"), { recursive: true })],
    ["bad", (dir) => put(dir, "a", "not json")],
    ["without the part", (dir) => put(dir, "a", content("a", P))],
    // Its port is that of b, which has it open.
    ["in conflict", (dir) => put(dir, "a", withPart("a", Q))],
  ])("follows a scan that finds the session's file %s", async (_name, change) => {
    const { stateDir, server, root } = await setup();
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    await server.scan();
    expect((await readdir(root)).sort()).toEqual(["a", "b"]);
    await change(stateDir);
    await server.scan();
    expect(await readdir(root)).toEqual(["b"]);
  });

  it("takes what an earlier run left at the first scan, but not while the sessions cannot be listed", async () => {
    let listed = false;
    const { stateDir, server, root } = await setup({ list: async (dir) => (listed ? readdir(dir) : Promise.reject(failure("EACCES"))) });
    await mkdir(join(root, "old"), { recursive: true });
    await writeFile(join(root, "old", "ca.pem"), "x");
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    expect(await readdir(root)).toEqual(["old"]);
    listed = true;
    await server.scan();
    expect(await readdir(root)).toEqual(["a"]);
    await server.shutdown();
    expect(await readdir(root)).toEqual(["a"]);
  });

  it("does not come while the file cannot be read for an error of the machine", async () => {
    const { stateDir, server, root } = await setup({ files: failingOpenOf("a", "EMFILE") });
    await mkdir(join(root, "a"), { recursive: true });
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    expect(await readdir(root)).toEqual(["a"]);
  });

  it("takes only a gone session's while the sessions cannot be listed", async () => {
    let listed = true;
    const { stateDir, server, root } = await setup({ list: async (dir) => (listed ? readdir(dir) : Promise.reject(failure("EACCES"))) });
    await put(stateDir, "a", withPart("a", P));
    await put(stateDir, "b", withPart("b", Q));
    await server.scan();
    listed = false;
    await rm(egressFile(stateDir, "a"));
    await put(stateDir, "b", "not json");
    await server.scan();
    expect(await readdir(root)).toEqual(["b"]);
  });

  it.each([true, false])("is tried again after it failed, and logged once (sessions listed: %s)", async (listed) => {
    let lists = true;
    const { stateDir, server, root, lines } = await setup({ list: async (dir) => (lists ? readdir(dir) : Promise.reject(failure("EACCES"))) });
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    lists = listed;
    await rm(egressFile(stateDir, "a"));
    // No name in a folder without write access can be removed.
    await chmod(join(root, "a"), 0o500);
    for (let i = 0; i < 3; i++) await server.scan();
    expect(lines.filter((line) => line.includes("removed"))).toEqual(["a: the certificate folder cannot be removed: EACCES\n"]);
    await chmod(join(root, "a"), 0o700);
    await server.scan();
    expect(await readdir(root)).toEqual([]);
  });

  it("and the writes follow no link in the place of a session's folder", async () => {
    const { stateDir, server, root, ports } = await setup();
    const outside = await tempDir();
    await writeFile(join(outside, "ca.pem"), "kept");
    await mkdir(root);
    for (const name of ["a", "gone"]) await symlink(outside, join(root, name));
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    expect(ports.started).toEqual([]);
    expect(await readdir(root)).toEqual(["a"]);
    expect((await lstat(join(root, "a"))).isSymbolicLink()).toBe(true);
    expect([await readdir(outside), await readFile(join(outside, "ca.pem"), "utf8")]).toEqual([["ca.pem"], "kept"]);
  });

  it("and the writes follow no link in the place of the folder of them all", async () => {
    const { stateDir, server, root, ports, lines } = await setup();
    const outside = await tempDir();
    await mkdir(join(outside, "gone"));
    await symlink(outside, root);
    await put(stateDir, "a", withPart("a", P));
    for (let i = 0; i < 3; i++) await server.scan();
    expect(ports.started).toEqual([]);
    expect(await readdir(outside)).toEqual(["gone"]);
    expect(lines).toEqual([
      "the certificate folders in egress-ca cannot be listed: ENOTDIR\n",
      `a: port ${P} stays closed: its certificate authority or files cannot be made: ENOTDIR\n`,
    ]);
  });
});

describe("the uses and misuses an instance tells of", () => {
  const use = { secret: "openai", host: "api.example.com", method: "POST", path: "/PATH-MARKER", status: 200 } as const;

  it("are in the log, also while the instance closes, but not after that", async () => {
    const { stateDir, lines, ports, server } = await setup();
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    const { secrets, onRefusal } = ports.open.get(P)!;
    lines.length = 0;
    secrets?.onMisuse?.({ secret: "openai", host: "api.example.com", place: "query" });
    let told = false;
    ports.closing.set(P, () => {
      told = true;
      secrets?.onUse?.(use);
      onRefusal?.({ host: "late.test", port: 443, reason: "not-listed" });
    });
    await rm(egressFile(stateDir, "a"));
    await server.scan();
    expect(told).toBe(true);
    secrets?.onUse?.({ ...use, status: "failed" });
    // The misuse started a write in the state folder, which goes away with the test.
    await server.misuses.settled();
    expect(lines).toEqual(["a: misused openai on api.example.com: query\n", "a: used openai on api.example.com: POST 200\n", `a: port ${P} closed\n`]);
  });

  it("end with the time limit of a close that hangs", async () => {
    const { stateDir, lines, ports, server } = await setup({
      after: (_ms, fn) => {
        const timer = setImmediate(fn);
        return () => clearImmediate(timer);
      },
    });
    await put(stateDir, "a", withPart("a", P));
    await server.scan();
    const { secrets } = ports.open.get(P)!;
    ports.hanging.add(P);
    await rm(egressFile(stateDir, "a"));
    await server.scan();
    secrets?.onUse?.(use);
    expect(lines.filter((line) => line.includes("used"))).toEqual([]);
  });
});
