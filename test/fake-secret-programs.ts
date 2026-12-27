import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner, RunOptions, RunResult } from "../src/exec.js";

/** In-memory `sops`, `age-keygen`, `security` and `secret-tool`, for the tests of the secret store. */

const PREFIX = ["AGE", "SECRET", "KEY", "1"].join("-");
/** The n-th made-up key pair. The key is put together here, so no scanner takes this file for a leak. */
export const fakePair = (n: number) => ({ key: PREFIX + "QPZRY9X8GF"[n % 10]!.repeat(58), recipient: `age1${"qpzry9x8gf"[n % 10]!.repeat(58)}` });

export interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
  readonly input: string | undefined;
  /** What was in the folder when the program started. */
  readonly found: readonly string[];
}

/** As `split_line` of Apple's security tool: a quote only starts a word, and a backslash makes the next character plain. */
export function splitSecurityLine(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (word === undefined) {
      if (/\s/.test(c)) continue;
      word = "";
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
    }
    if (c === "\\") word += line[++i] ?? "";
    else if (quote === "" ? /\s/.test(c) : c === quote) {
      words.push(word);
      word = undefined;
      quote = "";
    } else word += c;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** As google/shlex, which SOPS splits SOPS_AGE_KEY_CMD with. */
export function splitShlex(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (c === "\\") word = (word ?? "") + (text[++i] ?? "");
    else if (quote === '"') {
      if (c === '"') quote = "";
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (word !== undefined) words.push(word);
  return words;
}

const xor = (bytes: Buffer) => Buffer.from(bytes.map((b) => b ^ 0x5a));
const hide = (text: string) => `ENC[AES256_GCM,data:${xor(Buffer.from(text)).toString("hex")},iv:x,tag:x,type:str]`;
const show = (text: string) => xor(Buffer.from(/data:([0-9a-f]*)/.exec(text)![1]!, "hex")).toString();

export interface SopsText {
  values: Record<string, string>;
  sops: Record<string, unknown>;
}

export class FakeSecretPrograms {
  readonly calls: Call[] = [];
  /** The keychain: `<file or service> <account>` to key. */
  readonly entries = new Map<string, string>();
  made = 0;
  version = "3.10.2";
  /** An age from before post-quantum keys: it does not know `-pq`, and makes an X25519 key without it. */
  oldAge = false;
  /** An answer in place of a program's own; undefined lets it run. */
  answer: (name: string, args: readonly string[], input: string | undefined) => Partial<RunResult> | undefined = () => undefined;
  /** Changes what `sops encrypt` returns. */
  change: (text: SopsText) => void = () => {};
  /** Changes what `sops decrypt` returns for a file. */
  changePlain: (values: Record<string, string>, file: string) => void = () => {};
  /** Files `sops` leaves in its folder. */
  leaves: readonly string[] = [];

  /** Puts executable files with the programs' names in a folder. */
  async install(bin: string, names: readonly string[] = ["sops", "age-keygen", "secret-tool"]): Promise<void> {
    await mkdir(bin, { recursive: true });
    for (const name of names) {
      await writeFile(join(bin, name), "#!/bin/sh\nexit 1\n");
      await chmod(join(bin, name), 0o755);
    }
  }

  readonly run: Runner = async (program, args, options = {}) => {
    this.calls.push({ program, args: [...args], env: { ...options.env }, cwd: options.cwd, input: options.input, found: options.cwd === undefined || options.cwd === "/" ? [] : await readdir(options.cwd) });
    return this.start(program, args, options);
  };

  private async start(program: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
    const name = program.slice(program.lastIndexOf("/") + 1);
    const own = async (): Promise<Partial<RunResult>> => {
      if (name === "sops") return this.sops(args, options);
      if (name === "age-keygen") {
        if (this.oldAge && args.length > 0) return { code: 2, stderr: "flag provided but not defined: -pq\n" };
        // As age 1.4.0, which makes a post-quantum key unless told not to.
        if (!this.oldAge && args[0] !== "-pq=false") return { stdout: `# public key: age1pq1${"q".repeat(1950)}\n${PREFIX.replace(/1$/, "PQ-1")}${"Q".repeat(58)}\n` };
        const { key, recipient } = fakePair(this.made++);
        return { stdout: `# created: 2026-12-26T00:00:00Z\n# public key: ${recipient}\n${key}\n`, stderr: `Public key: ${recipient}\n` };
      }
      if (program === "/usr/bin/security") return this.security(args, options.input);
      if (name === "secret-tool") return this.secretTool(args, options.input);
      return { code: 127, stderr: `${program}: not found` };
    };
    const { code = 0, stdout = "", stderr = "" } = this.answer(name, args, options.input) ?? (await own());
    return { code, stdout, stderr };
  }

  private security(args: readonly string[], input: string | undefined): Partial<RunResult> {
    const option = (words: readonly string[], flag: string) => words[words.indexOf(flag) + 1]!;
    if (args[0] === "-i") {
      const words = splitSecurityLine(input!);
      if (words[0] !== "add-generic-password") return {};
      this.entries.set(`${words.at(-1)} ${option(words, "-s")} ${option(words, "-a")}`, option(words, "-w"));
      return {};
    }
    const id = `${args.at(-1)} ${option(args, "-s")} ${option(args, "-a")}`;
    const key = this.entries.get(id);
    if (key === undefined) return { code: 44, stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n" };
    if (args[0] === "delete-generic-password") this.entries.delete(id);
    return { stdout: `${key}\n` };
  }

  private secretTool(args: readonly string[], input: string | undefined): Partial<RunResult> {
    const id = args.slice(args.indexOf("service")).join(" ");
    const key = this.entries.get(id);
    switch (args[0]) {
      case "store":
        this.entries.set(id, input!);
        return {};
      case "lookup":
        // The runner's own text, as `runProcess` gives it for a program that fails and says nothing.
        return key === undefined ? { code: 1, stderr: `Command failed: secret-tool ${args.join(" ")}\n` } : { stdout: key };
      case "search":
        return key === undefined ? {} : { stdout: `[/1]\nsecret = ${key}\n` };
      default:
        this.entries.delete(id);
        return {};
    }
  }

  private async sops(args: readonly string[], options: RunOptions): Promise<Partial<RunResult>> {
    if (args.includes("--version")) return { stdout: `sops ${this.version}\n` };
    for (const file of this.leaves) await writeFile(join(options.cwd!, file), "left");
    const [flag, config, command] = args;
    if (flag !== "--config" || config !== "/dev/null") return { code: 1, stderr: "no --config" };
    if (command === "encrypt") {
      const { values } = JSON.parse(options.input!) as { values: Record<string, string> };
      const text: SopsText = {
        values: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, hide(value)])),
        sops: { age: [{ recipient: args[args.indexOf("--age") + 1], enc: "-----BEGIN AGE ENCRYPTED FILE-----" }], lastmodified: "2026-12-26T00:00:00Z", mac: hide("mac"), unencrypted_suffix: "_unencrypted", version: this.version },
      };
      this.change(text);
      return { stdout: JSON.stringify(text, null, "\t") };
    }
    const file = args.at(-1)!;
    const text = JSON.parse(await readFile(file, "utf8")) as { values: Record<string, string>; sops: { age: { recipient: string }[] } };
    const [program = "", ...words] = splitShlex(options.env!.SOPS_AGE_KEY_CMD!);
    const { stdout } = await this.start(program, words, {});
    const pair = [...Array(10).keys()].map(fakePair).find((p) => p.recipient === text.sops.age[0]!.recipient);
    if (pair?.key !== stdout.trim()) return { code: 128, stderr: "no identity matched any of the recipients" };
    const values = Object.fromEntries(Object.entries(text.values).map(([name, value]) => [name, show(value)]));
    this.changePlain(values, file);
    return { stdout: JSON.stringify({ values }) };
  }
}
