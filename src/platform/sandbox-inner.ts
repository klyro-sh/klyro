import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { constants } from "node:os";

/**
 * The program Klyro starts first inside its Linux sandbox when the policy
 * has a `service` (./process-sandbox.ts). The sandbox's network is empty, so
 * this passes each connection on 127.0.0.1 to the service's Unix socket.
 * Node runs this file alone, so it imports only `node:` modules, and its
 * TypeScript is what Node can strip.
 */

/** Its exit code when it cannot listen on the port. The program was not started then. */
export const NOT_LISTENING = 125;
const NOT_STARTED = 127;

/** Listens, then runs the program with this process's own standard streams and environment. Resolves with the exit code. */
export function runBehindPort(port: number, socketPath: string, program: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer({ allowHalfOpen: true }, (outer) => {
      const inner = connect({ path: socketPath, allowHalfOpen: true });
      outer.on("error", () => inner.destroy());
      inner.on("error", () => outer.destroy());
      outer.pipe(inner);
      inner.pipe(outer);
    });
    server.once("error", () => resolve(NOT_LISTENING));
    server.listen(port, "127.0.0.1", () => {
      const child = spawn(program, args, { stdio: "inherit" });
      child.once("error", () => resolve(NOT_STARTED));
      child.once("exit", (code, signal) => resolve(code ?? 128 + (signal === null ? 0 : constants.signals[signal])));
    });
  });
}

if (import.meta.main) {
  const [port, socketPath = "", program = "", ...args] = process.argv.slice(2);
  process.exit(await runBehindPort(Number(port), socketPath, program, args));
}
