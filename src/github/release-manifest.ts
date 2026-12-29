import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner } from "../exec.js";
import { KLYRO_REPO } from "../pipeline/sensitive-paths.js";
import { firstOutputLine, quoted } from "../release-git.js";
import { withRunFolder } from "../run-folder.js";

/**
 * The manifest of dist/ that a release of Klyro published, for the `build`
 * check of `klyro verify`. The file is untrusted until `gh attestation verify`
 * says that Klyro's release workflow made it from the release's own tag and
 * commit, with the conditions of docs/releasing.md ("Check a release"); it is
 * opened only then, and its text is still parsed strictly. The repository and
 * the host are fixed: neither the clone nor the environment chooses them.
 */

const GH_TIMEOUT_MINUTES = 2;
const GH_TIMEOUT_MS = GH_TIMEOUT_MINUTES * 60_000;
const MAX_MANIFEST_MIB = 5;
const MAX_MANIFEST_BYTES = MAX_MANIFEST_MIB * 1024 * 1024;

export interface ConfirmedRelease {
  readonly tag: string;
  readonly commit: string;
}

export interface ReleaseManifestDeps {
  readonly run: Runner;
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The SHA-256, in hex, of each file by its path in dist/. */
export type DistManifest = ReadonlyMap<string, string>;

/** The manifest that `release` published, or why there is none to compare with. */
export async function releaseManifest(deps: ReleaseManifestDeps, { tag, commit }: ConfirmedRelease): Promise<DistManifest | string> {
  const name = `klyro-${tag}-dist.sha256`;
  return withRunFolder(deps.stateDir, "verify", async (dir) => {
    const gh = ghIn(deps, dir);
    const file = join(dir, name);
    const download = await gh(["release", "download", tag, "--repo", KLYRO_REPO, "--pattern", name, "--dir", dir]);
    if (download !== undefined) return `could not download ${name}: ${download}`;
    const provenance = await gh([
      "attestation",
      "verify",
      file,
      "--repo",
      KLYRO_REPO,
      "--signer-workflow",
      `${KLYRO_REPO}/.github/workflows/release.yml`,
      "--source-ref",
      `refs/tags/${tag}`,
      "--source-digest",
      commit,
      "--deny-self-hosted-runners",
    ]);
    if (provenance !== undefined) return `the provenance of ${name} is not verified: ${provenance}`;
    const info = await lstat(file);
    if (!info.isFile()) return `${name} is no regular file`;
    if (info.size > MAX_MANIFEST_BYTES) return `${name} is larger than ${MAX_MANIFEST_MIB} MiB`;
    const parsed = parseManifest(await readFile(file));
    return typeof parsed === "string" ? `${name} cannot be used: ${parsed}` : parsed;
  });
}

/** Runs `gh` in `dir`; why it did not succeed, or undefined when it did. */
function ghIn({ run, env }: ReleaseManifestDeps, dir: string): (args: readonly string[]) => Promise<string | undefined> {
  return async (args) => {
    const result = await run("gh", args, { cwd: dir, env: { ...env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" }, timeoutMs: GH_TIMEOUT_MS });
    if (result.code === 0) return undefined;
    if (result.code === 127) return "gh not found";
    if (result.code === 124) return `gh gave no answer within ${GH_TIMEOUT_MINUTES} minutes`;
    return quoted(firstOutputLine(result.stderr) ?? `gh exited with ${result.code}`);
  };
}

const LINE = /^([0-9a-f]{64}) {2}([^\\\p{Cc}]+)$/u;

/** A path that stays in dist/, in the one form a walk gives it: no part is empty, `.` or `..`. */
const isInside = (path: string): boolean => path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** The files of a manifest in the form `distManifest` of build.ts writes, or which line is not in it. */
export function parseManifest(bytes: Uint8Array): DistManifest | string {
  let text: string;
  try {
    // A byte order mark stays, so that the first line does not match.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return "it is not UTF-8 text";
  }
  if (text === "") return "it is empty";
  const files = new Map<string, string>();
  for (const [i, line] of text.replace(/\n$/, "").split("\n").entries()) {
    const [, hash, path] = LINE.exec(line) ?? [];
    if (hash === undefined || path === undefined || !isInside(path)) return `line ${i + 1} is not a hash and the path of a file in dist/`;
    if (files.has(path)) return `line ${i + 1} names a path a second time`;
    files.set(path, hash);
  }
  return files;
}
