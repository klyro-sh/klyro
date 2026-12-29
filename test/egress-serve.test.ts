import { chmod, link, mkdir, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { After } from "../src/clock.js";
import { EgressServer, type EgressServerDeps } from "../src/egress/serve.js";
import { egressFile, type EgressFileProblem, type EgressFileSystem } from "../src/egress/session-file.js";
import { content, failingOpen, failingOpenOf, failure, FakePorts, noSources, part, put, tokenOf, watchedFiles } from "./egress-serve-fakes.js";
import { FakeClock, tempDir } from "./helpers.js";

const P = 26_001;
const Q = 26_002;

/** A server on a temporary state folder, whose limits of time end as soon as they start when `late` is set. */
async function setup(more: Partial<EgressServerDeps> = {}) {
  const stateDir = await tempDir();
  const lines: string[] = [];
  const ports = new FakePorts();
  const clock = new FakeClock();
  const limits: number[] = [];
  const time = { late: false };
  const after: After = (ms, fn) => {
    limits.push(ms);
    if (!time.late) return () => {};
    const timer = setImmediate(fn);
    return () => clearImmediate(timer);
  };
  const server = new EgressServer({ stateDir, clock, write: (text) => lines.push(text), sources: noSources(), start: ports.start, after, ...more });
  const scans = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
      await server.scan();
      clock.advance(1_000);
    }
  };
  return { stateDir, lines, ports, clock, limits, time, server, scans };
}

const remove = (stateDir: string, session: string): Promise<void> => rm(egressFile(stateDir, session));

/** For each reason `readEgressFile` can give: how session `a` gets such a file, or the files that say so. */
const BAD: Record<EgressFileProblem, { make?: (stateDir: string) => Promise<unknown>; files?: EgressFileSystem }> = {
  "no-access": { files: failingOpenOf("a", "EACCES") },
  "folder-is-a-link": {
    make: async (dir) => {
      await put(dir, "a", content("a", P));
      await rename(join(dir, "sessions", "a"), join(dir, "elsewhere"));
      await symlink(join(dir, "elsewhere"), join(dir, "sessions", "a"));
    },
  },
  "not-in-a-folder": { make: (dir) => writeFile(join(dir, "sessions", "a"), "MARKER") },
  link: {
    make: async (dir) => {
      const file = await put(dir, "a", content("a", P));
      await rename(file, join(dir, "target"));
      await symlink(join(dir, "target"), file);
    },
  },
  "socket-or-device": { files: failingOpenOf("a", "ENXIO") },
  fifo: { files: watchedFiles("a", { change: (stat) => (stat.mode = 0o010600n) }) },
  folder: { make: (dir) => mkdir(egressFile(dir, "a"), { recursive: true }) },
  "not-a-regular-file": { files: watchedFiles("a", { change: (stat) => (stat.mode = 0o020600n) }) },
  "more-than-one-link": { make: async (dir) => link(await put(dir, "a", content("a", P)), join(dir, "second")) },
  owner: { files: watchedFiles("a", { change: (stat) => (stat.uid += 1n) }) },
  mode: { make: (dir) => put(dir, "a", content("a", P), 0o640) },
  "too-large": { make: (dir) => put(dir, "a", "MARKER".repeat(20_000)) },
  "not-json": { make: (dir) => put(dir, "a", "MARKER") },
  fields: { make: (dir) => put(dir, "a", content("a", P, { MARKER: 1 })) },
  version: { make: (dir) => put(dir, "a", content("a", P, { version: "MARKER" })) },
  port: { make: (dir) => put(dir, "a", content("a", P, { port: "MARKER" })) },
  token: { make: (dir) => put(dir, "a", content("a", P, { token: "MARKER" })) },
  hosts: { make: (dir) => put(dir, "a", content("a", P, { hosts: "MARKER" })) },
  host: { make: (dir) => put(dir, "a", content("a", P, { hosts: ["MARKER:99999"] })) },
  secrets: { make: (dir) => put(dir, "a", content("a", P, { secrets: part({ environment: "MARKER" }) })) },
};

describe("a scan of klyro egress serve", () => {
  it("opens a new file's port with its token and hosts, changes them on the same port, and closes a removed one", async () => {
    const { stateDir, lines, ports, server } = await setup();
    await server.scan();
    expect(ports.started).toEqual([]);
    await put(stateDir, "a", content("a", P));
    await mkdir(join(stateDir, "sessions", "no-file"));
    await mkdir(join(stateDir, "sessions", "not a session"));
    await writeFile(join(stateDir, "sessions", "not a session", "egress.json"), content("x", Q), { mode: 0o600 });
    await server.scan();
    await server.scan();
    expect(ports.started).toHaveLength(1);
    expect(ports.open.get(P)).toMatchObject({ port: P, token: tokenOf("a"), hosts: ["example.com"] });
    await put(stateDir, "a", content("a", P, { hosts: ["example.com", "b.test"] }));
    await server.scan();
    expect(ports.open.get(P)?.hosts).toEqual(["example.com", "b.test"]);
    await put(stateDir, "a", content("a", P, { token: tokenOf("new") }));
    await server.scan();
    expect(ports.open.get(P)?.token).toBe(tokenOf("new"));
    await put(stateDir, "a", content("a", Q));
    await server.scan();
    expect(ports.ports()).toEqual([Q]);
    await rm(dirname(egressFile(stateDir, "a")), { recursive: true });
    await server.scan();
    expect(ports.ports()).toEqual([]);
    expect(lines).toEqual([
      `a: port ${P} opened\n`,
      ...[0, 1].flatMap(() => [`a: port ${P} closed\n`, `a: port ${P} opened\n`]),
      `a: port ${P} closed\n`,
      `a: port ${Q} opened\n`,
      `a: port ${Q} closed\n`,
    ]);
  });

  it.each(Object.entries(BAD))("opens nothing for a file that is bad for %s, logs it once, and leaves the others open", async (reason, { make, files }) => {
    const { stateDir, lines, ports, scans } = await setup(files === undefined ? {} : { files });
    await put(stateDir, "b", content("b", Q));
    if (make === undefined) await put(stateDir, "a", content("a", P));
    else await make(stateDir);
    await scans(10);
    expect(ports.ports()).toEqual([Q]);
    expect(ports.started).toHaveLength(1);
    expect(lines).toEqual([`a: bad file: ${reason}\n`, `b: port ${Q} opened\n`]);
  });

  it("closes the port of a file that turns bad, also when only its mode changed", async () => {
    const { stateDir, lines, ports, scans } = await setup();
    const file = await put(stateDir, "a", content("a", P));
    await scans(2);
    await chmod(file, 0o640);
    await scans(2);
    expect(ports.ports()).toEqual([]);
    await chmod(file, 0o600);
    await scans(2);
    expect(ports.ports()).toEqual([P]);
    await put(stateDir, "a", "not json");
    await scans(2);
    expect(ports.ports()).toEqual([]);
    expect(lines).toEqual([
      `a: port ${P} opened\n`,
      "a: bad file: mode\n",
      `a: port ${P} closed\n`,
      `a: port ${P} opened\n`,
      "a: bad file: not-json\n",
      `a: port ${P} closed\n`,
    ]);
  });

  it("reads a file again only when it changed, and a file replaced around its read again", async () => {
    let opened = 0;
    let replace: (() => Promise<unknown>) | undefined;
    const files = watchedFiles("a", {
      closed: async () => {
        opened++;
        await replace?.();
        replace = undefined;
      },
    });
    const { stateDir, ports, scans } = await setup({ files });
    await put(stateDir, "a", content("a", P));
    replace = async () => {
      await unlink(egressFile(stateDir, "a"));
      await put(stateDir, "a", content("a", Q));
    };
    await scans(1);
    expect(ports.ports()).toEqual([P]);
    await scans(5);
    expect(ports.ports()).toEqual([Q]);
    expect(opened).toBe(2);
  });

  it("leaves a session as it is when its file cannot be read for want of descriptors, and tries again", async () => {
    let fails = true;
    let tries = 0;
    const files = failingOpen((path) => {
      if (!fails || path.endsWith("/b/egress.json")) return undefined;
      tries++;
      return failure("EMFILE");
    });
    const { stateDir, lines, ports, scans } = await setup({ files });
    fails = false;
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", content("b", Q));
    await scans(1);
    fails = true;
    await put(stateDir, "a", content("a", P, { hosts: ["new.test"] }));
    // Names the port of the session that cannot be read, which holds it still.
    await put(stateDir, "c", content("c", P));
    await scans(10);
    expect(ports.ports()).toEqual([P, Q]);
    expect(ports.started).toHaveLength(2);
    expect(tries).toBe(20);
    expect(lines.filter((line) => line.includes("EMFILE"))).toEqual(["a: error of the machine: EMFILE\n", "c: error of the machine: EMFILE\n"]);
    fails = false;
    await scans(1);
    expect(ports.open.get(P)?.hosts).toEqual(["new.test"]);
    expect(lines.at(-1)).toBe(`a: port ${P} opened\n`);
    expect(lines).toContain(`c: bad file: another session's file names port ${P} too\n`);
  });

  it("closes only what is gone while the sessions cannot be listed, also with no descriptor left", async () => {
    let code: string | undefined;
    const list = async (dir: string): Promise<string[]> => {
      if (code !== undefined) throw failure(code);
      return readdir(dir);
    };
    const { stateDir, lines, ports, scans } = await setup({ list, files: failingOpen(() => (code === undefined ? undefined : failure(code))) });
    for (const [i, name] of ["a", "b", "c", "d"].entries()) await put(stateDir, name, content(name, P + i));
    await scans(1);
    code = "EACCES";
    await put(stateDir, "d", content("d", P + 9));
    await put(stateDir, "e", content("e", P + 10));
    lines.length = 0;
    await scans(10);
    expect(lines).toEqual(["error of the machine: the sessions cannot be listed: EACCES\n"]);
    expect(ports.ports()).toEqual([P, P + 1, P + 2, P + 3]);
    code = "EMFILE";
    await remove(stateDir, "a");
    await rm(join(stateDir, "sessions", "b"), { recursive: true });
    await scans(1);
    expect(ports.ports()).toEqual([P + 2, P + 3]);
    expect(lines.slice(1).sort()).toEqual([`a: port ${P} closed\n`, `b: port ${P + 1} closed\n`, "error of the machine: the sessions cannot be listed: EMFILE\n"]);
    code = undefined;
    await scans(1);
    expect(ports.ports()).toEqual([P + 2, P + 9, P + 10]);
  });

  describe("with two files that name one port", () => {
    it("leaves it to the session that has it open, also when its hosts change", async () => {
      const { stateDir, lines, ports, scans } = await setup();
      await put(stateDir, "b", content("b", P));
      await scans(1);
      await put(stateDir, "a", content("a", P));
      await scans(5);
      await put(stateDir, "b", content("b", P, { hosts: ["new.test"] }));
      await scans(5);
      expect(ports.open.get(P)).toMatchObject({ token: tokenOf("b"), hosts: ["new.test"] });
      expect(lines.filter((line) => line.startsWith("a:"))).toEqual([`a: bad file: another session's file names port ${P} too\n`]);
      expect(ports.started.every(({ token }) => token === tokenOf("b"))).toBe(true);
    });

    it("leaves it to that session also while its new instance cannot open", async () => {
      const { stateDir, ports, scans } = await setup();
      await put(stateDir, "b", content("b", P));
      await scans(1);
      await put(stateDir, "a", content("a", P));
      ports.failing.add(P);
      await put(stateDir, "b", content("b", P, { hosts: ["new.test"] }));
      await scans(3);
      ports.open.delete(P);
      await scans(1);
      expect(ports.open.get(P)).toMatchObject({ token: tokenOf("b"), hosts: ["new.test"] });
    });

    it("opens it for neither when none has it, and for the one that is left", async () => {
      const { stateDir, lines, ports, scans } = await setup();
      await put(stateDir, "a", content("a", P));
      await put(stateDir, "b", content("b", P));
      await scans(5);
      expect(ports.started).toEqual([]);
      expect(lines).toHaveLength(2);
      await remove(stateDir, "a");
      await scans(1);
      expect(ports.open.get(P)?.token).toBe(tokenOf("b"));
    });

    it("does not count a file that is bad for another reason", async () => {
      const { stateDir, ports, scans } = await setup();
      await put(stateDir, "a", content("a", P, { token: "short" }));
      await put(stateDir, "b", content("b", P));
      await scans(1);
      expect(ports.open.get(P)?.token).toBe(tokenOf("b"));
    });

    it("gives a port on in the scan in which its session moves away", async () => {
      const { stateDir, ports, scans } = await setup();
      await put(stateDir, "a", content("a", P));
      await scans(1);
      await put(stateDir, "a", content("a", Q));
      await put(stateDir, "b", content("b", P));
      await scans(1);
      expect(ports.open.get(P)?.token).toBe(tokenOf("b"));
      expect(ports.open.get(Q)?.token).toBe(tokenOf("a"));
    });
  });

  it("tries a port another program holds at each scan, and logs it once with no error code", async () => {
    const { stateDir, lines, ports, clock, scans } = await setup();
    ports.held.add(P);
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", content("b", Q));
    await scans(10);
    clock.advance(60_000);
    await scans(1);
    expect(ports.started).toHaveLength(12);
    expect(lines.sort()).toEqual([`a: port ${P} failed to open: EADDRINUSE\n`, `b: port ${Q} opened\n`]);
    ports.held.clear();
    await scans(1);
    expect(ports.ports()).toEqual([P, Q]);
  });

  it("goes on when a close fails or never settles, with one limit of 2 seconds for all of a scan", async () => {
    const { stateDir, lines, ports, limits, time, scans } = await setup();
    for (const [i, name] of ["a", "b", "c"].entries()) await put(stateDir, name, content(name, P + i));
    await scans(1);
    ports.failing.add(P);
    ports.hanging.add(P + 1);
    time.late = true;
    limits.length = 0;
    lines.length = 0;
    for (const [i, name] of ["a", "b", "c"].entries()) await put(stateDir, name, content(name, P + i, { hosts: ["new.test"] }));
    await put(stateDir, "d", content("d", P + 3));
    await scans(10);
    expect(limits).toEqual([2_000]);
    expect(lines.sort()).toEqual([
      `a: port ${P} failed to close: EBADF\n`,
      `a: port ${P} failed to open: EADDRINUSE\n`,
      `b: port ${P + 1} did not close within 2 seconds\n`,
      `b: port ${P + 1} failed to open: EADDRINUSE\n`,
      `c: port ${P + 2} closed\n`,
      `c: port ${P + 2} opened\n`,
      `d: port ${P + 3} opened\n`,
    ]);
    ports.open.delete(P);
    await scans(1);
    expect(ports.open.get(P)?.hosts).toEqual(["new.test"]);
  });

  it("logs refusals and error codes of an open instance, with limits that outlast it", async () => {
    const { stateDir, lines, ports, clock, server, scans } = await setup();
    await put(stateDir, "a", content("a", P));
    await scans(1);
    lines.length = 0;
    const refuse = (host: string): void => ports.open.get(P)?.onRefusal?.({ host, port: 443, reason: "not-listed" });
    const first = ports.open.get(P);
    for (let i = 0; i < 15; i++) refuse(`h${i}.test`);
    await put(stateDir, "a", content("a", P, { hosts: ["new.test"] }));
    await scans(1);
    // The closed instance is not heard any more.
    first?.onRefusal?.({ host: "late.test", port: 443, reason: "not-listed" });
    first?.onError?.("ECONNRESET");
    refuse("h0.test");
    ports.open.get(P)?.onError?.("ECONNRESET");
    for (let i = 15; i < 30; i++) refuse(`h${i}.test`);
    const limited = lines.filter((line) => /refused|error/.test(line));
    expect(limited).toHaveLength(20);
    expect(limited).toContain("a: error ECONNRESET\n");
    expect(lines.join("")).not.toContain("late.test");
    clock.advance(60_000);
    await scans(1);
    expect(lines.at(-1)).toBe("a: 11 more refusals and errors in a minute, not printed\n");
    for (let i = 100; i < 130; i++) refuse(`h${i}.test`);
    await remove(stateDir, "a");
    await scans(1);
    expect(lines.at(-1)).toBe("a: 10 more refusals and errors in a minute, not printed\n");
    expect(server.log.remembered("a")).toBe(0);
  });

  it("goes on when no line can be written", async () => {
    const { stateDir, ports, scans } = await setup({
      write: () => {
        throw new Error("EPIPE");
      },
    });
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", "not json");
    await scans(2);
    expect(ports.ports()).toEqual([P]);
    await remove(stateDir, "a");
    await scans(1);
    expect(ports.ports()).toEqual([]);
  });

  it("never logs a token or a text of a file or an error", async () => {
    const { stateDir, lines, ports, scans, server } = await setup();
    ports.held.add(P);
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", content("b", Q));
    await put(stateDir, "c", content("c", P + 5, { hosts: ["MARKER:99999"], MARKER: "MARKER" }));
    await scans(1);
    ports.failing.add(Q);
    await remove(stateDir, "b");
    await scans(1);
    await server.shutdown();
    expect(lines.length).toBe(4);
    expect(lines.join("")).not.toContain("MARKER");
  });
});

describe("the end of klyro egress serve", () => {
  it("closes every instance at once, and opens nothing more", async () => {
    const { stateDir, lines, ports, limits, server, scans } = await setup();
    await put(stateDir, "a", content("a", P));
    await put(stateDir, "b", content("b", Q));
    await scans(1);
    limits.length = 0;
    await server.shutdown();
    expect(ports.ports()).toEqual([]);
    expect(limits).toEqual([2_000]);
    expect(lines.slice(-2)).toEqual([`a: port ${P} closed\n`, `b: port ${Q} closed\n`]);
    await scans(1);
    expect(ports.started).toHaveLength(2);
  });

  it("closes an instance whose start settles after the signal", async () => {
    const ports = new FakePorts();
    let settle = (): void => {};
    let asked = (): void => {};
    const starting = new Promise<void>((resolve) => (asked = resolve));
    const { stateDir, server } = await setup({
      start: async (options) => {
        asked();
        await new Promise<void>((resolve) => (settle = resolve));
        return ports.start(options);
      },
    });
    await put(stateDir, "a", content("a", P));
    const scan = server.scan();
    await starting;
    await server.shutdown();
    settle();
    await scan;
    expect(ports.started).toHaveLength(1);
    expect(ports.ports()).toEqual([]);
  });

  it("adds nothing to the promise of the signal at each scan, which would keep it all until the end", async () => {
    let scans = 0;
    let signal = (): void => {};
    const { server } = await setup({
      clock: {
        now: () => 0,
        sleep: async () => {
          if (++scans === 5) signal();
          await turn();
        },
      },
    });
    const stop = new Promise<void>((resolve) => (signal = resolve));
    let added = 0;
    const then = stop.then.bind(stop);
    stop.then = ((...args: Parameters<typeof then>) => {
      added++;
      return then(...args);
    }) as typeof stop.then;
    await server.run(stop);
    expect(scans).toBeGreaterThanOrEqual(5);
    expect(added).toBeLessThanOrEqual(1);
  });
});
