import type { OwnProgram } from "./sandbox-own-programs.js";
import { type Checked, DATA_VOLUME } from "./sandbox-policy.js";

const SYSTEM_PROGRAMS = ["/bin", "/usr/bin", "/sbin", "/usr/sbin", "/usr/libexec"];

/**
 * The arguments of `sandbox-exec`. A path is only ever the value of a `-D`,
 * never part of the profile's text.
 *
 * `system.sb` allows more than the policy names: reading the system's
 * folders, `/private/etc/passwd` and a few files like it, the system's log,
 * and lookups of a few of its services, such as preferences, notifications
 * and user names. The profile adds no rule for name lookup, the Keychain or
 * Apple events, and the check does not try the Keychain. The names and
 * numbers of other programs may show; their environment and arguments do not,
 * which the check does not try either. The profile starts with version 1,
 * since Node did not start under `(version 3)` with `(deny default)` on
 * macOS 27.
 */
export function seatbeltArgs(policy: Checked, command: readonly string[], own: OwnProgram | undefined): string[] {
  const values: string[] = [];
  const param = (path: string) => {
    values.push(path);
    return `(param "P${values.length - 1}")`;
  };
  const subpath = (path: string) => `(subpath ${param(path)})`;
  const literal = (path: string) => `(literal ${param(path)})`;
  const { services, ownPort } = policy;
  const readable = policy.read.map(({ path, folder }) => (folder ? subpath(path) : literal(path)));
  const writable = policy.write.map(param);
  const profile = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    // What system.sb opens and this sandbox does not: services of other programs, one that could fetch an address, and the second name of the owner's files.
    '(deny mach-lookup (xpc-service-name-prefix ""))',
    '(deny mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
    `(deny file-read* file-write* (subpath "${DATA_VOLUME}"))`,
    // The environment and arguments of other programs, which `kern.procargs2` gives to any program of the same user. All three rules are needed: on macOS 27
    // the first alone changed nothing, and neither did the other two alone. What runs in the same sandbox can still read each other's.
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    "(deny process-info*)",
    "(allow process-info* (target same-sandbox))",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow file-read-metadata)",
    '(allow file-read* (subpath "/bin") (subpath "/usr/bin"))',
    ...readable.map((place) => `(allow file-read* ${place})`),
    ...writable.map((folder) => `(allow file-read* file-write* (subpath ${folder}))`),
    // The folder itself stays: a link in its place would lead Klyro elsewhere after the run.
    ...writable.map((folder) => `(deny file-write-unlink (literal ${folder}))`),
    // The last rule that matches decides, so these stand after every rule that allows a write.
    ...policy.readOnly.map((path) => `(deny file-write* ${subpath(path)})`),
    // Otherwise the program could rename a folder above, change the file under its new name and rename the folder back.
    ...policy.between.map((folder) => `(deny file-write-unlink ${literal(folder)})`),
    ...(policy.startAny
      ? [
          '(allow file-read* (subpath "/sbin") (subpath "/usr/sbin") (subpath "/usr/libexec"))',
          `(allow process-exec file-map-executable ${[...SYSTEM_PROGRAMS.map((folder) => `(subpath "${folder}")`), ...readable, ...writable.map((folder) => `(subpath ${folder})`)].join(" ")})`,
        ]
      : []),
    ...policy.execute.map((path) => {
      const file = literal(path);
      return `(allow process-exec ${file})\n(allow file-read* file-map-executable ${file})`;
    }),
    ...(own === undefined ? [] : [own.node, own.file, own.manifest].map((path) => `(allow file-read* ${literal(path)})`)),
    ...(own?.libraries ?? []).flatMap(({ name, real }) => [...new Set([name, real])]).map((path) => `(allow file-read* file-map-executable ${literal(path)})`),
    ...[...services.map((one) => one.port), ownPort].filter((port) => port !== undefined).map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`),
    ...(ownPort === undefined ? [] : [`(allow network-bind network-inbound (local ip "localhost:${ownPort}"))`]),
  ].join("\n");
  return ["-p", profile, ...values.flatMap((value, index) => ["-D", `P${index}=${value}`]), ...command];
}
