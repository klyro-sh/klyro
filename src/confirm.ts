import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { TerminalInput } from "./no-echo.js";

/**
 * Asks a yes or no question at a terminal: true for `y` or `yes` alone, false
 * for any other answer. Resolves with undefined when the owner stopped with
 * Ctrl-C or Ctrl-D or the input ended, as `askWithoutEcho` does.
 */
export async function confirm(input: TerminalInput, write: (text: string) => void, question: string): Promise<boolean | undefined> {
  const output = new Writable({
    write: (chunk, _encoding, done) => {
      write(String(chunk));
      done();
    },
  });
  // As a terminal, readline gets Ctrl-C as a key; else it would end the process with a signal.
  const rl = createInterface({ input, output, terminal: true });
  try {
    const stopped = new Promise<undefined>((resolve) => {
      rl.on("SIGINT", () => rl.close());
      rl.on("close", () => resolve(undefined));
    });
    const asked = rl.question(question);
    // Closing may reject the pending question; `stopped` has answered by then.
    asked.catch(() => {});
    const answer = await Promise.race([asked, stopped]);
    if (answer === undefined) {
      write("\n");
      return undefined;
    }
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}
