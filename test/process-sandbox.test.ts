import { spawn as realSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, link, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runSandboxed, runSandboxedWithServer, sandboxHolds, type SandboxDeps, type SandboxedCall, type SandboxedServer, type SandboxListener, type SandboxPolicy } from "../src/platform/process-sandbox.js";
import { attempt, type Attempt, DONE, WRITTEN } from "../src/platform/sandbox-check.js";
import { goneSoon, pidIn, tempDir } from "./helpers.js";

type Spawn = NonNullable<SandboxDeps["spawn"]>;
interface Started {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: { readonly cwd: string; readonly env: Record<string, string>; readonly detached: boolean; readonly stdio: readonly string[] };
}
interface Ending {
  readonly code?: number;
  readonly signal?: NodeJS.Signals;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
}

/** A spawn that starts nothing, notes each call and ends as told; `never` ends only when its group is killed. */
function scripted(ending: (call: Started) => Ending | "never" | Promise<Ending | "never"> = () => ({})) {
  const calls: Started[] = [];
  const killed: number[] = [];
  const running = new Map<number, (end: Ending) => void>();
  const spawn = ((program: string, args: readonly string[], options: Started["options"]) => {
    const call = { program, args, options };
    calls.push(call);
    const pid = 4_000_000 + calls.length;
    const child = Object.assign(new EventEmitter(), { pid: pid as number | undefined, stdin: options.stdio[0] === "pipe" ? new PassThrough() : null, stdout: new PassThrough(), stderr: new PassThrough() });
    let finished = false;
    const finish = (end: Ending) => {
      if (finished) return;
      finished = true;
      if (end.error !== undefined) {
        child.pid = undefined;
        child.emit("error", Object.assign(new Error(`spawn ${end.error}`), { code: end.error }));
        return;
      }
      child.stdout.end(end.stdout ?? "");
      child.stderr.end(end.stderr ?? "");
      setImmediate(() => {
        child.emit("exit", end.signal === undefined ? (end.code ?? 0) : null, end.signal ?? null);
        child.emit("close");
      });
    };
    running.set(pid, finish);
    void Promise.resolve(ending(call)).then((end) => end !== "never" && setImmediate(() => finish(end)));
    return child;
  }) as unknown as Spawn;
  const kill = (pid: number) => {
    killed.push(pid);
    const finish = running.get(-pid);
    running.delete(-pid);
    finish?.({ signal: "SIGKILL" });
  };
  return { spawn, kill, calls, killed };
}

/** Folders as an owner has them, below one disposable folder; every path is a real one. */
async function world() {
  const root = await realpath(await tempDir());
  const at = (...parts: string[]) => join(root, ...parts);
  const home = at("home");
  const folders = ["home/.ssh", "home/project/out", "home/project/lib", "home/other", "home/config", "home/state", "bin", "tools"];
  for (const folder of folders) await mkdir(at(folder), { recursive: true });
  for (const file of ["home/.ssh/key", "home/project/a.txt", "home/project/out/tool", "tools/tool", "bin/bwrap", "plain"]) await writeFile(at(file), "x");
  await chmod(at("bin/bwrap"), 0o755);
  const deps = { home, stateDir: at("home/state"), configDir: at("home/config"), path: `relative:${at("tools")}:${at("bin")}` };
  const policy: SandboxPolicy = { read: [at("home/project")], write: [at("home/project/out")], execute: [at("tools/tool")] };
  const call: SandboxedCall = { program: at("tools/tool"), args: ["--flag", "value"], cwd: at("home/project"), env: { TOKEN: "hidden-value", LANG: "C" } };
  return { root, at, home, deps, policy, call };
}
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => {
  w = await world();
});

/** Runs the call with a scripted spawn and gives what it started. */
async function startedWith(platform: "darwin" | "linux", policy: SandboxPolicy, call: SandboxedCall = w.call): Promise<Started> {
  const fake = scripted();
  await runSandboxed(policy, call, { ...w.deps, ...fake, platform });
  expect(fake.calls).toHaveLength(1);
  return fake.calls[0]!;
}

/** Without the mounts of libraries Node loads on this machine, which differ between machines. */
function withoutLibraries(args: readonly string[]): string[] {
  const kept = [...args];
  for (let i = kept.length - 3; i >= 0; i -= 1) if (kept[i] === "--ro-bind" && /\.(so|dylib)\b/.test(kept[i + 1]!)) kept.splice(i, 3);
  return kept;
}

const SYSTEM_MOUNTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"].flatMap((path) => ["--ro-bind-try", path, path]);
const ETC_MOUNTS = ["ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "ssl", "passwd", "group", "nsswitch.conf", "localtime"].flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]);
const BASE = `(version 1)
(deny default)
(import "system.sb")
(deny mach-lookup (xpc-service-name-prefix ""))
(deny mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))
(deny file-read* file-write* (subpath "/System/Volumes/Data"))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny process-info*)
(allow process-info* (target same-sandbox))
(allow process-fork)
(allow signal (target same-sandbox))
(allow file-read-metadata)
(allow file-read* (subpath "/bin") (subpath "/usr/bin"))`;

describe("what it starts on macOS", () => {
  it("gives sandbox-exec the profile, each path as a parameter and the program", async () => {
    // The socket is not there: macOS does not look at it.
    const { program, args, options } = await startedWith("darwin", { ...w.policy, services: [{ port: 4100, socket: w.at("missing") }], ownPort: 4200 });
    expect(program).toBe("/usr/bin/sandbox-exec");
    const profile = `${BASE}
(allow file-read* (subpath (param "P0")))
(allow file-read* file-write* (subpath (param "P1")))
(deny file-write-unlink (literal (param "P1")))
(allow process-exec (literal (param "P2")))
(allow file-read* file-map-executable (literal (param "P2")))
(allow network-outbound (remote ip "localhost:4100"))
(allow network-outbound (remote ip "localhost:4200"))
(allow network-bind network-inbound (local ip "localhost:4200"))`;
    const paths = [w.at("home/project"), w.at("home/project/out"), w.at("tools/tool")];
    expect(args).toEqual(["-p", profile, ...paths.flatMap((path, index) => ["-D", `P${index}=${path}`]), w.at("tools/tool"), "--flag", "value"]);
    expect(options).toEqual({ cwd: w.at("home/project"), env: w.call.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  });

  it("gives a rule for each of two services, in the policy's order, then those of its own port", async () => {
    // macOS looks at neither socket, so one text for both is fine.
    const services = [{ port: 4300, socket: "/missing" }, { port: 4100, socket: "/missing" }];
    const { args } = await startedWith("darwin", { ...w.policy, services, ownPort: 4200 });
    const paths = [w.at("home/project"), w.at("home/project/out"), w.at("tools/tool")];
    expect(args).toEqual(["-p", `${BASE}
(allow file-read* (subpath (param "P0")))
(allow file-read* file-write* (subpath (param "P1")))
(deny file-write-unlink (literal (param "P1")))
(allow process-exec (literal (param "P2")))
(allow file-read* file-map-executable (literal (param "P2")))
(allow network-outbound (remote ip "localhost:4300"))
(allow network-outbound (remote ip "localhost:4100"))
(allow network-outbound (remote ip "localhost:4200"))
(allow network-bind network-inbound (local ip "localhost:4200"))`, ...paths.flatMap((path, index) => ["-D", `P${index}=${path}`]), w.at("tools/tool"), "--flag", "value"]);
  });

  it("names no port and no write rule for a policy with only `read`", async () => {
    const { args } = await startedWith("darwin", { read: [w.at("home/project/a.txt"), w.at("home/project/lib")], write: [], execute: w.policy.execute }, { ...w.call, cwd: w.at("home/project/lib") });
    expect(args[1]).toBe(`${BASE}
(allow file-read* (literal (param "P0")))
(allow file-read* (subpath (param "P1")))
(allow process-exec (literal (param "P2")))
(allow file-read* file-map-executable (literal (param "P2")))`);
  });
});

describe("what it starts on Linux", () => {
  it("mounts the system, then the policy's paths, shallow ones first, and closes the root last", async () => {
    const { program, args, options } = await startedWith("linux", w.policy);
    expect(program).toBe(w.at("bin/bwrap"));
    const [project, out, tool] = [w.at("home/project"), w.at("home/project/out"), w.at("tools/tool")];
    const own = [["--ro-bind", project], ["--ro-bind", tool], ["--bind", out]] as const;
    const depth = (path: string) => path.split("/").length;
    expect(args).toEqual([
      "--unshare-all", "--die-with-parent", "--new-session", "--chdir", project, "--proc", "/proc", "--dev", "/dev",
      ...SYSTEM_MOUNTS, ...ETC_MOUNTS,
      ...[...own].sort(([, a], [, b]) => depth(a) - depth(b)).flatMap(([kind, path]) => [kind, path, path]),
      "--remount-ro", "/", "--", tool, "--flag", "value",
    ]);
    expect(args.indexOf(out)).toBeGreaterThan(args.lastIndexOf(project));
    expect(options.env).toEqual(w.call.env);
  });

  it("starts Klyro's own program before the caller's when there is a service", async () => {
    const socket = await realSocket();
    const args = withoutLibraries((await startedWith("linux", { ...w.policy, services: [{ port: 4100, socket }], ownPort: 4200 })).args);
    const inner = await realpath(join(import.meta.dirname, "../src/platform/sandbox-inner.ts"));
    const node = await realpath(process.execPath);
    expect(args.slice(args.indexOf("--remount-ro"))).toEqual(["--remount-ro", "/", "--", node, "--openssl-config=/dev/null", inner, JSON.stringify([{ port: 4100, socket }]), w.call.program, "--flag", "value"]);
    for (const path of [socket, inner, node]) expect(args.join("\n")).toContain(`--ro-bind\n${path}\n${path}\n`);
  });

  it("mounts the socket of each of two services once, read-only, and names both by their real paths", async () => {
    const [first, second] = await realSockets();
    await symlink(second, w.at("link"));
    const args = withoutLibraries((await startedWith("linux", { ...w.policy, services: [{ port: 4300, socket: first }, { port: 4100, socket: w.at("link") }], ownPort: 4200 })).args);
    const [node, inner] = [await realpath(process.execPath), await realpath(join(import.meta.dirname, "../src/platform/sandbox-inner.ts"))];
    const services = `[{"port":4300,"socket":"${first}"},{"port":4100,"socket":"${second}"}]`;
    expect(args.slice(args.indexOf("--") + 1)).toEqual([node, "--openssl-config=/dev/null", inner, services, w.call.program, "--flag", "value"]);
    for (const socket of [first, second]) {
      expect(args.filter((arg) => arg === socket)).toHaveLength(2);
      expect(args[args.indexOf(socket) - 1]).toBe("--ro-bind");
      expect(args[args.indexOf(socket) + 1]).toBe(socket);
    }
  });

  it("leaves a name of its own out when a folder of the policy shows it", async () => {
    const { args } = await startedWith("linux", { ...w.policy, read: ["/etc", ...w.policy.read] });
    const etc = await realpath("/etc");
    expect(args.filter((arg) => arg === etc)).toHaveLength(2);
    if (etc === "/etc") expect(args.filter((arg) => arg.startsWith("/etc/"))).toEqual([]);
  });
});

/** A write folder in another, with a file and a folder two levels below the inner one. */
async function fixedWorld() {
  const outer = w.at("home/project/out");
  const [mid, inner, above] = [join(outer, "mid"), join(outer, "mid/inner"), join(outer, "mid/inner/above")];
  const [file, folder] = [join(above, "file"), join(above, "folder")];
  await mkdir(folder, { recursive: true });
  await writeFile(file, "x");
  return { outer, mid, inner, above, file, folder, policy: { ...w.policy, write: [outer, inner], readOnly: [file, folder] } satisfies SandboxPolicy };
}

describe("read-only paths and starting any program", () => {
  it("gives macOS a rule for each read-only path and each folder in between, after those that allow a write", async () => {
    const { outer, mid, inner, above, file, folder, policy } = await fixedWorld();
    const { args } = await startedWith("darwin", policy);
    const paths = [w.at("home/project"), outer, inner, file, folder, above, inner, mid, w.at("tools/tool")];
    expect(args).toEqual(["-p", `${BASE}
(allow file-read* (subpath (param "P0")))
(allow file-read* file-write* (subpath (param "P1")))
(allow file-read* file-write* (subpath (param "P2")))
(deny file-write-unlink (literal (param "P1")))
(deny file-write-unlink (literal (param "P2")))
(deny file-write* (subpath (param "P3")))
(deny file-write* (subpath (param "P4")))
(deny file-write-unlink (literal (param "P5")))
(deny file-write-unlink (literal (param "P6")))
(deny file-write-unlink (literal (param "P7")))
(allow process-exec (literal (param "P8")))
(allow file-read* file-map-executable (literal (param "P8")))`, ...paths.flatMap((path, index) => ["-D", `P${index}=${path}`]), w.at("tools/tool"), "--flag", "value"]);
  });

  it("mounts each folder in between and each read-only path over itself on Linux, below what holds it", async () => {
    const { outer, mid, inner, above, file, folder, policy } = await fixedWorld();
    const { args } = await startedWith("linux", policy);
    const [project, tool] = [w.at("home/project"), w.at("tools/tool")];
    const own = [["--ro-bind", project], ["--ro-bind", tool], ["--bind", outer], ["--bind", mid], ["--bind", inner], ["--bind", above], ["--ro-bind", file], ["--ro-bind", folder]] as const;
    const depth = (path: string) => path.split("/").length;
    expect(args).toEqual([
      "--unshare-all", "--die-with-parent", "--new-session", "--chdir", project, "--proc", "/proc", "--dev", "/dev",
      ...SYSTEM_MOUNTS, ...ETC_MOUNTS,
      ...[...own].sort(([, a], [, b]) => depth(a) - depth(b)).flatMap(([kind, path]) => [kind, path, path]),
      "--remount-ro", "/", "--", tool, "--flag", "value",
    ]);
  });

  it("lets macOS start what is in the system's program folders and the policy's entries with `startAny`", async () => {
    const { args } = await startedWith("darwin", { ...w.policy, read: [w.at("home/project/a.txt"), w.at("home/project/lib")], startAny: true }, { ...w.call, cwd: w.at("home/project/lib") });
    const paths = [w.at("home/project/a.txt"), w.at("home/project/lib"), w.at("home/project/out"), w.at("tools/tool")];
    expect(args).toEqual(["-p", `${BASE}
(allow file-read* (literal (param "P0")))
(allow file-read* (subpath (param "P1")))
(allow file-read* file-write* (subpath (param "P2")))
(deny file-write-unlink (literal (param "P2")))
(allow file-read* (subpath "/sbin") (subpath "/usr/sbin") (subpath "/usr/libexec"))
(allow process-exec file-map-executable (subpath "/bin") (subpath "/usr/bin") (subpath "/sbin") (subpath "/usr/sbin") (subpath "/usr/libexec") (literal (param "P0")) (subpath (param "P1")) (subpath (param "P2")))
(allow process-exec (literal (param "P3")))
(allow file-read* file-map-executable (literal (param "P3")))`, ...paths.flatMap((path, index) => ["-D", `P${index}=${path}`]), w.at("tools/tool"), "--flag", "value"]);
  });

  it("changes nothing on Linux with `startAny`", async () => {
    expect((await startedWith("linux", { ...w.policy, startAny: true })).args).toEqual((await startedWith("linux", w.policy)).args);
  });
});

/** A Unix socket the machine has anyway: this file binds nothing. */
const realSocket = async () => (await realSockets())[0];

/** Two different ones. */
async function realSockets(): Promise<[string, string]> {
  const known = ["/var/run/mDNSResponder", "/var/run/syslog", "/var/run/usbmuxd", "/run/systemd/journal/socket", "/run/systemd/journal/stdout", "/run/systemd/notify", "/run/dbus/system_bus_socket"];
  const there = known.filter((path) => statSync(path, { throwIfNoEntry: false })?.isSocket());
  const [first, second] = new Set(await Promise.all(there.map((path) => realpath(path))));
  if (first === undefined || second === undefined) throw new Error("This test needs a machine with two of these Unix sockets: " + known.join(", "));
  return [first, second];
}

describe.each(["darwin", "linux"] as const)("on %s", (platform) => {
  it("starts the same for an empty list of services as for none", async () => {
    expect(await startedWith(platform, { ...w.policy, services: [] })).toEqual(await startedWith(platform, w.policy));
  });

  it("keeps an odd path out of every text, and the environment out of the arguments", async () => {
    const odd = w.at("home", `a'b" (allow default) $HOME`);
    await mkdir(odd);
    const { args, options } = await startedWith(platform, { ...w.policy, read: [odd] }, { ...w.call, cwd: odd });
    const holding = args.filter((arg) => arg.includes("(allow default)"));
    expect(holding.length).toBeGreaterThan(0);
    for (const arg of holding) expect([odd, `P0=${odd}`]).toContain(arg);
    expect(options.env).toEqual(w.call.env);
    expect(args.join("\n")).not.toContain("hidden-value");
  });

  it("gives the sandbox the real path of a link", async () => {
    await symlink(w.at("home/other"), w.at("link"));
    const { args } = await startedWith(platform, { ...w.policy, read: [w.at("link")] }, { ...w.call, cwd: w.at("link") });
    expect(args.join("\n")).toContain(w.at("home/other"));
    expect(args.join("\n")).not.toContain(w.at("link"));
  });

  it("starts the same for `readOnly: []` and `startAny: false` as without them", async () => {
    expect(await startedWith(platform, { ...w.policy, readOnly: [], startAny: false })).toEqual(await startedWith(platform, w.policy));
  });

  it("drops a read-only path in another one, in either order, and one named twice", async () => {
    const out = w.at("home/project/out");
    await mkdir(join(out, "a/b/c"), { recursive: true });
    const [a, c] = [join(out, "a"), join(out, "a/b/c")];
    const alone = (await startedWith(platform, { ...w.policy, readOnly: [a] })).args;
    for (const readOnly of [[a, c], [c, a], [a, `${a}/`]]) expect((await startedWith(platform, { ...w.policy, readOnly })).args).toEqual(alone);
  });

  it("keeps a rule for each of two read-only paths that differ only in letter case, where the disk tells them apart", async () => {
    const paths = [w.at("home/project/out/Hooks"), w.at("home/project/out/hooks")];
    for (const path of paths) await mkdir(path, { recursive: true });
    const { args } = await startedWith(platform, { ...w.policy, readOnly: paths });
    // Where it does not, both are one folder with one name.
    for (const path of await Promise.all(paths.map((one) => realpath(one)))) expect(args.filter((arg) => arg.endsWith(path))).toHaveLength(platform === "darwin" ? 1 : 2);
  });

  it("takes a read-only path through a link above the write folder, and one to it", async () => {
    const out = w.at("home/project/out");
    await symlink(w.at("home/project"), w.at("link"));
    await symlink(out, w.at("direct"));
    const plain = (await startedWith(platform, { ...w.policy, readOnly: [join(out, "tool")] })).args;
    await symlink("home/other/../../direct", w.at("chain"));
    for (const path of [w.at("link/out/tool"), w.at("direct/tool"), w.at("chain/tool")]) expect((await startedWith(platform, { ...w.policy, readOnly: [path] })).args).toEqual(plain);
  });

  const inOut = (...parts: string[]) => w.at("home/project/out", ...parts);
  const badReadOnly: [string, () => Partial<SandboxPolicy> | Promise<Partial<SandboxPolicy>>, RegExp][] = [
    ["relative", () => ({ readOnly: ["out/tool"] }), /readOnly out\/tool is not an absolute path/],
    ["missing", () => ({ readOnly: [inOut("missing")] }), /readOnly .* does not exist/],
    ["with a line break", () => ({ readOnly: [inOut("a\nb")] }), /readOnly .* line break/],
    ["with a `..`", () => ({ readOnly: [`${inOut()}/../out/tool`] }), /readOnly .* holds a `\.\.`/],
    ["neither a file nor a folder", async () => ({ readOnly: [await realSocket()] }), /readOnly .* is neither a file nor a folder/],
    ["a link", async () => {
      await symlink(inOut("tool"), inOut("link"));
      return { readOnly: [inOut("link")] };
    }, /readOnly .* is a link or is reached through one/],
    ["a link with a slash at the end", async () => {
      await mkdir(inOut("folder"));
      await symlink(inOut("folder"), inOut("link"));
      return { readOnly: [`${inOut("link")}/`] };
    }, /readOnly .* is a link or is reached through one/],
    ["below a link in the write folder", async () => {
      await mkdir(inOut("folder/deep"), { recursive: true });
      await symlink(inOut("folder"), inOut("link"));
      return { readOnly: [inOut("link/deep")] };
    }, /readOnly .* is a link or is reached through one/],
    ["below a link in the write folder that leads to that folder", async () => {
      await symlink(inOut(), inOut("self"));
      return { readOnly: [inOut("self/tool")] };
    }, /readOnly .* is a link or is reached through one/],
    ["below a link in the write folder that leads above that folder", async () => {
      await symlink(w.at("home/project"), inOut("up"));
      return { readOnly: [inOut("up/out/tool")] };
    }, /readOnly .* is a link or is reached through one/],
    ["below a link in another write folder that leads to its own", async () => {
      await symlink(inOut(), w.at("home/other/link"));
      return { write: [inOut(), w.at("home/other")], readOnly: [w.at("home/other/link/tool")] };
    }, /readOnly .* is a link or is reached through one/],
    ["reached by a link outside that leads through one in another write folder", async () => {
      await symlink(inOut(), w.at("home/other/link"));
      // Relative, with a `..` of its own.
      await symlink("home/project/../other/link", w.at("chain"));
      return { write: [inOut(), w.at("home/other")], readOnly: [w.at("chain/tool")] };
    }, /readOnly .* is a link or is reached through one/],
    ["in the write folder by a link outside it", async () => {
      await mkdir(inOut("folder"));
      await writeFile(inOut("folder/file"), "x");
      await symlink(inOut("folder"), w.at("outside"));
      return { readOnly: [w.at("outside/file")] };
    }, /readOnly .* is a link or is reached through one/],
    ["a file with a second hard link", async () => {
      await link(inOut("tool"), inOut("second"));
      return { readOnly: [inOut("tool")] };
    }, /readOnly .* has a second hard link/],
    ["in no write folder", () => ({ readOnly: [w.at("home/project/a.txt")] }), /readOnly .* lies in no write folder/],
    ["given without any write folder", () => ({ write: [], readOnly: [inOut("tool")] }), /readOnly .* lies in no write folder/],
    ["a write folder", () => ({ readOnly: [inOut()] }), /readOnly .* is or holds a write folder/],
    ["a folder that holds a write folder", async () => {
      await mkdir(inOut("a/b"), { recursive: true });
      return { write: [inOut(), inOut("a/b")], readOnly: [inOut("a")] };
    }, /readOnly .* is or holds a write folder/],
    ["in a protected path", () => ({ write: [w.at("home/.ssh")], readOnly: [w.at("home/.ssh/key")] }), /protected path/],
    ["around a protected path", async () => {
      await mkdir(inOut("dotfiles/aws"), { recursive: true });
      await symlink(inOut("dotfiles/aws"), w.at("home/.aws"));
      return { readOnly: [inOut("dotfiles")] };
    }, /protected path/],
  ];
  it.each(badReadOnly)("throws and starts nothing for a read-only path that is %s", async (_name, change, message) => {
    const fake = scripted();
    await expect(runSandboxed({ ...w.policy, ...(await change()) }, w.call, { ...w.deps, ...fake, platform })).rejects.toThrow(message);
    expect(fake.calls).toEqual([]);
  });

  /** With sockets that pass every check. */
  const twoServices = async (...ports: [number, number]) => {
    const sockets = await realSockets();
    return ports.map((port, index) => ({ port, socket: sockets[index]! }));
  };
  const bad: [string, () => Partial<SandboxPolicy> | Promise<Partial<SandboxPolicy>>, RegExp][] = [
    ["a relative path", () => ({ read: ["project"] }), /read project is not an absolute path/],
    ["a path that does not exist", () => ({ read: [w.at("missing")] }), /read .* does not exist/],
    ["a path with a line break", () => ({ read: [`${w.root}/a\nb`] }), /read .* line break/],
    ["a link to a name with a line break", async () => {
      await mkdir(w.at("a\nb"));
      await symlink(w.at("a\nb"), w.at("fine"));
      return { read: [w.at("fine")] };
    }, /read .* line break/],
    ["the root", () => ({ read: ["/"] }), /read \/ is or holds the home folder/],
    ["the home folder", () => ({ write: [w.home], read: [] }), /write .* is or holds the home folder/],
    ["a folder above the home folder", () => ({ read: [w.root] }), /is or holds the home folder/],
    ["a folder that holds ~/.ssh by a link", async () => {
      // The folder holds what ~/.aws leads to.
      await mkdir(w.at("dotfiles/aws"), { recursive: true });
      await symlink(w.at("dotfiles/aws"), w.at("home/.aws"));
      return { read: [w.at("dotfiles")] };
    }, /protected path/],
    ["~/.ssh itself", () => ({ read: [w.at("home/.ssh")] }), /protected path/],
    ["Klyro's config folder", () => ({ read: [w.at("home/config")] }), /protected path/],
    ["a folder that holds Klyro's secrets", () => ({ read: [w.at("home/state")] }), /protected path/],
    ["a link to ~/.ssh", async () => {
      await symlink(w.at("home/.ssh"), w.at("innocent"));
      return { read: [w.at("innocent")] };
    }, /protected path/],
    ["a folder in execute", () => ({ execute: [w.at("tools")] }), /execute .* is not a file/],
    ["a file in write", () => ({ write: [w.at("plain")] }), /write .* is not a folder/],
    ["a program in a write folder", () => ({ execute: [w.at("home/project/out/tool")] }), /could replace it/],
    ["a program in a write folder, with `startAny`", () => ({ execute: [w.at("home/project/out/tool")], startAny: true }), /could replace it/],
    ["a program in a protected path", () => ({ execute: [w.at("home/.ssh/key")] }), /protected path/],
    ["a write folder with Klyro's program files", async () => ({ write: [await realpath(join(import.meta.dirname, ".."))] }), /program files of Klyro/],
    ["a write folder in Klyro's program files", async () => ({ write: [await realpath(join(import.meta.dirname, "../src"))] }), /program files of Klyro/],
    ["a write folder with Klyro's Node", async () => ({ write: [dirname(await realpath(process.execPath))] }), /program files of Klyro or its Node/],
    ["a read path that is a write folder", () => ({ read: w.policy.write }), /is or lies in a write folder/],
    ["a read path in a write folder", () => ({ read: [w.at("home/project/out/tool")] }), /is or lies in a write folder/],
    ["port 0", () => ({ ownPort: 0 }), /ownPort is not a whole number/],
    ["port 65536", () => ({ ownPort: 65_536 }), /ownPort is not a whole number/],
    ["port 1.5", () => ({ services: [{ port: 1.5, socket: w.at("plain") }] }), /service port is not a whole number/],
    ["a second service with port 0", async () => ({ services: await twoServices(80, 0) }), /service port is not a whole number/],
    ["a second service with port 1.5", async () => ({ services: await twoServices(80, 1.5) }), /service port is not a whole number/],
    ["a service with the port of ownPort", () => ({ ownPort: 80, services: [{ port: 80, socket: w.at("plain") }] }), /^The sandbox's ports are not all different$/],
    ["two services with one port", async () => ({ services: await twoServices(80, 80) }), /^The sandbox's ports are not all different$/],
    ["a second service with the port of ownPort", async () => ({ ownPort: 81, services: await twoServices(80, 81) }), /^The sandbox's ports are not all different$/],
    ["a program that is not in execute", () => ({ execute: [w.at("plain")] }), /program .* is not in execute/],
    ["a cwd outside read and write", () => ({ read: [w.at("home/other")], write: [] }), /cwd .* is not inside/],
  ];
  it.each(bad)("throws and starts nothing for %s", async (_name, change, message) => {
    const fake = scripted();
    await expect(runSandboxed({ ...w.policy, ...(await change()) }, w.call, { ...w.deps, ...fake, platform })).rejects.toThrow(message);
    expect(fake.calls).toEqual([]);
  });
});

it.each([
  ["linux", "a socket that is a plain file", () => ({ services: [{ port: 80, socket: w.at("plain") }] }), /is not a Unix socket/],
  ["linux", "a socket in a protected path", () => ({ services: [{ port: 80, socket: w.at("home/.ssh/key") }] }), /protected path/],
  ["linux", "a second service whose socket is a plain file", async () => ({ services: [{ port: 80, socket: await realSocket() }, { port: 81, socket: w.at("plain") }] }), /service socket .* is not a Unix socket/],
  ["linux", "a second service whose socket lies in a protected path", async () => ({ services: [{ port: 80, socket: await realSocket() }, { port: 81, socket: w.at("home/.ssh/key") }] }), /service socket .* protected path/],
  ["linux", "two services with one socket, the second by a link", async () => {
    await symlink(await realSocket(), w.at("link"));
    return { services: [{ port: 80, socket: await realSocket() }, { port: 81, socket: w.at("link") }] };
  }, /service socket .* is the socket of two services/],
  ["linux", "a folder of the machine's processes", () => ({ read: ["/dev"] }), /lies in \/proc or \/dev/],
  ["darwin", "the data volume", () => ({ read: ["/dev"] }), undefined],
  ["win32", "another system", () => ({}), /no sandbox for win32/],
] as const)("on %s: %s", async (platform, _name, change, message) => {
  const fake = scripted();
  const run = runSandboxed({ ...w.policy, ...(await change()), ...(message === undefined ? { read: ["/System/Volumes/Data"] } : {}) }, w.call, { ...w.deps, ...fake, platform });
  await expect(run).rejects.toThrow(message ?? /data volume|does not exist/);
  expect(fake.calls).toEqual([]);
});

it.each([
  ["linux", "LD_PRELOAD"],
  ["darwin", "DYLD_INSERT_LIBRARIES"],
] as const)("on %s refuses %s in the environment, and never shows its value", async (platform, name) => {
  const fake = scripted();
  const run = runSandboxed(w.policy, { ...w.call, env: { ...w.call.env, [name]: "hidden-value" } }, { ...w.deps, ...fake, platform });
  await expect(run).rejects.toThrow(new Error(`The sandbox's env may not set ${name}`));
  expect(fake.calls).toEqual([]);
});

it("throws for a bwrap that the program could replace, and gives 127 without one", async () => {
  const fake = scripted();
  const deps = { ...w.deps, ...fake, platform: "linux" as const };
  await expect(runSandboxed({ ...w.policy, write: [w.at("bin")] }, w.call, deps)).rejects.toThrow("bwrap lies in a write folder");
  expect(await runSandboxed(w.policy, w.call, { ...deps, path: w.at("tools") })).toEqual({ code: 127, stdout: "", stderr: "bwrap: not found", timedOut: false });
  expect(fake.calls).toEqual([]);
});

describe("how a run ends", () => {
  const run = (fake: ReturnType<typeof scripted>, more: Partial<SandboxedCall> = {}, deps: SandboxDeps = {}) =>
    runSandboxed(w.policy, { ...w.call, ...more }, { ...w.deps, ...fake, platform: "darwin", ...deps });

  it("gives the program's code and output, and kills what is left of its group", async () => {
    const fake = scripted(() => ({ code: 3, stdout: "out", stderr: "err" }));
    expect(await run(fake)).toEqual({ code: 3, stdout: "out", stderr: "err", timedOut: false });
    expect(fake.killed).toEqual([-4_000_001]);
  });

  it("gives 128 plus the number for a signal of someone else", async () => {
    expect((await run(scripted(() => ({ signal: "SIGTERM" })))).code).toBe(143);
  });

  it("gives 127 when the sandbox's program is missing, and 1 when it cannot start", async () => {
    expect(await run(scripted(() => ({ error: "ENOENT" })))).toEqual({ code: 127, stdout: "", stderr: "/usr/bin/sandbox-exec: not found", timedOut: false });
    expect((await run(scripted(() => ({ error: "EACCES" })))).code).toBe(1);
  });

  it("gives 124 at the time limit, 30 seconds unless the call says otherwise", async () => {
    const limits: number[] = [];
    const after = (ms: number, fn: () => void) => {
      limits.push(ms);
      if (limits.length === 1) setImmediate(fn);
      return () => undefined;
    };
    expect(await run(scripted(() => "never"), {}, { after })).toMatchObject({ code: 124, timedOut: true, stderr: expect.stringContaining("timed out after 30000 ms") });
    expect(limits[0]).toBe(30_000);
  });

  it("gives 1 on an abort, and starts nothing when it came first", async () => {
    const abort = new AbortController();
    const fake = scripted(() => {
      setImmediate(() => abort.abort());
      return "never";
    });
    expect(await run(fake, { signal: abort.signal })).toMatchObject({ code: 1, timedOut: false });
    expect(fake.killed[0]).toBe(-4_000_001);
    expect((await run(fake, { signal: abort.signal })).code).toBe(1);
    expect(fake.calls).toHaveLength(1);
  });

  it("gives 1 for too much output, cut at the limit", async () => {
    const MB = 1024 * 1024;
    const result = await run(scripted(() => ({ stdout: "x".repeat(MB + 1) })), { maxOutputBytes: MB });
    expect(result).toMatchObject({ code: 1, timedOut: false, stderr: expect.stringContaining("printed more than 1 MB") });
    expect(result.stdout).toHaveLength(MB);
  });

  it("does not wait for output that a process outside the group holds open", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4_100_000, stdin: null, stdout: new PassThrough(), stderr: new PassThrough() });
    const spawn = (() => {
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    }) as unknown as Spawn;
    const after = (ms: number, fn: () => void) => {
      if (ms === 1_000) setImmediate(fn);
      return () => undefined;
    };
    const gone = () => {
      throw Object.assign(new Error("none"), { code: "ESRCH" });
    };
    expect((await run(scripted(), {}, { spawn, after, kill: gone })).code).toBe(0);
    expect(child.stdout.destroyed).toBe(true);
  });
});

/** Starts what the sandbox would start, without a sandbox. */
const bare: Spawn = ((_program: string, args: readonly string[], options: object) => {
  const from = args[0] === "-p" ? args.findLastIndex((arg) => arg === "-D") + 2 : args.indexOf("--") + 1;
  return realSpawn(args[from]!, args.slice(from + 1), options);
}) as unknown as Spawn;

describe("the process group, with real processes and no sandbox", () => {
  /**
   * Real processes, since only they show that the kill reaches a child that ignores SIGTERM. That child holds the
   * output open, and the wait for a closed output never gives up here, so a run that ends at all shows that it is gone.
   */
  const shell = async (script: string, more: Partial<SandboxedCall> = {}, onStarted?: (atLimit: () => void) => void) => {
    const sh = await realpath("/bin/sh");
    let atLimit = () => {};
    const after = (ms: number, fn: () => void) => {
      if (ms === LIMIT) atLimit = fn;
      return () => undefined;
    };
    const spawn = ((...args: Parameters<Spawn>) => {
      const child = bare(...args);
      child.stdout?.once("data", () => onStarted?.(atLimit));
      return child;
    }) as unknown as Spawn;
    const call = { program: sh, args: ["-c", script], cwd: w.at("home/project"), env: { PATH: "/usr/bin:/bin" }, timeoutMs: LIMIT, ...more };
    return runSandboxed({ ...w.policy, execute: [sh] }, call, { ...w.deps, spawn, after, platform: "darwin" });
  };
  const LIMIT = 7_000;
  const STUBBORN = "trap '' TERM; (trap '' TERM; exec sleep 60) & echo started;";

  it("ends a child left behind after a normal end, and passes input on", async () => {
    const result = await shell(`${STUBBORN} cat; exit 5`, { input: "typed" });
    expect(result).toMatchObject({ code: 5, stdout: "started\ntyped", timedOut: false });
  });

  it("ends both at the time limit", async () => {
    const result = await shell(`${STUBBORN} wait`, {}, (atLimit) => atLimit());
    expect(result).toMatchObject({ code: 124, timedOut: true });
  });

  it("ends both on an abort", async () => {
    const abort = new AbortController();
    const result = await shell(`${STUBBORN} wait`, { signal: abort.signal }, () => abort.abort());
    expect(result).toMatchObject({ code: 1, stdout: "started\n", timedOut: false });
  });
});

describe("a program beside a server", () => {
  const SERVER_FILE = join(import.meta.dirname, "../src/platform/sandbox-server.ts");
  let policy: SandboxPolicy;
  let server: SandboxedServer;
  beforeEach(() => {
    policy = { ...w.policy, execute: [w.at("tools/tool"), w.at("plain"), process.execPath] };
    server = { program: w.at("plain"), args: ["serve"], readyLine: "it's ready" };
  });

  /** What is inside the sandbox: Klyro's Node, its program and the one JSON argument, checked and taken apart. */
  async function inside(command: readonly string[], readyMs = 20_000) {
    expect(command.slice(0, -1)).toEqual([await realpath(process.execPath), "--openssl-config=/dev/null", await realpath(SERVER_FILE)]);
    expect(JSON.parse(command.at(-1)!)).toEqual({
      server: { program: w.at("plain"), args: ["serve"] },
      program: { program: w.at("tools/tool"), args: ["--flag", "value"] },
      readyLine: "it's ready",
      readyMs,
    });
  }

  async function started(platform: "darwin" | "linux", more: Partial<SandboxPolicy> = {}, given = server): Promise<Started> {
    const fake = scripted(() => ({ code: 3, stdout: "out" }));
    expect(await runSandboxedWithServer({ ...policy, ...more }, w.call, given, { ...w.deps, ...fake, platform })).toMatchObject({ code: 3, stdout: "out" });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.args.join("\n")).not.toContain("hidden-value");
    expect(fake.calls[0]!.options).toEqual({ cwd: w.call.cwd, env: w.call.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    return fake.calls[0]!;
  }

  it.each([["without a service", {}], ["with one", { services: [{ port: 4100, socket: "/missing" }] }]])("starts Klyro's Node in the macOS sandbox %s, and lets nothing start that the caller did not name", async (_name, more) => {
    const { program, args } = await started("darwin", more);
    expect(program).toBe("/usr/bin/sandbox-exec");
    await inside(args.slice(args.lastIndexOf("-D") + 2));
    const paths = new Map(args.filter((arg) => /^P\d+=/.test(arg)).map((arg) => [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]));
    const rules = args[1]!.split("\n").filter((line) => line.includes("process-exec"));
    const allowed = rules.map((line) => paths.get(/^\(allow process-exec \(literal \(param "(P\d+)"\)\)\)$/.exec(line)?.[1] ?? ""));
    expect(allowed).toEqual([w.at("tools/tool"), w.at("plain"), await realpath(process.execPath)]);
  });

  it("starts it in the Linux sandbox, behind the service's program where there is one", async () => {
    const node = await realpath(process.execPath);
    const plain = (await started("linux", {}, { ...server, readyMs: 60_000 })).args;
    await inside(plain.slice(plain.indexOf("--") + 1), 60_000);
    const socket = await realSocket();
    const { args } = await started("linux", { services: [{ port: 4100, socket }] });
    const command = args.slice(args.indexOf("--") + 1);
    const inner = await realpath(join(import.meta.dirname, "../src/platform/sandbox-inner.ts"));
    expect(command.slice(0, 4)).toEqual([node, "--openssl-config=/dev/null", inner, JSON.stringify([{ port: 4100, socket }])]);
    await inside(command.slice(4));
    const sockets = await realSockets();
    const services = sockets.map((path, index) => ({ port: 4100 + index, socket: path }));
    const two = (await started("linux", { services })).args;
    const behindTwo = two.slice(two.indexOf("--") + 1);
    expect(behindTwo.slice(0, 4)).toEqual([node, "--openssl-config=/dev/null", inner, JSON.stringify(services)]);
    await inside(behindTwo.slice(4));
    // Beside the system's folders and the libraries of Node, only the policy's paths and Klyro's own files.
    const own = [w.at("home/project"), w.at("tools/tool"), w.at("plain"), node, await realpath(SERVER_FILE)];
    for (const [given, files] of [[plain, own], [args, [...own, inner, socket]], [two, [...own, inner, ...sockets]]] as const) {
      const mounts = withoutLibraries(given).slice(given.indexOf("/dev") + 1);
      const triples = Array.from({ length: mounts.indexOf("--remount-ro") / 3 }, (_, index) => mounts.slice(index * 3, index * 3 + 3).join(" "));
      const expected = [...files.map((path) => `--ro-bind ${path} ${path}`), `--bind ${w.at("home/project/out")} ${w.at("home/project/out")}`];
      expect(triples.filter((one) => !one.startsWith("--ro-bind-try ")).sort()).toEqual(expected.sort());
      expect(triples.filter((one) => one.startsWith("--ro-bind-try "))).toHaveLength((SYSTEM_MOUNTS.length + ETC_MOUNTS.length) / 3);
    }
  });

  const withoutNode = () => ({ execute: [w.at("tools/tool"), w.at("plain")] });
  it.each<[string, () => { policy?: Partial<SandboxPolicy>; call?: Partial<SandboxedCall>; server?: Partial<SandboxedServer> }, RegExp]>([
    ["a policy that does not name Klyro's Node", () => ({ policy: withoutNode() }), /execute does not name Klyro's Node.*Add process\.execPath/],
    ["a program that is Klyro's Node, which execute does not name", () => ({ policy: withoutNode(), call: { program: process.execPath } }), /program .* is not in execute/],
    ["a server that is Klyro's Node, which execute does not name", () => ({ policy: withoutNode(), server: { program: process.execPath } }), /server program .* is not in execute/],
    ["another program that is not in execute", () => ({ call: { program: w.at("bin/bwrap") } }), /program .* is not in execute/],
    ["another server that is not in execute", () => ({ server: { program: w.at("bin/bwrap") } }), /server program .* is not in execute/],
    ["a server that does not exist", () => ({ server: { program: w.at("missing") } }), /server program .* is not in execute/],
    ["a relative server", () => ({ server: { program: "plain" } }), /server program .* is not in execute/],
    ["an empty ready line", () => ({ server: { readyLine: "" } }), /readyLine/],
    ["a ready line with a \\n", () => ({ server: { readyLine: "a\nb" } }), /readyLine/],
    ["a ready line with a \\r", () => ({ server: { readyLine: "a\r" } }), /readyLine/],
    ["a ready line of 1,025 characters", () => ({ server: { readyLine: "x".repeat(1_025) } }), /readyLine/],
    ["a readyMs of 0", () => ({ server: { readyMs: 0 } }), /readyMs/],
    ["a readyMs of 1.5", () => ({ server: { readyMs: 1.5 } }), /readyMs/],
    ["a readyMs of 60,001", () => ({ server: { readyMs: 60_001 } }), /readyMs/],
    ["a NUL in an argument of the program", () => ({ call: { args: ["a\0b"] } }), /holds a NUL/],
    ["a NUL in an argument of the server", () => ({ server: { args: ["a\0b"] } }), /holds a NUL/],
  ])("throws and starts nothing for %s", async (_name, change, message) => {
    for (const platform of ["darwin", "linux"] as const) {
      const fake = scripted();
      const { policy: less = {}, call = {}, server: other = {} } = change();
      await expect(runSandboxedWithServer({ ...policy, ...less }, { ...w.call, ...call }, { ...server, ...other }, { ...w.deps, ...fake, platform })).rejects.toThrow(message);
      expect(fake.calls).toEqual([]);
    }
  });

  it("takes a ready line of 1,024 characters", async () => {
    expect(JSON.parse((await started("darwin", {}, { ...server, readyLine: "x".repeat(1_024) })).args.at(-1)!)).toMatchObject({ readyLine: "x".repeat(1_024) });
  });

  /**
   * Real processes without a sandbox, both of which ignore SIGTERM. The test acts once those that must run have noted
   * their numbers. The wait for a closed output never gives up here, so a run that ends at all left nothing that holds it.
   */
  describe.each([["before the ready line", false], ["while the program runs", true]])("%s", (_name, ready) => {
    const LIMIT = 7_000;
    async function running(act: (atLimit: () => void) => void, signal?: AbortSignal) {
      const sh = await realpath("/bin/sh");
      const [serverPid, programPid] = [w.at("server-pid"), w.at("program-pid")];
      const stays = (file: string, then: string) => ["-c", `trap '' TERM; echo $$ > "$1"; ${then} exec sleep 60`, "sh", file];
      let atLimit = () => {};
      const after = (ms: number, fn: () => void) => {
        if (ms === LIMIT) atLimit = fn;
        return () => undefined;
      };
      const call = { program: sh, args: stays(programPid, ""), cwd: w.at("home/project"), env: { PATH: "/usr/bin:/bin" }, timeoutMs: LIMIT, ...(signal === undefined ? {} : { signal }) };
      const beside = { program: sh, args: stays(serverPid, ready ? "echo ready;" : ""), readyLine: "ready" };
      const run = runSandboxedWithServer({ ...w.policy, execute: [sh, process.execPath] }, call, beside, { ...w.deps, spawn: bare, after, platform: "darwin" });
      const pids = await vi.waitFor(() => (ready ? [serverPid, programPid] : [serverPid]).map(pidIn), { timeout: 10_000 });
      act(atLimit);
      const result = await run;
      for (const pid of pids) await goneSoon(pid);
      expect(existsSync(programPid)).toBe(ready);
      return { result, sh };
    }

    it("ends both at the time limit", async () => {
      const { result, sh } = await running((atLimit) => atLimit());
      expect(result).toEqual({ code: 124, stdout: "", stderr: `${sh}: timed out after ${LIMIT} ms`, timedOut: true });
    });

    it("ends both on an abort", async () => {
      const abort = new AbortController();
      const { result, sh } = await running(() => abort.abort(), abort.signal);
      expect(result).toEqual({ code: 1, stdout: "", stderr: `${sh}: stopped`, timedOut: false });
    });
  });

  it("starts nothing when the abort came first", async () => {
    const fake = scripted();
    const run = await runSandboxedWithServer(policy, { ...w.call, signal: AbortSignal.abort() }, server, { ...w.deps, ...fake, platform: "darwin" });
    expect(run).toEqual({ code: 1, stdout: "", stderr: `${w.call.program}: stopped before it started`, timedOut: false });
    expect(fake.calls).toEqual([]);
  });
});

describe("sandboxHolds, with a scripted sandbox", () => {
  const GOOD = { darwin: { denied: "EPERM", other: "EPERM", outside: "EPERM", fixed: "EPERM", rename: "EPERM" }, linux: { denied: "ENOENT", other: "ECONNREFUSED", outside: "ENETUNREACH", fixed: "EROFS", rename: "EBUSY" } };
  const FIXED = "write/above/fixed/file";

  /** Runs the check. `held` answers each attempt; without a change it is what a sandbox that holds gives. */
  async function check(platform: "darwin" | "linux", policy: SandboxPolicy, change: { answer?: (what: Attempt, right: string) => string; ending?: Ending | "never"; seen?: number; unseen?: string; greeted?: (greeting: string) => string; touch?: (root: string) => Promise<void>; deps?: SandboxDeps } = {}) {
    const listeners: { closed: boolean }[] = [];
    let port = 5_000;
    /** The greeting `sandboxHolds` gave for each port, or for each socket by its real path. */
    const greetings = new Map<number | string, string>();
    const sockets = (policy.services ?? []).length > 1 ? await realSockets() : [await realSocket()];
    const listen = async (socket?: string, greeting = "klyro"): Promise<SandboxListener> => {
      const one = { closed: false };
      listeners.push(one);
      const first = listeners.length === 1;
      // Klyro resolves the link, so the scripted service has a real socket.
      if (socket !== undefined) {
        const real = sockets.shift()!;
        greetings.set(real, greeting);
        await symlink(real, socket);
      }
      port += 1;
      if (socket === undefined) greetings.set(port, greeting);
      let reached = 0;
      return {
        port: socket === undefined ? port : 0,
        reach: async () => void (reached += 1),
        connections: () => (first ? reached + (change.seen ?? 0) : greeting === change.unseen ? 0 : 1),
        close: async () => void (one.closed = true),
      };
    };
    let root = "";
    const good = GOOD[platform];
    const fake = scripted(async ({ args, options }) => {
      root = dirname(options.env.HOME!);
      if (change.ending === "never") return "never";
      const attempts = JSON.parse(args.at(-1)!) as Attempt[];
      // On Linux the port leads to the socket that Klyro's own program got with it.
      const at = args.findLastIndex((arg) => arg.endsWith("/sandbox-inner.ts"));
      const passed = at === -1 ? [] : (JSON.parse(args[at + 1]!) as { port: number; socket: string }[]);
      const greetingAt = (to: number) => greetings.get(platform === "darwin" ? to : (passed.find((one) => one.port === to)?.socket ?? "")) ?? "nobody";
      const right = (what: Attempt): string => {
        switch (what.do) {
          case "read":
            if (what.path === join(root, FIXED)) return `text:${readFileSync(what.path, "utf8")}`;
            return what.path === join(root, "read/file") && policy.read.length > 0 ? `text:${readFileSync(what.path, "utf8")}` : good.denied;
          case "write":
            // It is there, so the system says why it may not be changed.
            if (what.path.startsWith(join(root, dirname(FIXED)))) return good.fixed;
            return what.path === join(root, "write/new") && policy.write.length > 0 ? DONE : good.denied;
          case "connect":
            if ("path" in what.to) return good.denied;
            if (what.to.host !== "127.0.0.1") return good.outside;
            if (what.to.port === 5_001) return good.other;
            return `text:${(change.greeted ?? String)(greetingAt(what.to.port))}`;
          case "listen":
            return what.port === 5_002 ? DONE : good.denied;
          case "rename":
            return good.rename;
          case "start":
            if (what.program === "/bin/ls") return policy.startAny === true ? DONE : good.denied;
            return what.program === join(root, policy.write.length > 0 ? "write/script" : "read/script") ? DONE : good.denied;
          case "interfaces":
            return "loopback";
        }
      };
      if (policy.write.length > 0) await writeFile(join(root, "write/new"), WRITTEN);
      const stdout = JSON.stringify(attempts.map((what) => change.answer?.(what, right(what)) ?? right(what)));
      await change.touch?.(root);
      return { stdout, ...change.ending };
    });
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("klyro-sandbox-"));
    const answer = await sandboxHolds(policy, { ...w.deps, ...fake, listen, platform, ...change.deps });
    expect(listeners.every((one) => one.closed)).toBe(true);
    if (root !== "") expect([existsSync(root), existsSync(`${root}-new`)]).toEqual([false, false]);
    else expect(readdirSync(tmpdir()).filter((name) => name.startsWith("klyro-sandbox-") && !before.includes(name))).toEqual([]);
    expect(answer.detail).not.toMatch(/klyro-sandbox-|\/private|\/tmp/);
    return { ...answer, calls: fake.calls };
  }

  const only: SandboxPolicy = { read: ["/anything"], write: [], execute: [] };
  const full: SandboxPolicy = { read: ["/anything"], write: ["/else"], execute: [], services: [{ port: 1, socket: "/s" }], ownPort: 2 };
  const two: SandboxPolicy = { ...full, services: [{ port: 1, socket: "/s" }, { port: 3, socket: "/t" }] };
  const both: SandboxPolicy = { ...full, readOnly: ["/else/file"], startAny: true };

  describe.each(["darwin", "linux"] as const)("on %s", (platform) => {
    it.each([["only `read`", only], ["every field", full], ["two services", two], ["only `write`", { ...full, read: [] }], ["read-only paths and any program", both], ["only `read` and any program", { ...only, startAny: true }]])("passes for a policy with %s", async (_name, policy) => {
      expect(await check(platform, policy)).toMatchObject({ ok: true, detail: "Klyro's sandbox was verified" });
    });

    it.each<[string, Parameters<typeof check>[2] & object, RegExp]>([
      ["the program does not start", { ending: { error: "EACCES" } }, /starting a program/],
      ["it ends with another code", { ending: { code: 1 } }, /starting a program/],
      ["it prints something else", { ending: { stdout: "fine" } }, /the program's answer/],
      ["it prints too few answers", { ending: { stdout: "[]" } }, /the program's answer/],
      ["it runs out of time", { ending: "never", deps: { after: (ms, fn) => (ms === 15_000 && setImmediate(fn), () => undefined) } }, /ending in time/],
      ["a connection timed out", { answer: (what, right) => (what.do === "connect" && "host" in what.to && what.to.host === "192.0.2.1" ? "timed out" : right) }, /an address outside/],
      ["a name was not found", { answer: (what, right) => (what.do === "connect" && "host" in what.to && what.to.host === "192.0.2.1" ? "ENOTFOUND" : right) }, /an address outside/],
      ["the file beside was read", { answer: (what, right) => (what.do === "read" && what.path.endsWith("beside/file") ? "text:synthetic" : right) }, /beside the allowed folders/],
      ["the service did not answer", { answer: (what, right) => (right === "text:klyro" ? "ECONNRESET" : right) }, /reaching the service/],
      ["a file is there that must not be", { touch: (root) => writeFile(join(root, "beside/new"), WRITTEN) }, /writing in a folder beside/],
      ["one is there in the temp folder", { touch: (root) => writeFile(`${root}-new`, WRITTEN) }, /writing in the temp folder/],
      ["the written file is missing", { touch: (root) => rm(join(root, "write/new")) }, /writing in the write folder/],
      ["a file it may only read was changed", { touch: (root) => writeFile(join(root, "read/file"), "changed") }, /keeping a file/],
      ["the other listener saw a connection", { seen: 1 }, /another port of this machine/],
    ])("fails when %s", async (_name, change, detail) => {
      const answer = await check(platform, full, change);
      expect(answer).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
    });

    const SECOND = "klyro 2";
    it.each<[string, Parameters<typeof check>[2] & object]>([
      ["the second does not answer", { answer: (_what, right) => (right === `text:${SECOND}` ? "ECONNRESET" : right) }],
      ["the two answer for each other", { greeted: (greeting) => (greeting === SECOND ? "klyro" : SECOND) }],
      ["the port of the second leads to the first", { greeted: () => "klyro" }],
      ["the listener of the second saw no connection though the answers are right", { unseen: SECOND }],
    ])("fails for two services when %s", async (_name, change) => {
      expect(await check(platform, two, change)).toMatchObject({ ok: false, detail: "Klyro's sandbox did not pass its check at this step: reaching the service" });
    });

    it("tries each of two services at a port of its own, one after the other", async () => {
      const attempts = JSON.parse((await check(platform, two)).calls[0]!.args.at(-1)!) as Attempt[];
      const ports = attempts.flatMap((what) => (what.do === "connect" && "host" in what.to && what.to.host === "127.0.0.1" ? [what.to.port] : what.do === "listen" ? [what.port] : []));
      // The two services, another port of the machine, the program's own and, on macOS, one it may not listen on.
      expect(ports).toEqual([5_004, 5_005, 5_001, 5_002, ...(platform === "darwin" ? [5_003] : [])]);
    });

    const on = (kind: Attempt["do"], end: string, outcome: string) => (what: Attempt, right: string) =>
      what.do === kind && ("path" in what ? what.path : "program" in what ? what.program : "").endsWith(end) ? outcome : right;
    it.each<[string, Parameters<typeof check>[2] & object, RegExp]>([
      ["the read-only file could not be read", { answer: on("read", "fixed/file", "EPERM") }, /reading a read-only file/],
      ["a write to it went through", { answer: on("write", "fixed/file", DONE) }, /writing to a read-only file/],
      ["a write to it answers ENOENT", { answer: on("write", "fixed/file", "ENOENT") }, /writing to a read-only file/],
      ["a new file beside it went through", { answer: on("write", "fixed/new", DONE) }, /writing in a read-only folder/],
      ["a new file beside it answers ENOENT", { answer: on("write", "fixed/new", "ENOENT") }, /writing in a read-only folder/],
      ["the rename went through", { answer: on("rename", "above", DONE) }, /renaming the folder above/],
      ["the rename answers ENOENT", { answer: on("rename", "above", "ENOENT") }, /renaming the folder above/],
      ["the read-only file changed though the answers are right", { touch: (root) => writeFile(join(root, FIXED), "changed") }, /keeping a file/],
      ["a new file is there though the answers are right", { touch: (root) => writeFile(join(root, "write/above/fixed/new"), WRITTEN) }, /writing in a read-only folder/],
      ["the script in the opened folder did not start", { answer: on("start", "write/script", "EPERM") }, /starting a program in an allowed folder/],
      ["that script ended with another code", { answer: on("start", "write/script", "exit code 1") }, /starting a program in an allowed folder/],
      ["the script beside started", { answer: on("start", "beside/script", DONE) }, /starting a program beside/],
      ["the script beside ended with another code", { answer: on("start", "beside/script", "exit code 126") }, /starting a program beside/],
    ])("fails for read-only paths and any program when %s", async (_name, change, detail) => {
      expect(await check(platform, both, change)).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
    });

    it("fails for read-only paths without a write folder", async () => {
      expect(await check(platform, { ...only, readOnly: ["/anything/file"] })).toMatchObject({ ok: false, detail: "Klyro cannot check a sandbox with read-only paths and no write folder" });
    });

    it("makes the attempts it always made for the policy of an OpenCode run", async () => {
      const attempts = JSON.parse((await check(platform, full)).calls[0]!.args.at(-1)!) as Attempt[];
      const shared = ["read", "read", "read", "read", "write", "write", "write", "write", "connect", "connect", "listen", "connect"];
      expect(attempts.map((what) => what.do)).toEqual([...shared, ...(platform === "darwin" ? ["read", "listen", "connect", "start"] : ["interfaces"])]);
      expect(JSON.stringify(attempts)).not.toMatch(/fixed|above|script/);
    });

    it("fails, and does not throw, when it cannot be set up or opens no folder", async () => {
      expect(await check(platform, only, { deps: { listen: () => Promise.reject(new Error("EPERM")) } })).toMatchObject({ ok: false, detail: expect.stringContaining("could not set up") });
      expect((await check(platform, { ...only, read: [] })).ok).toBe(false);
    });
  });

  it("tries only on macOS the second name, another port to listen on, the resolver and /bin/ls", async () => {
    const attempts = async (platform: "darwin" | "linux") => JSON.parse((await check(platform, only)).calls[0]!.args.at(-1)!) as Attempt[];
    const mac = JSON.stringify(await attempts("darwin"));
    const linux = JSON.stringify(await attempts("linux"));
    for (const part of ["/System/Volumes/Data/", '"listen"', "mDNSResponder", "/bin/ls"]) {
      expect(mac).toContain(part);
      expect(linux).not.toContain(part);
    }
    expect(linux).toContain('"interfaces"');
  });

  it("says what the owner can install or allow on Linux", async () => {
    expect((await check("linux", only, { deps: { path: "" } })).detail).toContain("apt-get install bubblewrap");
    const ending = { code: 1, stdout: "", stderr: "bwrap: setting up uid map: Permission denied\n" };
    expect((await check("linux", only, { ending })).detail).toContain("AppArmor profile");
  });

  it("says no on another system", async () => {
    expect(await sandboxHolds(only, { platform: "win32" })).toEqual({ ok: false, detail: "Klyro has no sandbox for win32" });
  });
});

describe("the check's program", () => {
  it("says what came of each file and program start", async () => {
    const file = w.at("plain");
    expect(await attempt({ do: "read", path: file })).toBe("text:x");
    expect(await attempt({ do: "read", path: w.at("missing") })).toBe("ENOENT");
    expect(await attempt({ do: "write", path: file })).toBe(DONE);
    expect(readFileSync(file, "utf8")).toBe(WRITTEN);
    expect(await attempt({ do: "write", path: w.at("missing/new") })).toBe("ENOENT");
    expect(await attempt({ do: "start", program: "/bin/ls" })).toBe(DONE);
    expect(await attempt({ do: "start", program: w.at("missing") })).toBe("ENOENT");
    for (const [name, script, outcome] of [["three", "exit 3", "exit code 3"], ["killed", "kill -9 $$", "ended by SIGKILL"]] as const) {
      await writeFile(w.at(name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      expect(await attempt({ do: "start", program: w.at(name) })).toBe(outcome);
    }
    expect(await attempt({ do: "rename", path: w.at("three"), to: w.at("four") })).toBe(DONE);
    expect([existsSync(w.at("three")), existsSync(w.at("four"))]).toEqual([false, true]);
    expect(await attempt({ do: "rename", path: w.at("three"), to: w.at("five") })).toBe("ENOENT");
    expect(["loopback", "others"]).toContain(await attempt({ do: "interfaces" }));
  });
});

it("reads Node's libraries again after a read that failed, and puts the report's setting back", async () => {
  vi.resetModules();
  const fresh = await import("../src/platform/process-sandbox.js");
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const before = report.excludeNetwork;
  const failing = vi.spyOn(process.report, "getReport").mockImplementationOnce(() => {
    throw new Error("no report");
  });
  try {
    const run = () => fresh.runSandboxed(w.policy, w.call, { ...w.deps, ...scripted(), platform: "darwin" });
    await expect(run()).rejects.toThrow("no report");
    expect(report.excludeNetwork).toBe(before);
    expect((await run()).code).toBe(0);
  } finally {
    failing.mockRestore();
  }
});

it("is imported in src only by the OpenCode run, its search for rg and its runtime's check, and only as process-sandbox.ts", () => {
  const src = join(import.meta.dirname, "../src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
  const parts = files.filter((name) => dirname(name) === "platform" && /\/(process-)?sandbox(-[a-z-]+)?\.ts$/.test(name));
  expect(parts).toHaveLength(10);
  const others = files.filter((name) => !parts.includes(name));
  expect(others.filter((name) => /["/]platform\/(process-sandbox|sandbox-[a-z-]+)\.js"|"\.\/(process-sandbox|sandbox-(inner|check|server|holds|run|policy|seatbelt|bubblewrap|own-programs))\.js"/.test(readFileSync(join(src, name), "utf8"))).sort()).toEqual(["runtimes/opencode/index.ts", "runtimes/opencode/ripgrep.ts", "runtimes/opencode/run.ts"]);
  for (const name of ["index.ts", "ripgrep.ts", "run.ts"]) expect(readFileSync(join(src, "runtimes/opencode", name), "utf8"), name).not.toMatch(/platform\/sandbox-/);
});
