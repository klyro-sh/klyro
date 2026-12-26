import { userInfo } from "node:os";
import type { Readable } from "node:stream";
import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import type { ContextDeps } from "../context.js";
import { refuseInSession, SECRET_OWNER_ONLY } from "../owner-only.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { createSecretStores, secretStoreFor } from "../secret-store/registry.js";
import { checkSecretName, MAX_SECRET_LENGTH, type SecretStore } from "../secret-store/store.js";

/** Where a value is typed or piped. */
export interface SecretInput extends Readable {
  readonly isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
}

/** The parts of this machine `klyro secret` uses; tests pass their own. */
export interface SecretMachine {
  readonly stdin: SecretInput;
  readonly platform: NodeJS.Platform;
  /** The account's real home folder, never `$HOME`. */
  readonly home: string;
  /** The temp folders a session can write; the system's when absent. */
  readonly tempRoots?: readonly string[];
}

export interface SecretIo {
  readonly out: (text: string) => void;
  /** Standard error, for the prompt. */
  readonly err: (text: string) => void;
  readonly machine?: SecretMachine;
}

const machineOfProcess = (): SecretMachine => ({ stdin: process.stdin, platform: process.platform, home: userInfo().homedir });

const STOPPED = "stopped; nothing was stored";

/**
 * `klyro secret`: the owner stores, lists and removes the values of the
 * secret store. A value is typed at a prompt or piped, never an argument. So
 * each command takes any words and options and refuses them itself:
 * commander's own errors repeat what was typed, which may be the value.
 */
export function registerSecretCommands(program: Command, deps: ContextDeps, io: SecretIo): void {
  const store = (machine: SecretMachine): SecretStore =>
    secretStoreFor(
      createSecretStores({
        configDir: deps.paths.configDir,
        stateDir: deps.paths.stateDir,
        env: deps.env,
        run: deps.run,
        clock: deps.clock ?? systemClock,
        platform: machine.platform,
        home: machine.home,
        tempRoots: machine.tempRoots,
        writable: async () => (await loadConfig(deps.paths.configFile)).config.sessions.sandbox.writable,
      }),
    );
  /** Registers an action that gets the words typed after the command, once no session runs it. */
  const act = (command: Command, action: (words: readonly string[], machine: SecretMachine) => Promise<void> | void) =>
    command
      .allowUnknownOption()
      .allowExcessArguments()
      .action(async () => {
        refuseInSession(deps.env, SECRET_OWNER_ONLY);
        await action(command.args, io.machine ?? machineOfProcess());
      });
  const onlyName = (words: readonly string[], usage: string): string => {
    const [name, ...rest] = words;
    if (name === undefined || rest.length > 0) throw new InvalidRequest(`use \`${usage}\`, with one name and nothing else; what was typed is not repeated here, since it may hold a value`);
    checkSecretName(name);
    return name;
  };

  const group = program.command("secret").description("Store, list and remove API keys, encrypted; no worker can use one yet");
  act(group, () => {
    throw new InvalidRequest("use `klyro secret set <name>`, `klyro secret list` or `klyro secret rm <name>`; what was typed is not repeated here, since it may hold a value");
  });

  act(
    group.command("set").argument("[name]").usage("<name>").description("Store a value under a name, typed at a prompt that does not show it, or read from standard input"),
    async (words, machine) => {
      const name = onlyName(words, "klyro secret set <name>");
      const value = machine.stdin.isTTY === true ? await typedValue(machine.stdin, io.err, name) : await pipedValue(machine.stdin);
      const { replaced } = await store(machine).write(name, value);
      io.out(replaced ? `Replaced the value of ${name}.\n` : `Stored ${name}.\n`);
    },
  );

  act(group.command("list").description("List the names of the stored secrets"), async (words, machine) => {
    if (words.length > 0) throw new InvalidRequest("use `klyro secret list`, with nothing after it");
    const names = await store(machine).list();
    io.out(names.length === 0 ? "No secrets are stored.\n" : names.map((name) => `${name}\n`).join(""));
  });

  act(group.command("rm").argument("[name]").usage("<name>").description("Remove a stored secret"), async (words, machine) => {
    const name = onlyName(words, "klyro secret rm <name>");
    if (!(await store(machine).delete(name))) throw new Refusal(`no secret is named ${name}; \`klyro secret list\` prints the names`);
    io.out(`Removed ${name}.\n`);
  });
}

/** Standard input without the one line end after the value. It reads little more than the longest value: a longer text is refused anyway. */
async function pipedValue(stdin: SecretInput): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin) {
    chunks.push(Buffer.from(chunk as Buffer | string));
    length += (chunk as Buffer | string).length;
    if (length > MAX_SECRET_LENGTH + 2) break;
  }
  // One character per byte, so a byte outside ASCII stays one the value's rule refuses.
  return Buffer.concat(chunks).toString("latin1").replace(/\r?\n$/, "");
}

/** Asks for the value in a terminal that shows nothing of it. Raw mode ends the echo, so the keys that edit or stop are handled here. */
function typedValue(stdin: SecretInput, write: (text: string) => void, name: string): Promise<string> {
  if (stdin.setRawMode === undefined) throw new Refusal("this terminal cannot hide what you type; pipe the value to standard input instead");
  // Before the prompt, so that nothing typed early shows.
  stdin.setRawMode(true);
  write(`Value of ${name} (not shown): `);
  return new Promise((resolve, reject) => {
    let typed = "";
    const end = (settle: () => void) => {
      stdin.off("data", onData).off("end", onEnd).off("error", onError);
      stdin.setRawMode?.(false);
      stdin.pause();
      write("\n");
      settle();
    };
    const onEnd = () => end(() => reject(new Refusal(STOPPED)));
    const onError = () => end(() => reject(new Refusal("the terminal could not be read; nothing was stored")));
    const onData = (chunk: Buffer | string) => {
      const text = Buffer.from(chunk as Buffer).toString("latin1");
      for (const [at, key] of [...text].entries()) {
        if (key === "\x03" || key === "\x04") return onEnd();
        if (key === "\r" || key === "\n") {
          // More after the line end is a pasted second line: kept, so that the value's rule refuses it.
          const rest = text.slice(at).replace(/^\r?\n$|^\r$/, "");
          return end(() => resolve(typed + rest));
        }
        if (key === "\x7f" || key === "\b") typed = typed.slice(0, -1);
        else if (key === "\x15") typed = "";
        else if (typed.length <= MAX_SECRET_LENGTH) typed += key;
      }
    };
    stdin.on("data", onData).on("end", onEnd).on("error", onError);
    stdin.resume();
  });
}
