import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type Command, SERVER_FAILED, type ServerTask } from "../src/platform/sandbox-server.js";
import { goneSoon, pidIn, tempDir } from "./helpers.js";

/** The program that starts a server and the caller's program, run by Node as the sandbox does, without a sandbox and without a port. */

const FILE = join(import.meta.dirname, "../src/platform/sandbox-server.ts");
const node = (script: string): Command => ({ program: process.execPath, args: ["-e", script] });
const MISSING: Command = { program: "/missing/program", args: [] };

let dir: string;
let serverPid: string;
let programPid: string;
beforeEach(async () => {
  dir = await tempDir();
  serverPid = join(dir, "server");
  programPid = join(dir, "program");
});

const note = (file: string) => `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));`;
/** A server that notes its process number, does `then`, and runs on, also after a SIGTERM. */
const server = (then: string) => node(`${note(serverPid)} process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); ${then}`);
const READY = 'console.log("ready");';
const program = (then: string) => node(`${note(programPid)} ${then}`);
const STAY = "setInterval(() => {}, 1000);";

async function start(task: Partial<ServerTask>, input = "") {
  const whole: ServerTask = { server: server(READY), program: program(""), readyLine: "ready", readyMs: 20_000, ...task };
  const child = spawn(process.execPath, [FILE, JSON.stringify(whole)], { stdio: "pipe" });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (part) => (stdout += String(part)));
  child.stderr.on("data", (part) => (stderr += String(part)));
  // A program that does not read it closes the pipe.
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  return { code, stdout, stderr };
}

const failed = (why: string, code = SERVER_FAILED) => ({ code, stdout: "", stderr: `Klyro: ${why}\n` });

describe("a program beside its server", () => {
  it("starts after the ready line, with the standard streams, and the server is gone afterwards", async () => {
    const marker = join(dir, "marker");
    const late = server(`console.log("starting"); console.error("noise"); setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); ${READY} }, 50);`);
    const echo = program(`console.error("marker: " + require("node:fs").existsSync(${JSON.stringify(marker)})); process.stdin.pipe(process.stdout);`);
    expect(await start({ server: late, program: echo }, "typed")).toEqual({ code: 0, stdout: "typed", stderr: "marker: true\n" });
    await goneSoon(pidIn(serverPid));
  });

  it.each([
    [3, "process.exit(3)"],
    [143, `process.kill(process.pid, "SIGTERM"); ${STAY}`],
  ])("gives the program's code %i", async (code, script) => {
    expect(await start({ program: program(script) })).toEqual({ code, stdout: "", stderr: "" });
    await goneSoon(pidIn(serverPid));
  });

  it("gives 127 when the program cannot start", async () => {
    expect(await start({ program: MISSING })).toEqual(failed("the program did not start", 127));
    await goneSoon(pidIn(serverPid));
  });

  it.each([
    ["after its ready line", `${READY} process.stdout.write("x".repeat(10 * 1024 * 1024), () => require("node:fs").writeFileSync(process.argv[1], ""));`],
    ["in one line before it", `process.stdout.write("x".repeat(10 * 1024 * 1024) + "\\nready\\n", () => require("node:fs").writeFileSync(process.argv[1], ""));`],
  ])("reads on when a server prints 10 MB %s", async (_name, script) => {
    // The program ends once all of it was taken from the server.
    const taken = join(dir, "taken");
    const loud = server(script);
    const waits = program(`setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(taken)})) process.exit(0); }, 10);`);
    expect(await start({ server: { ...loud, args: [...loud.args, taken] }, program: waits })).toEqual({ code: 0, stdout: "", stderr: "" });
    await goneSoon(pidIn(serverPid));
  });
});

describe("a server that fails", () => {
  it.each([
    ["never prints the line", "", 1_000],
    ["prints it only in a longer line", 'console.log("ready now"); console.log("not ready"); process.stdout.write("ready\\r\\n");', 1_000],
    ["prints it without a line end", 'process.stdout.write("ready");', 1_000],
    ["prints it behind more than is kept of a line", 'process.stdout.write("ready" + "x".repeat(100_000) + "\\n");', 1_000],
  ])("gives 126 and starts no program when it %s", async (_name, script, readyMs) => {
    expect(await start({ server: server(script), readyMs })).toEqual(failed("the server was not ready in time"));
    // On a very busy machine the limit can end Node before it wrote its number.
    if (existsSync(serverPid)) await goneSoon(pidIn(serverPid));
    expect(existsSync(programPid)).toBe(false);
  });

  it("gives 126 and starts no program when it ends before the line", async () => {
    expect(await start({ server: server("process.exit(0)") })).toEqual(failed("the server ended before the program"));
    expect(existsSync(programPid)).toBe(false);
    await goneSoon(pidIn(serverPid));
  });

  it("gives 126 and starts no program when it does not exist", async () => {
    expect(await start({ server: MISSING })).toEqual(failed("the server did not start"));
    expect(existsSync(programPid)).toBe(false);
  });

  it("gives 126 when it ends right after its line", async () => {
    const quick = server('process.stdout.write("ready\\n", () => process.exit(0));');
    expect(await start({ server: quick, program: program("setTimeout(() => {}, 60_000);") })).toEqual(failed("the server ended before the program"));
    await goneSoon(pidIn(serverPid));
    if (existsSync(programPid) && readFileSync(programPid, "utf8") !== "") await goneSoon(pidIn(programPid));
  });

  it("gives 126 and ends the program when it ends while that runs", async () => {
    // The server goes once the program is there.
    const leaves = server(`${READY} setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(programPid)})) process.exit(0); }, 10);`);
    const stubborn = program(`process.on("SIGTERM", () => {}); ${STAY}`);
    expect(await start({ server: leaves, program: stubborn })).toEqual(failed("the server ended before the program"));
    await goneSoon(pidIn(serverPid));
    await goneSoon(pidIn(programPid));
  });
});

it("imports only what Node has, since Node runs it alone", async () => {
  const imports = [...(await readFile(FILE, "utf8")).matchAll(/from "([^"]+)"/g)].map((match) => match[1]!);
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.filter((from) => !from.startsWith("node:"))).toEqual([]);
});
