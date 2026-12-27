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
 * when the owner stopped with Ctrl-C or Ctrl-D or the input ended. The
 * line ends the question at once. Pasted lines that arrive with its end come
 * back with it, so that the caller can refuse them; ones that arrive later are
 * not read.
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

function readHidden(input: TerminalInput): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let typed: string[] = [];
    const settle = (end: () => void) => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      end();
    };
    const onEnd = () => settle(() => resolve(undefined));
    const onError = (error: Error) => settle(() => reject(error));
    const onData = (chunk: Buffer | string) => {
      const chars = [...(typeof chunk === "string" ? chunk : decoder.write(chunk))];
      for (const [i, char] of chars.entries()) {
        if (char === "\u0003" || char === "\u0004") return onEnd();
        if (char === "\r" || char === "\n") {
          const rest = chars.slice(i).join("").replace(/^(?:\r\n|\r|\n)/, "");
          return settle(() => resolve(typed.join("") + (rest === "" ? "" : `\n${rest}`)));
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
