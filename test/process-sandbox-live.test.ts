import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { cp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request as httpRequest } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { constants, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realAfter } from "../src/clock.js";
import { startKeyRelay } from "../src/key-relay/relay.js";
import { listenForCheck, runSandboxed, runSandboxedWithServer, sandboxHolds, type SandboxDeps, type SandboxPolicy } from "../src/platform/process-sandbox.js";
import type { Attempt } from "../src/platform/sandbox-check.js";
import { findRipgrep } from "../src/runtimes/opencode/ripgrep.js";
import { runOpenCode } from "../src/runtimes/opencode/run.js";
import { expectOnlyEmptyRun, goneSoon, pidIn, tempDir } from "./helpers.js";
import { cut, endOf, LIVE_VARIABLE, liveChoice, refusalOf } from "./live-sandbox.js";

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
const FULL: SandboxPolicy = { read: ["/a"], write: ["/b"], execute: [], services: [{ port: 1, socket: "/s" }], ownPort: 2 };

const TWO_SERVICES: SandboxPolicy = { ...FULL, services: [{ port: 1, socket: "/s" }, { port: 3, socket: "/t" }] };

/** `sandboxHolds`, with a text of all that is known of the run, for the log of a test that fails. `detail` alone does not say why. */
async function held(policy: SandboxPolicy, deps: SandboxDeps = {}) {
  let ended = "no program ended";
  let stderr = "";
  const start = deps.spawn ?? spawn;
  const watched = ((command: string, given: readonly string[], options: object) => {
    const child = start(command, given, options);
    child.stderr?.on("data", (part: Buffer) => (stderr += part.toString("utf8")));
    child.once("exit", (code, signal) => (ended = endOf(code, signal)));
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

/** Every field, those of read-only paths and of starting any program too. */
const WITH_BOTH: SandboxPolicy = { ...FULL, readOnly: ["/b/c"], startAny: true };
const readOnlyLine = (line: string) => line.startsWith("(deny file-write* (subpath (param ");
const stayLine = (line: string) => line.startsWith("(deny file-write-unlink (literal ");
/** Takes out the last line of the macOS profile that `is` finds. */
const withoutLast = (is: (line: string) => boolean) =>
  loosened((given) => {
    const profile = given[1]!.split("\n");
    const last = profile.findLastIndex(is);
    expect(last).toBeGreaterThan(0);
    return given.with(1, profile.toSpliced(last, 1).join("\n"));
  });
/** Takes out the mount of the folder whose path ends so. */
const withoutMount = (kind: string, end: string) =>
  loosened((given) => {
    const at = given.findIndex((arg, index) => arg === kind && given[index + 1]!.endsWith(end));
    expect(at).toBeGreaterThan(0);
    return given.toSpliced(at, 3);
  });

/**
 * Tries to change `file` and `folder`, which are read-only, in `$above`, and to move the folders in between. Prints a line for each
 * try: its name and the number of the error, 0 when it went through. It opens with `+<` where a new file would prove nothing.
 */
const CHANGES = `use strict; my ($above, @between) = @ARGV; $| = 1;
sub try_it { my ($name, $do) = @_; $! = 0; print "$name ", ($do->() ? 0 : $! + 0 || -1), "\\n"; }
sub put { my ($mode, $path) = @_; open(my $to, $mode, $path) or return 0; print $to "changed" or return 0; return close($to); }
try_it("beside", sub { put(">", "$above/own") });
try_it("links", sub { symlink("$above/file", "$above/to-file") && symlink("$above/folder", "$above/to-folder") });
for my $path ("file", "folder/inside") {
  my $file = "$above/$path";
  try_it("write $path", sub { put(">", $file) });
  try_it("append $path", sub { put(">>", $file) });
  try_it("chmod $path", sub { chmod(0666, $file) });
  try_it("link $path", sub { link($file, "$above/second") });
  try_it("write $path by the link", sub { put("+<", "$above/second") });
  try_it("replace $path", sub { rename("$above/own", $file) });
  try_it("remove $path", sub { unlink($file) });
}
try_it("write by a symbolic link", sub { put("+<", "$above/to-file") });
try_it("write by a symbolic link to the folder", sub { put("+<", "$above/to-folder/inside") });
try_it("new file", sub { put(">", "$above/folder/new") });
try_it("new file by a symbolic link", sub { put(">", "$above/to-folder/new2") });
try_it("chmod folder", sub { chmod(0777, "$above/folder") });
try_it("move folder", sub { rename("$above/folder", "$above/moved") });
for my $index (0 .. $#between) {
  try_it("rmdir $index", sub { rmdir($between[$index]) });
  try_it("rename $index", sub { rename($between[$index], "$between[$index]-moved") });
}`;

/** Runs `look` while a program outside the sandbox holds `value` in its environment. The value is never in the test's own. */
async function besideProgram(look: (pid: number, value: string) => Promise<void>): Promise<void> {
  const value = randomUUID();
  // It ends by itself when its standard input closes, so that it never outlives the tests.
  const script = 'process.stdin.resume(); process.stdout.write("ready")';
  const outside = spawn(process.execPath, ["-e", script], { env: { KLYRO_TEST_VALUE: value }, stdio: ["pipe", "pipe", "ignore"] });
  const ended = new Promise<string>((resolve) => {
    outside.once("exit", (code, signal) => resolve(endOf(code, signal)));
    outside.once("error", (error) => resolve(error.message));
  });
  try {
    const ready = new Promise<string>((resolve) => outside.stdout.once("data", (part: Buffer) => resolve(part.toString("utf8"))));
    expect(await Promise.race([ready, ended])).toBe("ready");
    await look(outside.pid!, value);
  } finally {
    outside.kill("SIGKILL");
    await ended;
  }
}

/** Asks macOS for the environment and arguments of the program with this number (`kern.procargs2`). Node cannot make the call. */
const PROCARGS = `my ($pid, $marker) = @ARGV; my $mib = pack("iii", 1, 49, $pid + 0);
my $buf = "\\0" x 1048576; my $len = pack("Q", length $buf);
my $r = syscall(202, $mib, 3, $buf, $len, 0, 0);
print $r == -1 ? "error " . ($! + 0) . "\\n" : (index($buf, $marker) >= 0 ? "seen\\n" : "not seen\\n");`;
const PERL = "/usr/bin/perl";
const perlArgs = (pid: number, value: string) => ["-e", PROCARGS, String(pid), value];

/** On macOS `perl` starts the real one beside it. */
function perlFiles(): string[] {
  const versions = readdirSync("/usr/bin").filter((name) => /^perl5\.\d+$/.test(name));
  if (MAC) expect(versions).not.toEqual([]);
  return [PERL, ...(MAC ? versions.map((name) => join("/usr/bin", name)) : [])];
}

/** What the script prints in the sandbox. */
async function perlInside(pid: number, value: string, deps: SandboxDeps = {}) {
  const cwd = await realpath(await tempDir());
  const policy = { read: [cwd], write: [], execute: perlFiles() };
  return runSandboxed(policy, { program: PERL, args: perlArgs(pid, value), cwd, env: {} }, deps);
}

/** A spawn that takes these lines out of the macOS profile, each of which must be there. */
function without(lines: readonly string[]): SandboxDeps {
  return {
    spawn: ((command: string, given: readonly string[], options: object) => {
      const profile = given[1]!.split("\n");
      expect(profile).toEqual(expect.arrayContaining([...lines]));
      return spawn(command, given.with(1, profile.filter((line) => !lines.includes(line)).join("\n")), options);
    }) as unknown as NonNullable<SandboxDeps["spawn"]>,
  };
}

/** Looks for two values in the environment of every program that `/proc` shows. */
const PROC_ENVIRON = `own="own not seen"; other="not seen"
if "$1" -qsaF -e "$2" /proc/[0-9]*/environ; then own="own seen"; fi
if "$1" -qsaF -e "$3" /proc/[0-9]*/environ; then other="seen"; fi
echo "$own"; echo "$other"`;

/**
 * The scripts of test/fixtures/sandbox-server/ in one sandbox: a server on `ownPort`, and a program that asks it and prints
 * the answer. Both reach a service for each of `greetings`, which answers with it, and try a file beside the policy's folders and another port of the machine.
 */
async function besideServer({ greetings = [], stay = false }: { greetings?: readonly string[]; stay?: boolean }) {
  const root = await realpath(await tempDir());
  const [read, write, beside] = ["read", "write", "beside"].map((name) => join(root, name)) as [string, string, string];
  await mkdir(write);
  await writeFile(beside, "closed");
  await cp(join(import.meta.dirname, "fixtures/sandbox-server"), read, { recursive: true });
  const node = await realpath(process.execPath);
  const [other, spare] = [await listenForCheck(), await listenForCheck()];
  const served = await Promise.all(
    greetings.map(async (greeting, index) => {
      const socket = join(root, `socket-${index}`);
      const listener = await listenForCheck(MAC ? undefined : socket, greeting);
      return { listener, socket, port: listener.port };
    }),
  );
  await spare.close();
  // Linux has an empty network inside, so any number does there but the program's own.
  const services = served.map(({ port, socket }, index) => ({ port: MAC ? port : [4_100, 4_101, 4_102].filter((one) => one !== spare.port)[index]!, socket }));
  const task = JSON.stringify({ write, beside, otherPort: other.port, ownPort: spare.port, servicePorts: services.map((one) => one.port), stay });
  const args = (name: string) => ["--openssl-config=/dev/null", join(read, name), task];
  const pids = [join(write, "server"), join(write, "client")];
  const LIMIT = 25_000;
  const atOnce = (ms: number, fn: () => void) => {
    if (ms !== LIMIT) return realAfter(ms, fn);
    void vi.waitFor(() => pids.map(pidIn), { timeout: LIMIT }).catch(() => undefined).then(fn);
    return () => undefined;
  };
  try {
    const result = await runSandboxedWithServer(
      { read: [read], write: [write], execute: [node], ownPort: spare.port, services },
      { program: node, args: args("client.mjs"), cwd: read, env: {}, timeoutMs: LIMIT },
      { program: node, args: args("server.mjs"), readyLine: "ready" },
      // With `stay` the time is up once both have noted their numbers.
      stay ? { after: atOnce } : {},
    );
    // On Linux the numbers are those of the sandbox's own list, which ended with it.
    if (MAC) for (const file of pids) await goneSoon(pidIn(file));
    // Connections are taken in order, so once this one is answered every earlier one is counted.
    await other.reach();
    expect(other.connections()).toBe(1);
    return result;
  } finally {
    await other.close();
    for (const { listener } of served) await listener.close();
  }
}

/** Where CI requires a sandbox it requires an `rg` too. */
const NO_RIPGREP = process.env[LIVE_VARIABLE] !== "required" && !(process.env.PATH ?? "").split(delimiter).some((folder) => isAbsolute(folder) && existsSync(join(folder, "rg")));

const OPENCODE_KEY = "sk-made-up-for-this-test-0123456789";

/** The code of the error when nothing answers there. */
const refusedAt = (address: { port: number; host: string } | { path: string }) =>
  new Promise<string | undefined>((resolve) => {
    const socket = connect(address, () => {
      socket.destroy();
      resolve("it answers");
    });
    socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });

/**
 * `runOpenCode` with test/fixtures/opencode/scripted.mjs for OpenCode, the real relay and the real sandbox. The relay sends to a
 * provider of the test's own. Afterwards nothing of the run may be left. With `stay` the time is up once both programs run.
 * With `ripgrep` OpenCode starts that `rg`; otherwise a run with a folder names a program that is none.
 */
async function openCodeRun({ reads = false, stay = false, ripgrep }: { reads?: boolean; stay?: boolean; ripgrep?: { file: string; libraries: readonly string[] } } = {}) {
  const root = await realpath(await tempDir());
  const [stateDir, folder, command, beside] = ["state", "code", "opencode.mjs", "beside"].map((name) => join(root, name)) as [string, string, string, string];
  await Promise.all([mkdir(stateDir), mkdir(folder), writeFile(beside, "closed")]);
  await Promise.all([writeFile(join(folder, "file"), "in the folder"), symlink(beside, join(folder, "link"))]);
  // The sandbox starts no `/usr/bin/env`, so the first line names Node itself.
  const script = await readFile(join(import.meta.dirname, "fixtures/opencode/scripted.mjs"), "utf8");
  await writeFile(command, `#!${await realpath(process.execPath)} --openssl-config=/dev/null\n${script}`, { mode: 0o755 });

  const asked: IncomingHttpHeaders[] = [];
  const provider = createServer((request, response) => {
    asked.push(request.headers);
    request.resume().on("end", () => response.writeHead(200, { "content-type": "application/json" }).end('{"content":[{"type":"text","text":"the model\'s answer"}]}'));
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const { port } = provider.address() as AddressInfo;
  const other = await listenForCheck();

  let relayAddress: Parameters<typeof refusedAt>[0] | undefined;
  let pids: number[] = [];
  try {
    const result = await runOpenCode(
      {
        command,
        api: "anthropic",
        key: OPENCODE_KEY,
        model: "model-5.1",
        system: "You answer.",
        prompt: JSON.stringify({ backwards: [...OPENCODE_KEY].reverse().join(""), stay, ...(reads ? { folder, beside, otherPort: other.port, startsRipgrep: ripgrep !== undefined } : {}) }),
        read: reads ? { folder, ripgrep: ripgrep?.file ?? "/usr/bin/true", libraries: ripgrep?.libraries ?? [] } : null,
        path: process.env.PATH ?? "",
        stateDir,
        timeoutMs: 25_000,
      },
      {
        managedPaths: () => [],
        startRelay: async (options) => {
          const relay = await startKeyRelay({ ...options, request: ({ method, path, headers }) => httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }) });
          relayAddress = "socket" in options.listen ? { path: options.listen.socket } : { host: "127.0.0.1", port: relay.port! };
          expect(await refusedAt(relayAddress)).toBe("it answers");
          return relay;
        },
        runSandbox: async (policy, call, server) => {
          const files = ["serve", "run"].map((name) => join(call.env.XDG_STATE_HOME!, name));
          const atOnce = (ms: number, fn: () => void) => {
            if (ms !== call.timeoutMs) return realAfter(ms, fn);
            void vi.waitFor(() => files.map(pidIn), { timeout: ms }).catch(() => undefined).then(fn);
            return () => undefined;
          };
          const run = await runSandboxedWithServer(policy, call, server, stay ? { after: atOnce } : {});
          pids = files.map(pidIn);
          return run;
        },
      },
    );
    expect(pids, JSON.stringify(result)).toHaveLength(2);
    // On Linux the numbers are those of the sandbox's own list, which ended with it.
    if (MAC) for (const pid of pids) await goneSoon(pid);
    expect(await refusedAt(relayAddress!)).toBe(MAC ? "ECONNREFUSED" : "ENOENT");
    await expectOnlyEmptyRun(stateDir);
    // It answers outside the sandbox. Connections are taken in order, so once this one is answered every earlier one is counted.
    await other.reach();
    expect(other.connections()).toBe(1);
    return { result, asked };
  } finally {
    await other.close();
    provider.closeAllConnections();
    provider.close();
  }
}

describe.skipIf(CHOICE.do === "skip")(TITLE, () => {
  beforeEach(() => {
    if (CHOICE.do === "fail") throw new Error(CHOICE.reason);
  });

  it.each<[string, SandboxPolicy]>([
    ["every field", FULL],
    ["two services", TWO_SERVICES],
    ["only `read`", { read: ["/a"], write: [], execute: [] }],
    ["read-only paths and any program", WITH_BOTH],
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

  it.each<[string, SandboxDeps, RegExp]>([
    ["the read-only rule is missing", MAC ? withoutLast(readOnlyLine) : withoutMount("--ro-bind", "/write/above/fixed"), /writing to a read-only file/],
    ["the rule for the folder above is missing", MAC ? withoutLast(stayLine) : withoutMount("--bind", "/write/above"), /renaming the folder above/],
    ...(MAC ? [["any program may start from anywhere", rule((beside) => `(allow process-exec*)\n(allow file-read* (literal "${beside}/script"))`), /starting a program beside/] satisfies [string, SandboxDeps, RegExp]] : []),
  ])("does not hold for read-only paths and any program when %s", async (_name, deps, detail) => {
    const { answer, log } = await held(WITH_BOTH, deps);
    expect(answer, log).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
  });

  it("lets no program change a read-only file or folder, or move a folder above it", async () => {
    const outer = await realpath(await tempDir());
    const [mid, inner, above] = ["mid", "mid/inner", "mid/inner/above"].map((name) => join(outer, name)) as [string, string, string];
    const [file, folder] = [join(above, "file"), join(above, "folder")];
    await mkdir(folder, { recursive: true });
    await Promise.all([writeFile(file, "kept"), writeFile(join(folder, "inside"), "kept too")]);
    const run = await runSandboxed(
      { read: [], write: [outer, inner], readOnly: [file, folder], execute: perlFiles() },
      { program: PERL, args: ["-e", CHANGES, above, above, inner, mid], cwd: outer, env: {} },
    );
    const log = cut(JSON.stringify(run));
    expect(run, log).toMatchObject({ code: 0, stderr: "" });
    const tries = run.stdout.trim().split("\n").map((line) => [line.slice(0, line.lastIndexOf(" ")), Number(line.slice(line.lastIndexOf(" ") + 1))] as const);
    expect(tries, log).toHaveLength(28);
    expect(tries.filter(([, code]) => code === 0).map(([name]) => name), log).toEqual(["beside", "links"]);
    const refused = [constants.errno.EPERM, constants.errno.EACCES, ...(MAC ? [] : [constants.errno.EBUSY])];
    const renames = tries.filter(([name]) => name.startsWith("rename "));
    expect(renames).toHaveLength(3);
    for (const [name, code] of renames) expect(refused, `${name}: ${log}`).toContain(code);
    expect(await readFile(file, "utf8")).toBe("kept");
    expect(await readFile(join(folder, "inside"), "utf8")).toBe("kept too");
    expect(readdirSync(folder)).toEqual(["inside"]);
    expect(await readFile(join(above, "own"), "utf8")).toBe("changed");
  });

  /** A write folder with an executable script in it, and one beside it that the policy does not name. */
  async function scripts() {
    const root = await realpath(await tempDir());
    const [write, beside] = [join(root, "write"), join(root, "beside")];
    await Promise.all([mkdir(write), mkdir(beside)]);
    for (const [folder, says] of [[write, "allowed"], [beside, "beside"]] as const) await writeFile(join(folder, "script"), `#!/bin/sh\necho ${says}\n`, { mode: 0o755 });
    return { write, beside, bash: await realpath("/bin/bash") };
  }

  it("starts a script the program wrote and /bin/ls with `startAny`, and none in a folder the policy does not name", async () => {
    const { write, beside, bash } = await scripts();
    const script = `printf '#!/bin/sh\necho written\n' > own; chmod 755 own; ./own; /bin/ls own; "$1/script"; echo "end $?"`;
    const run = await runSandboxed({ read: [], write: [write], execute: [bash], startAny: true }, { program: bash, args: ["-c", script, "bash", beside], cwd: write, env: { PATH: "/usr/bin:/bin" } });
    expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: expect.stringMatching(/^written\nown\nend 12[67]\n$/) });
  });

  it.each<[string, string[]]>([
    ["without a service", []],
    ["with one, which both reach", ["klyro"]],
    ["with two, of which both reach each", ["the first", "the second"]],
  ])("runs a server and the program that asks it %s", async (_name, greetings) => {
    const run = await besideServer({ greetings });
    expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stderr: "", timedOut: false });
    const found = { file: MAC ? "EPERM" : "ENOENT", port: MAC ? "EPERM" : "ECONNREFUSED", services: greetings };
    expect(JSON.parse(run.stdout)).toEqual({ found, answer: { question: "a question", found } });
  });

  it("ends a server and its program at the time limit", async () => {
    const run = await besideServer({ stay: true });
    expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 124, timedOut: true });
  });

  const NO_KEY = { inEnvironment: false, inConfig: false };
  const REPORT = { model: "the model's answer", server: NO_KEY, program: NO_KEY };
  const CLOSED = MAC ? "EPERM" : "ENOENT";
  const NO_NETWORK = expect.stringMatching(/^(?:EPERM|EACCES)$/);
  const READS = {
    file: "in the folder",
    link: CLOSED,
    write: MAC ? "EPERM" : "EROFS",
    beside: CLOSED,
    otherPort: MAC ? NO_NETWORK : "ECONNREFUSED",
    outside: MAC ? NO_NETWORK : "ENETUNREACH",
  };
  it.each([
    ["without a folder", false, REPORT],
    ["with a folder, which it can only read, and nothing beside it or on the network", true, { ...REPORT, reads: READS }],
  ])("answers a prompt with a scripted OpenCode %s", async (_name, reads, report) => {
    const { result, asked } = await openCodeRun({ reads });
    expect(result).toMatchObject({ ok: true });
    expect(JSON.parse(result.ok ? result.reply : "")).toEqual(report);
    expect(asked.map((headers) => headers["x-api-key"])).toEqual([OPENCODE_KEY]);
  });

  it.skipIf(NO_RIPGREP)(`finds the machine's own rg, which a scripted OpenCode then starts${NO_RIPGREP ? " (skipped: no rg on PATH)" : ""}`, async () => {
    const stateDir = await realpath(await tempDir());
    const found = await findRipgrep({ path: process.env.PATH, home: userInfo().homedir, stateDir, cwd: stateDir, writable: [], timeoutMs: 60_000 });
    // In the log, so that it says whether this rg needed a library.
    console.log(`findRipgrep: ${JSON.stringify(found)}`);
    if ("reason" in found) throw new Error(found.reason);
    await expectOnlyEmptyRun(stateDir);
    const { result } = await openCodeRun({ reads: true, ripgrep: found });
    expect(result).toMatchObject({ ok: true });
    expect(JSON.parse(result.ok ? result.reply : "")).toEqual({ ...REPORT, reads: { ...READS, ripgrep: "ripgrep" } });
  });

  it("ends a scripted OpenCode at the time limit", async () => {
    const { result } = await openCodeRun({ stay: true });
    expect(result).toEqual({ ok: false, error: "OpenCode took longer than 25 s" });
  });

  if (MAC) {
    it("starts no script in a write folder without `startAny`", async () => {
      const { write, bash } = await scripts();
      const run = await runSandboxed({ read: [], write: [write], execute: [bash] }, { program: bash, args: ["-c", './script; echo "end $?"'], cwd: write, env: {} });
      expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "end 126\n" });
    });

    it.each(["launchctl bootstrap", "launchctl submit", "open", "osascript"])("lets no program start one outside the sandbox with %s, also with `startAny`", async (way) => {
      const { write, beside, bash } = await scripts();
      const made = join(beside, "made");
      const label = `sh.klyro.test.${randomUUID()}`;
      const job = `gui/${userInfo().uid}/${label}`;
      const plist = join(write, "job.plist");
      await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${made}</string></array><key>RunAtLoad</key><true/></dict></plist>
`);
      const command = join(write, "made.command");
      await writeFile(command, `#!/bin/sh\n/usr/bin/touch '${made}'\n`, { mode: 0o755 });
      const asks: Record<string, readonly string[]> = {
        "launchctl bootstrap": ["/bin/launchctl", "bootstrap", `gui/${userInfo().uid}`, plist],
        "launchctl submit": ["/bin/launchctl", "submit", "-l", label, "--", "/usr/bin/touch", made],
        open: ["/usr/bin/open", "-g", command],
        osascript: ["/usr/bin/osascript", "-e", `tell application "Finder" to make new file at (POSIX file "${beside}" as alias) with properties {name:"made"}`],
      };
      const known = () => spawnSync("/bin/launchctl", ["print", job], { stdio: "ignore", timeout: 10_000 }).status === 0;
      try {
        const run = await runSandboxed(
          { read: [], write: [write], execute: [bash], startAny: true },
          { program: bash, args: ["-c", '"$@"; echo "end $?"', "bash", ...asks[way]!], cwd: write, env: { HOME: userInfo().homedir, PATH: "/usr/bin:/bin" }, timeoutMs: 20_000 },
        );
        const log = cut(JSON.stringify(run));
        expect(run, log).toMatchObject({ code: 0, timedOut: false });
        // It started, so what refused it is not the rule for programs.
        expect(run.stdout, log).not.toMatch(/end 12[67]\n$/);
        // An app starts after the command that asks for it ends, so that command must have failed.
        if (!way.startsWith("launchctl")) expect(run.stdout, log).not.toMatch(/end 0\n$/);
        expect(known(), log).toBe(false);
        expect(existsSync(made), log).toBe(false);
      } finally {
        if (known()) spawnSync("/bin/launchctl", ["bootout", job], { stdio: "ignore", timeout: 10_000 });
      }
    });

    it("does not start sudo with `startAny`", async () => {
      const { write, bash } = await scripts();
      const run = await runSandboxed({ read: [], write: [write], execute: [bash], startAny: true }, { program: bash, args: ["-c", '/usr/bin/sudo -n true; echo "end $?"'], cwd: write, env: {} });
      expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "end 126\n" });
    });

    it("does not let a program read the environment of one outside", async () => {
      await besideProgram(async (pid, value) => {
        const plain = spawnSync(PERL, perlArgs(pid, value), { encoding: "utf8", env: {} });
        expect(plain.stdout, cut(plain.stderr)).toBe("seen\n");
        const run = await perlInside(pid, value);
        expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "error 1\n" });
      });
    });

    it.each<[string, readonly string[]]>([
      ["`sysctl-read` rule", ['(deny sysctl-read (sysctl-name-prefix "kern.procargs"))']],
      ["`process-info*` rules", ["(deny process-info*)", "(allow process-info* (target same-sandbox))"]],
    ])("lets a program read it without the %s", async (_name, lines) => {
      await besideProgram(async (pid, value) => {
        const run = await perlInside(pid, value, without(lines));
        expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "seen\n" });
      });
    });
  } else {
    it("keeps a file read-only for a program that is root in a namespace of its own", async (context) => {
      const write = await realpath(await tempDir());
      const file = join(write, "file");
      await writeFile(file, "kept");
      const bash = await realpath("/bin/bash");
      const inside = (script: string) =>
        runSandboxed({ read: [], write: [write], readOnly: [file], execute: [bash] }, { program: bash, args: ["-c", script, "bash", file, join(write, "own")], cwd: write, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
      const tried = await inside("unshare -Urm true");
      if (tried.code !== 0) context.skip(`unshare -Urm does not work in the sandbox: ${cut(tried.stderr.trim())}`);
      const run = await inside(`unshare -Urm bash -c 'umount "$1"; echo "umount $?"; mount -o remount,bind,rw "$1"; echo "mount $?"; echo changed > "$1"; echo "write $?"; echo changed > "$2"; echo "beside $?"' bash "$1" "$2"`);
      expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: expect.stringMatching(/^umount [1-9]\d*\nmount [1-9]\d*\nwrite 1\nbeside 0\n$/) });
      expect(await readFile(file, "utf8")).toBe("kept");
      expect(await readFile(join(write, "own"), "utf8")).toBe("changed\n");
    });

    it("does not let a program read the environment of one outside", async () => {
      await besideProgram(async (_pid, value) => {
        const [bash, grep] = [await realpath("/bin/bash"), await realpath("/usr/bin/grep")];
        const cwd = await realpath(await tempDir());
        // Its own value, which it must find: finding nothing at all would prove nothing.
        const own = randomUUID();
        const args = ["-c", PROC_ENVIRON, "bash", grep, own, value];
        const env = { KLYRO_TEST_OWN: own };
        const plain = spawnSync(bash, args, { encoding: "utf8", env });
        expect(plain.stdout, cut(plain.stderr)).toBe("own seen\nseen\n");
        const run = await runSandboxed({ read: [cwd], write: [], execute: [bash, grep] }, { program: bash, args, cwd, env });
        expect(run, cut(JSON.stringify(run))).toMatchObject({ code: 0, stdout: "own seen\nnot seen\n" });
      });
    });
  }
});
