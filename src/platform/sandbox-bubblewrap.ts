import { access, constants, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { isProtectedPath } from "../sessions/protected-paths.js";
import { LINUX_SYSTEM, type OwnProgram } from "./sandbox-own-programs.js";
import type { Checked } from "./sandbox-policy.js";

const LINUX_ETC = ["ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "ssl", "passwd", "group", "nsswitch.conf", "localtime"].map((name) => `/etc/${name}`);

/** The arguments of `bwrap`. Its `/dev` is its own, in memory. */
export function bubblewrapArgs(policy: Checked, command: readonly string[], own: OwnProgram | undefined): string[] {
  const named = [...policy.read.map((one) => one.path), ...policy.write];
  const covered = (path: string) => isProtectedPath(path, named, "linux");
  // By the path inside, so each is mounted once; a folder's own entry in the list wins over the system's.
  const mounts = new Map<string, readonly [kind: string, from: string]>();
  // A mount over a name that a policy's folder already shows could meet a link there.
  for (const path of [...LINUX_SYSTEM, ...LINUX_ETC]) if (!covered(path)) mounts.set(path, ["--ro-bind-try", path]);
  for (const { path } of policy.read) mounts.set(path, ["--ro-bind", path]);
  for (const path of policy.execute) mounts.set(path, ["--ro-bind", path]);
  if (own !== undefined) {
    for (const { name, real } of own.libraries) {
      if (!covered(name)) mounts.set(name, ["--ro-bind", real]);
      mounts.set(real, ["--ro-bind", real]);
    }
    for (const path of [own.node, own.file]) mounts.set(path, ["--ro-bind", path]);
  }
  for (const path of policy.write) mounts.set(path, ["--bind", path]);
  // A mount point cannot be renamed or removed, so the folders above a read-only path are mounted too.
  for (const path of policy.between) mounts.set(path, ["--bind", path]);
  for (const path of policy.readOnly) mounts.set(path, ["--ro-bind", path]);
  if (policy.service !== undefined) mounts.set(policy.service.socket, ["--ro-bind", policy.service.socket]);
  const depth = (path: string) => path.split("/").length;
  const shallowFirst = [...mounts].sort(([a], [b]) => depth(a) - depth(b));
  return [
    "--unshare-all", "--die-with-parent", "--new-session", "--chdir", policy.cwd, "--proc", "/proc", "--dev", "/dev",
    ...shallowFirst.flatMap(([to, [kind, from]]) => [kind, from, to]),
    // The empty root is otherwise a writable folder in memory.
    "--remount-ro", "/", "--", ...command,
  ];
}

/** `bwrap` on Klyro's `PATH`, by its real path; undefined when it is not there. */
export async function findBubblewrap(path: string, writable: readonly string[]): Promise<string | undefined> {
  for (const folder of path.split(delimiter).filter(isAbsolute)) {
    const file = join(folder, "bwrap");
    try {
      await access(file, constants.X_OK);
      const real = await realpath(file);
      if (!(await stat(real)).isFile()) continue;
      if ([file, real].some((name) => isProtectedPath(name, writable, "linux"))) throw new Error("bwrap lies in a write folder of the sandbox, where the program could replace it");
      return real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    }
  }
  return undefined;
}
