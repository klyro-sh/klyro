import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { type KlyroConfig, loadConfig, runtimeEntries } from "../config.js";
import { type ContextDeps, createInbox, mcpServices, serveRecordStore } from "../context.js";
import type { Decision } from "../decisions/model.js";
import { resolveRuntime } from "../runtimes/index.js";
import { createMcpServer, type McpWriteServices, runMcpServer } from "../mcp/server.js";
import { addFriction } from "./extras.js";
import { addFinding } from "./findings.js";
import { refuseInSession } from "../owner-only.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { serveOrigin } from "../remote/serve.js";
import type { CommandIo } from "./tracks.js";

const SESSION_REFUSAL = "klyro mcp is for the owner's own MCP client; a Klyro session reads with the klyro CLI";

/** The session the writes over stdio are recorded under: the owner's, as from their terminal or the page. */
const OWNER = "owner";

/**
 * The MCP server's writes, each the function its CLI command runs, recorded
 * under `session` with no ticket.
 */
export function mcpWriteServices(deps: ContextDeps, session = OWNER): McpWriteServices {
  return {
    addFinding: (input) => addFinding(deps, input, session),
    addFriction: (input) => addFriction(deps, input, session),
  };
}

/** `decision_withdraw`'s write: only a decision still without an answer, checked under the store's lock. */
export async function withdrawOpenDecision(deps: ContextDeps, id: string, reason: string): Promise<Decision> {
  const { inbox } = await createInbox(deps);
  return inbox.store.withdraw(id, reason, { answerAt: undefined, keepDeclined: true });
}

/** A path as a shell reads it: single-quoted when it holds anything but letters, digits and `/._-`. */
export function shellQuote(path: string): string {
  return /^[A-Za-z0-9/._-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** The line that adds the MCP server at `url`; the address stays bare, as nothing in one means anything to a shell. */
const httpLine = (argv: readonly string[]): string => argv.map((word) => (/^https:\/\/[A-Za-z0-9.:-]+\/mcp$/.test(word) ? word : shellQuote(word))).join(" ");

/** The address an MCP client on another device connects to, or a refusal that names what turns it on. */
async function remoteMcpUrl(deps: ContextDeps, config: KlyroConfig): Promise<string> {
  const record = await serveRecordStore(deps).read();
  const missing = [
    ...(config.identity.signIn ? [] : ["sign-in is off: turn it on with `klyro config set identity.signIn true`"]),
    ...(config.remote.enabled && config.remote.login !== null && record !== undefined ? [] : ["remote access is not set up: run `klyro remote setup`"]),
  ];
  if (record === undefined || missing.length > 0) {
    throw new Refusal(`an MCP client on another device cannot connect yet; ${missing.join("; ")}. A client on this machine uses the line \`klyro mcp --install\` prints`);
  }
  return `${serveOrigin(record.host, record.port)}/mcp`;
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
 * read tracks, tickets and decisions, write findings and friction entries, and withdraw
 * an open decision once the owner typed a code in the client's dialog.
 */
export function registerMcpCommands(program: Command, deps: ContextDeps, io: CommandIo & { readonly stdio?: McpStdio }): void {
  program
    .command("mcp")
    .description("Serve Klyro's MCP server over stdio, for your own MCP client: reads, findings, friction entries, and withdrawing a decision with a code you type")
    .option("--install", "print the command that connects each configured AI runtime that is an MCP client to it; changes nothing")
    .option("--http", "with --install: the command for a client on another device, over Tailscale")
    .action(async (options: { install?: boolean; http?: boolean }) => {
      // A session already reads all of this with the CLI.
      refuseInSession(deps.env, SESSION_REFUSAL);
      if (options.http === true && options.install !== true) throw new InvalidRequest("--http goes with --install: `klyro mcp --install --http`");
      if (options.install === true) {
        const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
        const { config } = await loadConfig(deps.paths.configFile);
        const server = [process.execPath, bin, "mcp"];
        const url = options.http === true ? await remoteMcpUrl(deps, config) : undefined;
        const lines = Object.keys(runtimeEntries(config))
          .sort()
          .flatMap((id) => {
            const runtime = resolveRuntime(config, id);
            const argv = url === undefined ? runtime.mcpAddArgv?.(server) : runtime.mcpAddHttpArgv?.(url);
            if (argv === undefined) return [];
            return [url === undefined ? argv.map(shellQuote).join(" ") : httpLine(argv)];
          });
        io.out([...new Set(lines)].map((line) => `${line}\n`).join(""));
        return;
      }
      // stdout is the protocol channel: nothing else is written to it.
      const stdio = io.stdio ?? processStdio();
      const server = createMcpServer({ ...mcpServices(deps), ...mcpWriteServices(deps) }, undefined, { withdraw: { write: (id, reason) => withdrawOpenDecision(deps, id, reason) } });
      await runMcpServer(server, stdio.input, stdio.output);
      // A read still pending past the grace wait holds a socket or a child process open; the server
      // is closed, so the process ends here, once what it wrote to stdout has gone out.
      await new Promise<void>((resolve) => stdio.output.write("", () => resolve()));
      stdio.exit(Number(process.exitCode ?? 0));
    });
}
