import { execFileSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { vi } from "vitest";
import { ActivityLog } from "../src/activity-log.js";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import type { SecretInput } from "../src/commands/secret.js";
import { type Runner, runProcess } from "../src/exec.js";
import { resolvePaths } from "../src/paths.js";
import { SopsAgeStore } from "../src/secret-store/sops-age.js";
import { FakeSecretPrograms } from "./fake-secret-programs.js";
import { FakeClock, tempDir } from "./helpers.js";

/**
 * The worlds of the SOPS and age store, for its own tests and for the secret
 * store contract. `world` sets TMPDIR: a test file that uses it calls
 * `vi.unstubAllEnvs()` after each test. The store looks in no folder of this
 * machine but those a test names; `programFolders` are below the root.
 */

export type Platform = "darwin" | "linux";

/** A typed or piped standard input. */
export function stdinOf(text: string | undefined, tty = false): SecretInput & PassThrough & { raw: boolean[]; reads: number } {
  const stream = new PassThrough();
  const input = Object.assign(stream, { isTTY: tty, raw: [] as boolean[], reads: 0, setRawMode: (on: boolean) => void input.raw.push(on) });
  const read = stream.read.bind(stream);
  stream.read = (size?: number) => {
    input.reads += 1;
    return read(size) as unknown;
  };
  if (text !== undefined) stream.end(text);
  return input;
}

export async function world({ platform = "darwin" as Platform, home: homeName = "home", env = {} as Record<string, string>, run, tempRoots = [] as string[], programFolders: folders = [] as string[] }: { platform?: Platform; home?: string; env?: Record<string, string>; run?: Runner; tempRoots?: string[]; programFolders?: string[] } = {}) {
  const root = await tempDir();
  const home = join(root, homeName);
  const bin = join(root, "bin");
  const programFolders = folders.map((folder) => resolve(root, folder));
  await mkdir(join(home, "Library", "Keychains"), { recursive: true });
  await writeFile(join(home, "Library", "Keychains", "login.keychain-db"), "");
  await mkdir(join(root, "tmp"));
  vi.stubEnv("TMPDIR", join(root, "tmp"));
  const paths = resolvePaths({ KLYRO_CONFIG_DIR: join(root, "config"), KLYRO_STATE_DIR: join(root, "state") }, home);
  const fake = new FakeSecretPrograms();
  await fake.install(bin);
  const fullEnv = { PATH: bin, HOME: home, TMPDIR: join(root, "tmp"), ...env };
  const file = join(paths.configDir, "secrets.sops.json");
  let output = "";
  const program = (own: Partial<ProgramDeps>, stdin: SecretInput) => {
    const built = buildProgram({
      env: fullEnv,
      paths,
      run: run ?? fake.run,
      out: (text) => void (output += text),
      err: (text) => void (output += text),
      fail: () => {},
      interactive: async () => 0,
      atTerminal: () => true,
      secretMachine: { stdin, platform, home, tempRoots, programFolders },
      ...own,
    });
    const all = [built, ...built.commands, ...built.commands.flatMap((c) => c.commands)];
    for (const c of all) c.exitOverride().configureOutput({ writeOut: (t) => void (output += t), writeErr: (t) => void (output += t) });
    return built;
  };
  /** Runs one command: what it printed, and its error's message. */
  const klyro = async (argv: readonly string[], stdin: string | SecretInput = "", own: Partial<ProgramDeps> = {}) => {
    const before = output.length;
    const error = await program(own, typeof stdin === "string" ? stdinOf(stdin) : stdin)
      .parseAsync(["node", "klyro", "secret", ...argv])
      .then(() => undefined, (e: unknown) => (e as Error).message);
    if (error !== undefined) output += `klyro: ${error}\n`;
    return { out: output.slice(before), error };
  };
  const store = (own: { clock?: FakeClock } = {}) =>
    new SopsAgeStore({ configDir: paths.configDir, stateDir: paths.stateDir, env: fullEnv, run: run ?? fake.run, clock: own.clock ?? new FakeClock(), platform, home, writable: async () => [], tempRoots, programFolders });
  const config = () => readdir(paths.configDir).catch(() => []);
  const activity = async () => (await new ActivityLog({ stateDir: paths.stateDir, clock: new FakeClock() }).read(100)).reverse().map(({ action, subject, ok }) => [action, subject, ok]);
  /** Every file under the root, and all output, as one text. */
  const everything = async () => {
    const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
    return [output, ...(await Promise.all(files.map(async (f) => `${f.name}\n${await readFile(join(f.parentPath, f.name), "utf8")}`)))].join("\n");
  };
  return { root, home, bin, paths, file, fake, klyro, store, config, activity, everything, printed: () => output };
}

/** The real tools' folders, or why the tests that need them are skipped. */
export const REAL = ((): { readonly path?: string; readonly why: string } => {
  try {
    const found = ["sops", "age-keygen"].map((name) => execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim());
    return { path: [...new Set(found.map(dirname))].join(delimiter), why: "" };
  } catch {
    return { why: " (skipped: sops or age-keygen is not installed)" };
  }
})();

/** The real tools, with a `secret-tool` that keeps one file per account in the folder `keys`. */
export async function realWorld(run: Runner = runProcess) {
  const root = await tempDir();
  const tool = join(root, "secret-tool");
  const keys = join(root, "keys");
  await mkdir(keys);
  // The account is the last word of every call.
  await writeFile(tool, `#!/bin/sh\nfor account; do :; done\nkey='${keys}'/"$account"\ncase "$1" in\n  store) cat > "$key" ;;\n  lookup) [ -f "$key" ] || exit 1; cat "$key" ;;\n  search) [ ! -f "$key" ] || echo found ;;\n  clear) rm -f "$key" ;;\nesac\n`);
  await chmod(tool, 0o755);
  return { ...(await world({ platform: "linux", run, env: { PATH: [root, REAL.path, "/usr/bin", "/bin"].join(delimiter) } })), keys };
}
