import { spawn, spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runSandboxed, sandboxHolds, type SandboxDeps, type SandboxPolicy } from "../src/platform/process-sandbox.js";
import type { Attempt } from "../src/platform/sandbox-check.js";
import { tempDir } from "./helpers.js";
import { cut, LIVE_VARIABLE, liveChoice, refusalOf } from "./live-sandbox.js";

/**
 * Real runs in the system's own sandbox. They are skipped only where a
 * sandbox started without Klyro's module fails too, as inside a worker's
 * sandbox. With `KLYRO_SANDBOX_LIVE=required` they fail there instead, so
 * that CI's job on Linux cannot pass without a sandbox.
 */

const MAC = process.platform === "darwin";
const [program, args] = MAC
  ? ["/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]] as const
  : ["bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]] as const;
const CHOICE = liveChoice(process.env[LIVE_VARIABLE], refusalOf(program, spawnSync(program, args, { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] })));
const TITLE = CHOICE.do === "skip" ? `in the system's sandbox (skipped: ${CHOICE.reason})` : "in the system's sandbox";

/** Every field; `sandboxHolds` looks only at which are there. */
const FULL: SandboxPolicy = { read: ["/a"], write: ["/b"], execute: [], service: { port: 1, socket: "/s" }, ownPort: 2 };

/** `sandboxHolds`, with a text of all that is known of the run, for the log of a test that fails. `detail` alone does not say why. */
async function held(policy: SandboxPolicy, deps: SandboxDeps = {}) {
  let ended = "no program ended";
  let stderr = "";
  const start = deps.spawn ?? spawn;
  const watched = ((command: string, given: readonly string[], options: object) => {
    const child = start(command, given, options);
    child.stderr?.on("data", (part: Buffer) => (stderr += part.toString("utf8")));
    child.once("exit", (code, signal) => (ended = `exit code ${code ?? signal}`));
    return child;
  }) as unknown as NonNullable<SandboxDeps["spawn"]>;
  const answer = await sandboxHolds(policy, { ...deps, spawn: watched });
  return { answer, log: `${JSON.stringify(answer)}; ${ended}; stderr: ${cut(stderr)}` };
}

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
const mounted = (given: string[], kind: string, beside: string) => given.toSpliced(given.indexOf("--remount-ro"), 0, kind, beside, beside);
/** A folder that `bwrap` mounts can be read too, so the file in it is closed first: the step that fails is then the write. */
const writableMount = loosened((given, beside) => {
  chmodSync(join(beside, "file"), 0);
  return mounted(given, "--bind", beside);
});

describe.skipIf(CHOICE.do === "skip")(TITLE, () => {
  beforeEach(() => {
    if (CHOICE.do === "fail") throw new Error(CHOICE.reason);
  });

  it.each<[string, SandboxPolicy]>([
    ["every field", FULL],
    ["only `read`", { read: ["/a"], write: [], execute: [] }],
  ])("holds a policy with %s", async (_name, policy) => {
    const { answer, log } = await held(policy);
    expect(answer, log).toEqual({ ok: true, detail: "Klyro's sandbox was verified" });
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
    expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "end\n" });
    expect(await readFile(join(write, "new"), "utf8")).toBe("in\n");
    expect(await readFile(join(read, "kept"), "utf8")).toBe("kept");
    await expect(readFile(join(read, "new"))).rejects.toThrow("ENOENT");
    await expect(readFile(join(read, "moved", "new"))).rejects.toThrow("ENOENT");
  });

  it.each<[string, SandboxDeps, RegExp]>([
    ["the folder of the file beside is readable", MAC ? rule((beside) => `(allow file-read* (subpath "${beside}"))`) : loosened((given, beside) => mounted(given, "--ro-bind", beside)), /reading a file beside/],
    ["that folder is writable", MAC ? rule((beside) => `(allow file-write* (subpath "${beside}"))`) : writableMount, /writing in a folder beside/],
    ["the network is open", MAC ? rule(() => "(allow network*)") : loosened((given) => given.flatMap((arg) => (arg === "--unshare-all" ? ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts"] : [arg]))), /reaching another port/],
    ...(MAC ? [["only port 443 outside is open", rule(() => '(allow network-outbound (remote ip "*:443"))'), /an address outside/] satisfies [string, SandboxDeps, RegExp]] : []),
  ])("does not hold when %s", async (_name, deps, detail) => {
    const { answer, log } = await held(FULL, deps);
    expect(answer, log).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
  });
});
