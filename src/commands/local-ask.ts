import type { Command } from "commander";
import { loadConfig, runtimeEntries } from "../config.js";
import type { ContextDeps } from "../context.js";
import { Refusal } from "../refusal.js";
import { resolveRuntime } from "../runtimes/index.js";

/** Readiness and inference together. */
const LOCAL_ASK_TIMEOUT_MS = 5 * 60_000;

export interface LocalAskIo {
  readonly out: (text: string) => void;
  readonly stdin: () => Promise<string>;
}

/** `klyro local-ask <runtime>`: one prompt from standard input to a `local-pi` runtime, answered as JSON (SPEC "AI runtime", Local Pi). */
export function registerLocalAskCommand(program: Command, deps: ContextDeps, io: LocalAskIo): void {
  program
    .command("local-ask <runtime>")
    .description("Send one prompt from stdin to a configured local Pi model and report token usage")
    .action(async (id: string) => {
      const { config } = await loadConfig(deps.paths.configFile);
      const local = Object.entries(runtimeEntries(config)).flatMap(([name, entry]) => (entry.kind === "local-pi" ? [name] : []));
      const runtime = local.includes(id) ? resolveRuntime(config, id, { clock: deps.clock, request: deps.localFetch, stateDir: deps.paths.stateDir }) : undefined;
      if (runtime?.kind !== "local-pi") {
        throw new Refusal(`${JSON.stringify(id)} is not a local-pi runtime; ${local.length === 0 ? "none is configured under runtimes" : `configured: ${local.join(", ")}`}`);
      }
      const env = Object.fromEntries(Object.entries(deps.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const result = await runtime.ask(deps.run, { prompt: await io.stdin(), model: null, env, timeoutMs: LOCAL_ASK_TIMEOUT_MS });
      if (!result.ok) throw new Refusal(result.error);
      // `usage` says it in Pi's own counts.
      const { spent: _spent, ...printed } = result;
      io.out(`${JSON.stringify(printed)}\n`);
    });
}
