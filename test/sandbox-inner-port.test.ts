import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listenForCheck, sandboxHolds, type SandboxDeps, type SandboxPolicy } from "../src/platform/process-sandbox.js";
import { attempt, DONE } from "../src/platform/sandbox-check.js";
import { NOT_LISTENING, runBehindPorts } from "../src/platform/sandbox-inner.js";
import { tempDir } from "./helpers.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

const INNER = join(import.meta.dirname, "../src/platform/sandbox-inner.ts");
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function freePort(): Promise<number> {
  const listener = await listenForCheck();
  await listener.close();
  return listener.port;
}

/** A service on a Unix socket that answers a text in capitals, after its own name, once the other side has ended. */
async function service(name = ""): Promise<string> {
  const path = join(await tempDir(), "s");
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.on("data", (part) => (text += part.toString()));
    socket.on("end", () => socket.end(name + text.toUpperCase()));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

/** Starts the program as the sandbox does, without a sandbox. */
async function inner(services: readonly { port: number; socket: string }[], script: string, input = "") {
  const child = spawn(process.execPath, ["--openssl-config=/dev/null", INNER, JSON.stringify(services), process.execPath, "-e", script], { stdio: "pipe" });
  let stdout = "";
  child.stdout.on("data", (part) => (stdout += String(part)));
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  return { code, stdout };
}

describe("sandbox-inner, without a sandbox", () => {
  it("passes bytes both ways, hands on the streams and gives the program's exit code", async () => {
    const port = await freePort();
    // The program connects at once, so it can only have started once the port was open.
    const script = `const s=require("node:net").connect(${port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(7));s.on("error",()=>process.exit(9))`;
    expect(await inner([{ port, socket: await service() }], script, "hello")).toEqual({ code: 7, stdout: "HELLO" });
    // It ended with the program, so nothing listens there any more.
    await expect(new Promise((resolve, reject) => connect(port, "127.0.0.1", () => resolve("open")).once("error", reject))).rejects.toThrow("ECONNREFUSED");
  });

  it("gives 128 plus the number for a signal", async () => {
    expect((await inner([{ port: await freePort(), socket: "/missing" }], 'process.kill(process.pid,"SIGTERM")')).code).toBe(143);
  });

  it("passes two ports to two services, with both connections open at once", async () => {
    // Both open at once, so that they differ.
    const listeners = [await listenForCheck(), await listenForCheck()];
    const [first, second] = listeners.map((one) => one.port) as [number, number];
    for (const one of listeners) await one.close();
    // Neither side ends before both are connected.
    const script = `const net=require("node:net");const said={};let open=0;const ports=[${first},${second}];
const all=ports.map((port)=>{const s=net.connect({port,host:"127.0.0.1",allowHalfOpen:true});said[port]="";s.on("data",(part)=>said[port]+=part);s.on("connect",()=>{if(++open===2)all.forEach((one,at)=>one.end("text "+at))});s.on("end",()=>{if(--open===0)console.log(JSON.stringify(ports.map((one)=>said[one])))});return s})`;
    const services = [{ port: first, socket: await service("one: ") }, { port: second, socket: await service("two: ") }];
    expect(await inner(services, script)).toEqual({ code: 0, stdout: '["one: TEXT 0","two: TEXT 1"]\n' });
  });

  it.each([["first", 0], ["second", 1]])("starts nothing, gives 125 and leaves no port open when the %s of two is taken", async (_name, at) => {
    const taken = await listenForCheck();
    const free = await freePort();
    const services = [free, free].with(at, taken.port).map((port) => ({ port, socket: "/missing" }));
    const file = join(await tempDir(), "started");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(file)},"")`;
    expect((await inner(services, script)).code).toBe(NOT_LISTENING);
    expect(await runBehindPorts(services, process.execPath, ["-e", script])).toBe(NOT_LISTENING);
    expect(await attempt({ do: "connect", to: { host: "127.0.0.1", port: free } })).toBe("ECONNREFUSED");
    await expect(stat(file)).rejects.toThrow("ENOENT");
    await taken.close();
  });

  it("starts nothing and gives 125 when the port is taken", async () => {
    const taken = await listenForCheck();
    const file = join(await tempDir(), "started");
    expect((await inner([{ port: taken.port, socket: "/missing" }], `require("node:fs").writeFileSync(${JSON.stringify(file)},"")`)).code).toBe(NOT_LISTENING);
    await expect(stat(file)).rejects.toThrow("ENOENT");
    await taken.close();
  });

  it("gives 127 for a program that cannot start", async () => {
    expect(await runBehindPorts([{ port: await freePort(), socket: "/missing" }], "/missing/program", [])).toBe(127);
  });
});

describe("the check's own parts", () => {
  it("counts connections on a port and on a Unix socket, and none once closed", async () => {
    for (const socket of [undefined, join(await tempDir(), "s")]) {
      const listener = await listenForCheck(socket);
      await listener.reach();
      const to = socket === undefined ? { host: "127.0.0.1", port: listener.port } : { path: socket };
      expect(await attempt({ do: "connect", to })).toBe("text:klyro");
      expect(listener.connections()).toBe(2);
      await listener.close();
      await expect(listener.reach()).rejects.toThrow();
    }
  });

  it("greets with the text it is given", async () => {
    const listener = await listenForCheck(undefined, "klyro 2");
    expect(await attempt({ do: "connect", to: { host: "127.0.0.1", port: listener.port } })).toBe("text:klyro 2");
    await listener.close();
  });

  it("listens on a port and reaches it, and says so when it is taken", async () => {
    const port = await freePort();
    expect(await attempt({ do: "listen", port })).toBe(DONE);
    const taken = await listenForCheck();
    expect(await attempt({ do: "listen", port: taken.port })).toBe("EADDRINUSE");
    await taken.close();
  });

  it("fails without a sandbox, where every attempt goes through", async () => {
    const home = await tempDir();
    let stdout = "";
    const bare = ((_program: string, args: readonly string[], options: object) => {
      const from = args.findLastIndex((arg) => arg === "-D") + 2;
      const child = spawn(args[from]!, args.slice(from + 1), options);
      child.stdout?.on("data", (part) => (stdout += String(part)));
      return child;
    }) as unknown as NonNullable<SandboxDeps["spawn"]>;
    const policy = { read: ["/a"], write: ["/b"], execute: [], services: [{ port: 1, socket: "/s" }], ownPort: 2 } satisfies SandboxPolicy;
    const deps = { spawn: bare, platform: "darwin", home, stateDir: join(home, "state"), configDir: join(home, "config") } as const;
    expect(await sandboxHolds(policy, deps)).toEqual({ ok: false, detail: "Klyro's sandbox did not pass its check at this step: reading a file beside the allowed folders" });
    // Its real answer, so the program and the list of steps fit together.
    expect(JSON.parse(stdout)).toHaveLength(16);
    expect(stdout).toContain("text:klyro");
  });
});

it("imports only what Node has, since Node runs both programs alone", async () => {
  for (const name of ["sandbox-inner", "sandbox-check"]) {
    const text = await readFile(join(import.meta.dirname, `../src/platform/${name}.ts`), "utf8");
    const imports = [...text.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((from) => from!.startsWith("node:"))).toBe(true);
  }
});
