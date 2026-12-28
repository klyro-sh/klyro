import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listenForCheck, sandboxHolds, type SandboxDeps } from "../src/platform/process-sandbox.js";
import { attempt, DONE } from "../src/platform/sandbox-check.js";
import { NOT_LISTENING, runBehindPort } from "../src/platform/sandbox-inner.js";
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

/** A service on a Unix socket that answers each line-ended text in capitals once the other side has ended. */
async function service(): Promise<string> {
  const path = join(await tempDir(), "s");
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.on("data", (part) => (text += part.toString()));
    socket.on("end", () => socket.end(text.toUpperCase()));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

/** Starts the program as the sandbox does, without a sandbox. */
async function inner(port: number, socket: string, script: string, input = "") {
  const child = spawn(process.execPath, ["--openssl-config=/dev/null", INNER, String(port), socket, process.execPath, "-e", script], { stdio: "pipe" });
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
    expect(await inner(port, await service(), script, "hello")).toEqual({ code: 7, stdout: "HELLO" });
    // It ended with the program, so nothing listens there any more.
    await expect(new Promise((resolve, reject) => connect(port, "127.0.0.1", () => resolve("open")).once("error", reject))).rejects.toThrow("ECONNREFUSED");
  });

  it("gives 128 plus the number for a signal", async () => {
    expect((await inner(await freePort(), "/missing", 'process.kill(process.pid,"SIGTERM")')).code).toBe(143);
  });

  it("starts nothing and gives 125 when the port is taken", async () => {
    const taken = await listenForCheck();
    const file = join(await tempDir(), "started");
    expect((await inner(taken.port, "/missing", `require("node:fs").writeFileSync(${JSON.stringify(file)},"")`)).code).toBe(NOT_LISTENING);
    await expect(stat(file)).rejects.toThrow("ENOENT");
    await taken.close();
  });

  it("gives 127 for a program that cannot start", async () => {
    expect(await runBehindPort(await freePort(), "/missing", "/missing/program", [])).toBe(127);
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
    const policy = { read: ["/a"], write: ["/b"], execute: [], service: { port: 1, socket: "/s" }, ownPort: 2 };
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
