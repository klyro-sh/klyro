import { StringDecoder } from "node:string_decoder";

/** The parts of a terminal's input the prompt uses; `process.stdin` is one while it is a terminal. */
export interface TerminalInput extends NodeJS.ReadableStream {
  readonly isRaw?: boolean;
  setRawMode?(raw: boolean): unknown;
}

/**
 * Asks for one line at a terminal and shows nothing of what is typed. In raw
 * mode the terminal echoes nothing and sends Ctrl-C as a character, so it is
 * put back however the question ends. Resolves with the line, or undefined
 * when the owner stopped with Ctrl-C or Ctrl-D or the input ended.
 *
 * Input that already waits when the line ends comes back with it, so that the
 * caller can refuse a paste of several lines, and none of that is left for the
 * shell to run. Nothing waits for more: lines the terminal delivers only after
 * that are not caught, and go to the shell.
 */
export async function askWithoutEcho(input: TerminalInput, write: (text: string) => void, question: string): Promise<string | undefined> {
  if (input.setRawMode === undefined) throw new Error("this terminal cannot hide what is typed; pipe the value in instead");
  const wasRaw = input.isRaw === true;
  // Before the question shows, so nothing typed after it is echoed.
  input.setRawMode(true);
  try {
    write(question);
    return await readHidden(input);
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
    write("\n");
  }
}

/** Turns of the event loop with no input that end the drain. One is too few: its setImmediate runs before the next read. */
const QUIET_TURNS = 2;

function readHidden(input: TerminalInput): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let typed: string[] = [];
    /** What came after the line, its end included; undefined until the line has ended. */
    let after: string | undefined;
    let quiet = 0;
    const settle = (end: () => void) => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      end();
    };
    const finish = (tail: string) => {
      const rest = tail.replace(/^(?:\r\n|\r|\n)/, "");
      settle(() => resolve(typed.join("") + (rest === "" ? "" : `\n${rest}`)));
    };
    const drain = () => {
      if (++quiet < QUIET_TURNS) setImmediate(drain);
      else finish(after ?? "");
    };
    const onEnd = () => (after === undefined ? settle(() => resolve(undefined)) : finish(after));
    const onError = (error: Error) => settle(() => reject(error));
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (after !== undefined) {
        after += text;
        quiet = 0;
        return;
      }
      const chars = [...text];
      for (const [i, char] of chars.entries()) {
        if (char === "\u0003" || char === "\u0004") return onEnd();
        if (char === "\r" || char === "\n") {
          after = chars.slice(i).join("");
          setImmediate(drain);
          return;
        }
        if (char === "\u007f" || char === "\b") typed.pop();
        else if (char === "\u0015") typed = []; // Ctrl-U clears the line.
        else typed.push(char);
      }
    };
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
    input.resume();
  });
}
