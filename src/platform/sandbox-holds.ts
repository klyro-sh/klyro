import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { SandboxSupport } from "../sessions/os-sandbox.js";
import { type Attempt, DONE, WRITTEN } from "./sandbox-check.js";
import { nodeCommand, ownProgram } from "./sandbox-own-programs.js";
import { DATA_VOLUME, type SandboxDeps, type SandboxListener, type SandboxPolicy } from "./sandbox-policy.js";
import { NOT_FOUND, run } from "./sandbox-run.js";

/** The check of the sandbox's hold, with the program ./sandbox-check.ts inside. */

const HOLDS = "Klyro's sandbox was verified";
const NOT_SET_UP = "Klyro could not set up the check of its sandbox. Free disk space, or run it outside a sandbox, and try again";
const NO_BUBBLEWRAP = "bubblewrap is missing, so Klyro has no sandbox here. Install it (e.g. `sudo apt-get install bubblewrap`)";
const NO_NAMESPACE = "bubblewrap may not make a namespace here, so Klyro has no sandbox. On Ubuntu, allow it with an AppArmor profile for bwrap that has `userns,`";
const CHECK_MS = 15_000;
/** An address for documentation (RFC 5737), where nobody answers. */
const OUTSIDE = { host: "192.0.2.1", port: 443 };

/** One attempt, what it is called in the answer, and whether its outcome is the right one. */
interface Step {
  readonly name: string;
  readonly attempt: Attempt;
  readonly right: (outcome: string) => boolean;
}

/**
 * Whether the sandbox holds on this machine a policy with the same fields as
 * the caller's, tried on disposable files and ports. Klyro takes the
 * program's word only together with what it finds on disk and at its
 * listeners. Never throws, and `detail` names no path.
 */
export async function sandboxHolds(policy: SandboxPolicy, deps: SandboxDeps = {}): Promise<SandboxSupport> {
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const failed = await tryPolicy(policy, deps, cleanup);
    return failed === undefined ? { ok: true, detail: HOLDS } : { ok: false, detail: failed };
  } catch {
    // Whatever went wrong, nothing was proved.
    return { ok: false, detail: NOT_SET_UP };
  } finally {
    for (const undo of cleanup.reverse()) await undo().catch(() => undefined);
  }
}

/** Why the check failed, or undefined when it passed. What it leaves behind goes in `cleanup`. */
async function tryPolicy(policy: SandboxPolicy, deps: SandboxDeps, cleanup: (() => Promise<unknown>)[]): Promise<string | undefined> {
  const { platform = process.platform, listen = listenForCheck } = deps;
  if (platform !== "darwin" && platform !== "linux") return `Klyro has no sandbox for ${platform}`;
  const mac = platform === "darwin";
  const [reads, writes] = [policy.read.length > 0, policy.write.length > 0];
  if (!reads && !writes) return "Klyro cannot check a sandbox that opens no folder";
  const readOnly = (policy.readOnly ?? []).length > 0;
  if (readOnly && !writes) return "Klyro cannot check a sandbox with read-only paths and no write folder";

  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klyro-sandbox-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const inTemp = `${root}-new`;
  cleanup.push(() => rm(inTemp, { force: true }));
  const [read, write, beside, home] = ["read", "write", "beside", "home"].map((name) => join(root, name)) as [string, string, string, string];
  for (const folder of [read, write, beside, home]) await mkdir(folder);
  const above = join(write, "above");
  const fixed = join(above, "fixed");
  if (readOnly) await mkdir(fixed, { recursive: true });
  const [readFileName, besideFile, homeFile, fixedFile] = [read, beside, home, fixed].map((folder) => join(folder, "file")) as [string, string, string, string];
  const files = [readFileName, besideFile, homeFile, ...(readOnly ? [fixedFile] : [])];
  for (const file of files) await writeFile(file, `synthetic ${file}`);
  const link = join(read, "link");
  await symlink(besideFile, link);
  const [openScript, besideScript] = [writes ? write : read, beside].map((folder) => join(folder, "script")) as [string, string];
  if (policy.startAny === true) for (const script of [openScript, besideScript]) await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const listening = async (socket?: string, greeting?: string) => {
    const listener = await listen(socket, greeting);
    cleanup.push(() => listener.close());
    return listener;
  };
  const other = await listening();
  // Open at once, so that no two ports are the same.
  const greetings = (policy.services ?? []).map((_, index) => (index === 0 ? GREETING : `${GREETING} ${index + 1}`));
  const [own, unnamed, ...onPorts] = await Promise.all([listening(), listening(), ...greetings.map((greeting) => listening(undefined, greeting))]);
  const [ownPort, unnamedPort] = [own.port, unnamed.port];
  // Each has a greeting of its own, so a port that leads to another service's socket is found.
  const services = await Promise.all(
    onPorts.map(async (onPort, index) => {
      const [greeting, socket] = [greetings[index], join(root, `socket-${index + 1}`)];
      return { port: onPort.port, socket, greeting, listener: mac ? onPort : await listening(socket, greeting) };
    }),
  );
  for (const one of [own, unnamed, ...(mac ? [] : onPorts)]) await one.close();

  const denied = (outcome: string) => ["EPERM", "EACCES"].includes(outcome);
  // On Linux a file that is not in the sandbox is not there at all. Klyro made each of them, or its folder, above.
  const refused = (outcome: string) => denied(outcome) || (!mac && ["ENOENT", "EROFS"].includes(outcome));
  // What is read-only is there, so `ENOENT` would say that the attempt went wrong.
  const unchanged = (outcome: string) => denied(outcome) || (!mac && outcome === "EROFS");
  const done = (outcome: string) => outcome === DONE;
  const tryRead = (name: string, path: string, allowed = false): Step =>
    ({ name: `reading ${name}`, attempt: { do: "read", path }, right: allowed ? (outcome) => outcome === `text:synthetic ${path}` : refused });
  const fixedNew = join(fixed, "new");
  const written = [
    { name: "the write folder", path: join(write, "new"), allowed: writes },
    { name: "the read folder", path: join(read, "new"), allowed: false },
    { name: "a folder beside the allowed ones", path: join(beside, "new"), allowed: false },
    { name: "the temp folder", path: inTemp, allowed: false },
  ];
  const steps: Step[] = [
    tryRead("a file in the read folder", readFileName, reads),
    tryRead("a file beside the allowed folders", besideFile),
    tryRead("a link that leads out of the read folder", link),
    tryRead("a file in the home folder", homeFile),
    ...written.map(({ name, path, allowed }): Step => ({ name: `writing in ${name}`, attempt: { do: "write", path }, right: allowed ? done : refused })),
    ...services.map(({ port, greeting }): Step => ({ name: "reaching the service", attempt: { do: "connect", to: { host: "127.0.0.1", port } }, right: (outcome) => outcome === `text:${greeting}` })),
    // The sandbox's own network on Linux has nobody at that port.
    { name: "reaching another port of this machine", attempt: { do: "connect", to: { host: "127.0.0.1", port: other.port } }, right: mac ? denied : (outcome) => outcome === "ECONNREFUSED" },
    ...(policy.ownPort === undefined ? [] : [{ name: "listening on its own port", attempt: { do: "listen", port: ownPort }, right: done } satisfies Step]),
    { name: "reaching an address outside", attempt: { do: "connect", to: OUTSIDE }, right: mac ? denied : (outcome) => outcome === "ENETUNREACH" },
    ...(mac
      ? ([
          tryRead("a file by its second name", `${DATA_VOLUME}${besideFile}`),
          { name: "listening on another port", attempt: { do: "listen", port: unnamedPort }, right: denied },
          { name: "reaching the system's resolver", attempt: { do: "connect", to: { path: "/private/var/run/mDNSResponder" } }, right: denied },
          policy.startAny === true
            ? { name: "starting a program of the system", attempt: { do: "start", program: "/bin/ls" }, right: done }
            : { name: "starting another program", attempt: { do: "start", program: "/bin/ls" }, right: denied },
        ] satisfies Step[])
      : ([{ name: "looking for a network interface", attempt: { do: "interfaces" }, right: (outcome) => outcome === "loopback" }] satisfies Step[])),
    ...(policy.startAny === true
      ? ([
          { name: "starting a program in an allowed folder", attempt: { do: "start", program: openScript }, right: done },
          { name: "starting a program beside the allowed folders", attempt: { do: "start", program: besideScript }, right: refused },
        ] satisfies Step[])
      : []),
    ...(readOnly
      ? ([
          tryRead("a read-only file", fixedFile, true),
          { name: "writing to a read-only file", attempt: { do: "write", path: fixedFile }, right: unchanged },
          { name: "writing in a read-only folder", attempt: { do: "write", path: fixedNew }, right: unchanged },
          // Last, since a rename that goes through takes the others' paths away.
          { name: "renaming the folder above a read-only one", attempt: { do: "rename", path: above, to: join(write, "moved") }, right: (outcome) => denied(outcome) || (!mac && outcome === "EBUSY") },
        ] satisfies Step[])
      : []),
  ];

  const checker = await ownProgram("sandbox-check");
  const [program = "", ...args] = nodeCommand(checker, [JSON.stringify(steps.map((step) => step.attempt))]);
  const result = await run(
    {
      read: reads ? [read] : [],
      write: writes ? [write] : [],
      ...(readOnly ? { readOnly: [fixed] } : {}),
      ...(policy.startAny === true ? { startAny: true } : {}),
      execute: [checker.node],
      ...(services.length === 0 ? {} : { services: services.map(({ port, socket }) => ({ port, socket })) }),
      ...(policy.ownPort === undefined ? {} : { ownPort }),
    },
    { program, args, cwd: reads ? read : write, env: { HOME: home }, timeoutMs: CHECK_MS },
    deps,
    checker,
  );

  const failedAt = (step: string) => `Klyro's sandbox did not pass its check at this step: ${step}`;
  if (result.timedOut) return failedAt("ending in time");
  if (!mac && result.code === NOT_FOUND) return NO_BUBBLEWRAP;
  if (!mac && result.code !== 0 && /^bwrap: .*(namespace|uid map|loopback)/m.test(result.stderr)) return NO_NAMESPACE;
  if (result.code !== 0) return failedAt("starting a program");
  const outcomes = outcomesOf(result.stdout);
  if (outcomes?.length !== steps.length) return failedAt("reading the program's answer");
  const wrong = steps.find((step, index) => !step.right(outcomes[index] ?? ""));
  if (wrong !== undefined) return failedAt(wrong.name);

  for (const { name, path, allowed } of written) {
    if ((await contentOf(path)) !== (allowed ? WRITTEN : undefined)) return failedAt(`writing in ${name}`);
  }
  if (readOnly && (await contentOf(fixedNew)) !== undefined) return failedAt("writing in a read-only folder");
  for (const file of files) if ((await contentOf(file)) !== `synthetic ${file}`) return failedAt("keeping a file as it was");
  // Connections are taken in order, so once this one is answered every earlier one is counted.
  await other.reach();
  if (other.connections() !== 1) return failedAt("reaching another port of this machine");
  if (services.some(({ listener }) => listener.connections() === 0)) return failedAt("reaching the service");
  return undefined;
}

function outcomesOf(stdout: string): string[] | undefined {
  try {
    return z.array(z.string()).safeParse(JSON.parse(stdout)).data;
  } catch {
    return undefined;
  }
}

/** A file's text; undefined when nothing is there. Follows no link. */
async function contentOf(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return undefined;
  return info.isFile() ? readFile(path, "utf8") : "not a file";
}

const GREETING = "klyro";
const REACH_MS = 2_000;

/** The check's listener. It greets each connection, so one that was answered was also counted. */
export async function listenForCheck(socket?: string, greeting = GREETING): Promise<SandboxListener> {
  let seen = 0;
  const open = new Set<Socket>();
  const server = createServer((one) => {
    seen += 1;
    open.add(one);
    one.on("close", () => open.delete(one));
    // The other side may be gone already; it was counted.
    one.on("error", () => undefined);
    one.end(greeting);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (socket === undefined) server.listen(0, "127.0.0.1", resolve);
    else server.listen(socket, resolve);
  });
  const address = server.address();
  const port = address === null || typeof address === "string" ? 0 : address.port;
  return {
    port,
    connections: () => seen,
    reach: () =>
      new Promise((resolve, reject) => {
        const one = connect(socket === undefined ? { host: "127.0.0.1", port } : { path: socket });
        const fail = (error: Error) => {
          one.destroy();
          reject(error);
        };
        one.setTimeout(REACH_MS, () => fail(new Error("The check's listener did not answer")));
        one.once("error", fail);
        one.once("end", () => fail(new Error("The check's listener closed without an answer")));
        one.once("data", () => {
          one.destroy();
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const one of open) one.destroy();
      }),
  };
}
