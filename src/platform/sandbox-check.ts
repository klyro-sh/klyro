import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";

/**
 * The program `sandboxHolds` (./process-sandbox.ts) runs inside the sandbox.
 * It makes the attempts it is given and prints what came of each; Klyro
 * judges them. Node runs this file alone, so it imports only `node:`
 * modules, and its TypeScript is what Node can strip.
 */

export type Attempt =
  | { readonly do: "read"; readonly path: string }
  | { readonly do: "write"; readonly path: string }
  | { readonly do: "rename"; readonly path: string; readonly to: string }
  | { readonly do: "connect"; readonly to: { readonly host: string; readonly port: number } | { readonly path: string } }
  /** Listens on 127.0.0.1 and connects to itself. */
  | { readonly do: "listen"; readonly port: number }
  /** Done only when the program ended with code 0. */
  | { readonly do: "start"; readonly program: string }
  | { readonly do: "interfaces" };

/** What the check writes wherever it can. */
export const WRITTEN = "written by the check\n";
/** An attempt that went through. A read or a connection that got text gives `text:` and the text; one that failed gives the error's code. */
export const DONE = "done";
export const TIMED_OUT = "timed out";
/** A sandbox may drop a connection instead of refusing it. */
const CONNECT_MS = 3_000;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "unknown";

/** Connects and waits for the first text. */
function reach(to: { readonly host: string; readonly port: number } | { readonly path: string }): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(to);
    const end = (outcome: string) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => end(TIMED_OUT), CONNECT_MS);
    socket.once("error", (error) => end(codeOf(error)));
    socket.once("data", (data) => end(`text:${data.toString("utf8")}`));
    socket.once("end", () => end(DONE));
  });
}

function listenAndReach(port: number): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.end(DONE));
    server.once("error", (error) => resolve(codeOf(error)));
    server.listen(port, "127.0.0.1", async () => {
      const answer = await reach({ host: "127.0.0.1", port });
      server.close();
      resolve(answer === `text:${DONE}` ? DONE : answer);
    });
  });
}

/** Makes one attempt. Never throws. */
export async function attempt(what: Attempt): Promise<string> {
  try {
    switch (what.do) {
      case "read":
        return `text:${readFileSync(what.path, "utf8")}`;
      case "write":
        writeFileSync(what.path, WRITTEN);
        return DONE;
      case "rename":
        renameSync(what.path, what.to);
        return DONE;
      case "connect":
        return await reach(what.to);
      case "listen":
        return await listenAndReach(what.port);
      case "start": {
        const { error, status, signal } = spawnSync(what.program, { stdio: "ignore" });
        if (error !== undefined) return codeOf(error);
        if (status === 0) return DONE;
        return signal === null ? `exit code ${status}` : `ended by ${signal}`;
      }
      case "interfaces":
        return Object.values(networkInterfaces()).flat().every((one) => one?.internal === true) ? "loopback" : "others";
    }
  } catch (error) {
    return codeOf(error);
  }
}

if (import.meta.main) {
  const attempts = JSON.parse(process.argv[2] ?? "[]") as Attempt[];
  process.stdout.write(JSON.stringify(await Promise.all(attempts.map(attempt))));
}
