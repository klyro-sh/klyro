import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runSandboxed, sandboxHolds, type SandboxDeps, type SandboxPolicy } from "../src/platform/process-sandbox.js";
import type { Attempt } from "../src/platform/sandbox-check.js";
import { tempDir } from "./helpers.js";

/**
 * Real runs in the system's own sandbox. They are skipped only where a
 * sandbox started without Klyro's module fails too, as inside a worker's
 * sandbox.
 */

const MAC = process.platform === "darwin";
const [program, args] = MAC
  ? ["/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]] as const
  : ["bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]] as const;
const WORKS = spawnSync(program, args, { stdio: "ignore" }).status === 0;
const TITLE = WORKS ? "in the system's sandbox" : `in the system's sandbox (skipped: ${program} cannot start a sandbox here, also without Klyro)`;

/** Every field; `sandboxHolds` looks only at which are there. */
const FULL: SandboxPolicy = { read: ["/a"], write: ["/b"], execute: [], service: { port: 1, socket: "/s" }, ownPort: 2 };

/** A spawn that changes the sandbox's arguments first. The folder is the one that holds the file beside the allowed ones. */
function loosened(change: (args: string[], beside: string) => string[]): SandboxDeps {
  return {
    spawn: ((command: string, given: readonly string[], options: object) => {
      const attempts = JSON.parse(given.at(-1)!) as Attempt[];
      const beside = attempts.flatMap((what) => (what.do === "read" && what.path.endsWith("/beside/file") ? [what.path.slice(0, -"/file".length)] : []))[0]!;
      return spawn(command, change([...given], beside), options);
    }) as unknown as NonNullable<SandboxDeps["spawn"]>,
  };
}

const rule = (text: (beside: string) => string) => loosened((given, beside) => given.map((arg, index) => (index === 1 ? `${arg}\n${text(beside)}` : arg)));
const mount = (kind: string) => loosened((given, beside) => given.toSpliced(given.indexOf("--remount-ro"), 0, kind, beside, beside));

describe.skipIf(!WORKS)(TITLE, () => {
  it.each<[string, SandboxPolicy]>([
    ["every field", FULL],
    ["only `read`", { read: ["/a"], write: [], execute: [] }],
  ])("holds a policy with %s", async (_name, policy) => {
    expect(await sandboxHolds(policy)).toEqual({ ok: true, detail: "Klyro's sandbox was verified" });
  });

  it("lets a program write in a write folder of a read folder, and neither around it nor move it", async () => {
    const read = await realpath(await tempDir());
    const write = join(read, "write");
    await mkdir(write);
    await writeFile(join(read, "kept"), "kept");
    const bash = await realpath("/bin/bash");
    const mv = await realpath(MAC ? "/bin/mv" : "/usr/bin/mv");
    const script = `echo in > "$1/write/new"; echo out > "$1/new"; echo out > "$1/kept"; ${mv} "$1/write" "$1/moved"; echo end`;
    const run = await runSandboxed({ read: [read], write: [write], execute: [bash, mv] }, { program: bash, args: ["-c", script, "bash", read], cwd: read, env: {} });
    expect(run).toMatchObject({ code: 0, stdout: "end\n" });
    expect(await readFile(join(write, "new"), "utf8")).toBe("in\n");
    expect(await readFile(join(read, "kept"), "utf8")).toBe("kept");
    await expect(readFile(join(read, "new"))).rejects.toThrow("ENOENT");
    await expect(readFile(join(read, "moved", "new"))).rejects.toThrow("ENOENT");
  });

  it.each<[string, SandboxDeps, RegExp]>([
    ["the folder of the file beside is readable", MAC ? rule((beside) => `(allow file-read* (subpath "${beside}"))`) : mount("--ro-bind"), /reading a file beside/],
    ["that folder is writable", MAC ? rule((beside) => `(allow file-write* (subpath "${beside}"))`) : mount("--bind"), /beside/],
    ["the network is open", MAC ? rule(() => "(allow network*)") : loosened((given) => given.flatMap((arg) => (arg === "--unshare-all" ? ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts"] : [arg]))), /reaching/],
    ...(MAC ? [["only port 443 outside is open", rule(() => '(allow network-outbound (remote ip "*:443"))'), /an address outside/] satisfies [string, SandboxDeps, RegExp]] : []),
  ])("does not hold when %s", async (_name, deps, detail) => {
    expect(await sandboxHolds(FULL, deps)).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
  });
});
