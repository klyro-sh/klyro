import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { constants } from "node:os";

/**
 * The program Klyro starts first inside its Linux sandbox when the policy
 * names `services` (./process-sandbox.ts). The sandbox's network is empty, so
 * this passes each connection to a service's port on 127.0.0.1 to the Unix
 * socket of that service. Its first argument is the services as JSON, which
 * shows in the process list; then come the program and its arguments.
 * Node runs this file alone, so it imports only `node:` modules, and its
 * TypeScript is what Node can strip.
 */

/** Its exit code when it cannot listen on every port. The program was not started then, unless a port failed while it ran. */
export const NOT_LISTENING = 125;
const NOT_STARTED = 127;

interface Service {
  readonly port: number;
  readonly socket: string;
}

const passingTo = (path: string) =>
  createServer({ allowHalfOpen: true }, (outer) => {
    const inner = connect({ path, allowHalfOpen: true });
    outer.on("error", () => inner.destroy());
    inner.on("error", () => outer.destroy());
    outer.pipe(inner);
    inner.pipe(outer);
  });

/** Listens on every port, then runs the program with this process's own standard streams and environment. Resolves with the exit code. */
export async function runBehindPorts(services: readonly Service[], program: string, args: readonly string[]): Promise<number> {
  const servers = services.map(({ port, socket }) => ({ port, server: passingTo(socket) }));
  // Waits for all of them, so that a port that opens after another one failed is closed too.
  const opened = await Promise.allSettled(
    servers.map(
      ({ port, server }) =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, "127.0.0.1", resolve);
        }),
    ),
  );
  if (opened.some((one) => one.status === "rejected")) {
    for (const { server } of servers) server.close();
    return NOT_LISTENING;
  }
  return new Promise((resolve) => {
    // A port that fails later ends the run too.
    for (const { server } of servers) server.on("error", () => resolve(NOT_LISTENING));
    const child = spawn(program, args, { stdio: "inherit" });
    child.once("error", () => resolve(NOT_STARTED));
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal === null ? 0 : constants.signals[signal])));
  });
}

if (import.meta.main) {
  const [services = "[]", program = "", ...args] = process.argv.slice(2);
  process.exit(await runBehindPorts(JSON.parse(services) as Service[], program, args));
}
