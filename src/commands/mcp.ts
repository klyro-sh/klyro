import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { loadConfig, runtimeEntries } from "../config.js";
import { type ContextDeps, mcpServices } from "../context.js";
import { resolveRuntime } from "../runtimes/index.js";
import { createMcpServer, type McpWriteServices, runMcpServer } from "../mcp/server.js";
import { Refusal } from "../refusal.js";
import { addFriction } from "./extras.js";
import { addFinding } from "./findings.js";
import type { CommandIo } from "./tracks.js";

const SESSION_REFUSAL = "klyro mcp is for the owner's own MCP client; a Klyro session reads with the klyro CLI";

/** The session the MCP server's writes are recorded under: the owner's, as from their terminal or the page. */
const OWNER = "owner";

/**
 * The MCP server's writes, each the function its CLI command runs, recorded as
 * session `owner` with no ticket.
 */
export function mcpWriteServices(deps: ContextDeps): McpWriteServices {
  return {
    addFinding: (input) => addFinding(deps, input, OWNER),
    addFriction: (input) => addFriction(deps, input, OWNER),
  };
}

/** A path as a shell reads it: single-quoted when it holds anything but letters, digits and `/._-`. */
export function shellQuote(path: string): string {
  return /^[A-Za-z0-9/._-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** Where `klyro mcp` serves, and how it ends the process; tests pass streams and a fake exit. */
export interface McpStdio {
  readonly input: Readable;
  readonly output: Writable;
  readonly exit: (code: number) => void;
}

const processStdio = (): McpStdio => ({ input: process.stdin, output: process.stdout, exit: (code) => process.exit(code) });

/**
 * `klyro mcp`: the MCP server for the owner's own MCP client, over stdio. Its tools
 * read tracks, tickets and decisions, and write only findings and friction entries.
 */
export function registerMcpCommands(program: Command, deps: ContextDeps, io: CommandIo & { readonly stdio?: McpStdio }): void {
  program
    .command("mcp")
    .description("Serve Klyro's MCP server over stdio, for your own MCP client: reads, plus findings and friction entries")
    .option("--install", "print the command that connects each configured AI runtime that is an MCP client to it; changes nothing")
    .action(async (options: { install?: boolean }) => {
      // A session already reads all of this with the CLI; an empty value counts as set.
      if (deps.env.KLYRO_ROLE !== undefined || deps.env.KLYRO_SESSION !== undefined) throw new Refusal(SESSION_REFUSAL);
      if (options.install === true) {
        const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
        const { config } = await loadConfig(deps.paths.configFile);
        const server = [process.execPath, bin, "mcp"];
        const lines = Object.keys(runtimeEntries(config))
          .sort()
          .flatMap((id) => {
            const argv = resolveRuntime(config, id).mcpAddArgv?.(server);
            return argv === undefined ? [] : [argv.map(shellQuote).join(" ")];
          });
        io.out([...new Set(lines)].map((line) => `${line}\n`).join(""));
        return;
      }
      // stdout is the protocol channel: nothing else is written to it.
      const stdio = io.stdio ?? processStdio();
      await runMcpServer(createMcpServer({ ...mcpServices(deps), ...mcpWriteServices(deps) }), stdio.input, stdio.output);
      // A read still pending past the grace wait holds a socket or a child process open; the server
      // is closed, so the process ends here, once what it wrote to stdout has gone out.
      await new Promise<void>((resolve) => stdio.output.write("", () => resolve()));
      stdio.exit(Number(process.exitCode ?? 0));
    });
}
