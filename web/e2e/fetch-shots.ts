/**
 * `./zuke webshots`: copies the screenshots the newest ci.yml run of HEAD
 * uploaded (its `webshots` artifact) into web/e2e/screenshots/, so a worker on
 * macOS commits baselines made on Linux in CI.
 *
 * With `--from <dir>` it runs no `gh` command and picks from a folder that
 * holds the unpacked artifact. A Klyro worker, whose sandbox closes gh's
 * sign-in, gets one with `klyro worker artifact <run> webshots` and `unzip`;
 * anyone else with `gh run download`. Either way a file reaches
 * the checkout only through `pickShots`, and nothing from the download runs.
 *
 * Node runs this file with type stripping, so relative imports use `.ts`.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expectedShots, MAX_SHOT_BYTES, pickShots, readShotFile, SHOT_PATHS, shotProblem } from "./screenshots.ts";

export interface FetchDeps {
  readonly root: string;
  readonly from?: string;
  exec(command: string, args: string[]): Promise<{ code: number; stdout: string }>;
  log(line: string): void;
}

/** The first gh whose `gh run download` unzips safely: 2.63.1 fixed a path traversal there. */
const MIN_GH: readonly [number, number, number] = [2, 63, 1];

const RunList = z.array(
  z.object({ databaseId: z.number().int().positive(), status: z.string(), conclusion: z.string(), headSha: z.string() }),
);

function atLeast(version: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    const v = version[i] ?? 0;
    const m = min[i] ?? 0;
    if (v !== m) return v > m;
  }
  return true;
}

async function output(deps: FetchDeps, command: string, args: string[], what: string): Promise<string> {
  const { code, stdout } = await deps.exec(command, args);
  if (code !== 0) throw new Error(`webshots: ${what} failed (exit ${code})`);
  return stdout.trim();
}

/** Copies the usable screenshots of a CI run of HEAD, or of `deps.from`, into web/e2e/screenshots/. */
export async function fetchShots(deps: FetchDeps): Promise<void> {
  const sha = await output(deps, "git", ["rev-parse", "HEAD"], "git rev-parse HEAD");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("webshots: git rev-parse HEAD gave unexpected output");

  let tmp: string | undefined;
  try {
    let dir: string;
    let source: string;
    if (deps.from !== undefined) {
      dir = deps.from;
      source = dir;
    } else {
      const { code, stdout } = await deps.exec("gh", ["--version"]);
      if (code !== 0) {
        throw new Error(
          "webshots: gh does not start; install gh 2.63.1 or later. In a Klyro worker's sandbox, run klyro worker artifact <run> webshots, " +
            "then the unzip command it prints, then ./zuke webshots --from <folder>, each as its own command",
        );
      }
      const match = /^gh version (\d+)\.(\d+)\.(\d+)/.exec(stdout.split("\n")[0] ?? "");
      if (match === null) throw new Error("webshots: gh --version gave unexpected output");
      const version = [Number(match[1]), Number(match[2]), Number(match[3])];
      if (!atLeast(version, MIN_GH)) throw new Error(`webshots: gh ${version.join(".")} is too old; update to ${MIN_GH.join(".")} or later`);

      const branch = await output(deps, "git", ["rev-parse", "--abbrev-ref", "HEAD"], "git rev-parse --abbrev-ref HEAD");
      if (branch === "HEAD") throw new Error("webshots: HEAD is detached; check out the PR branch");

      const list = await deps.exec("gh", [
        "run",
        "list",
        "--workflow",
        "ci.yml",
        "--event",
        "pull_request",
        "--branch",
        branch,
        "--commit",
        sha,
        "--limit",
        "1",
        "--json",
        "databaseId,status,conclusion,headSha",
      ]);
      if (list.code !== 0) throw new Error(`webshots: gh run list failed (exit ${list.code}); is gh logged in?`);
      let runs: z.infer<typeof RunList>;
      try {
        runs = RunList.parse(JSON.parse(list.stdout));
      } catch {
        throw new Error("webshots: gh run list gave unexpected output");
      }
      const run = runs[0];
      if (run === undefined) throw new Error(`webshots: no ci.yml run for ${sha.slice(0, 7)}; push and wait for CI`);
      const id = run.databaseId;
      if (run.headSha !== sha) throw new Error(`webshots: ci.yml run ${id} is for another commit`);
      if (run.status !== "completed") throw new Error(`webshots: ci.yml run ${id} has not finished (${run.status}); run again when its Web checks job ends`);

      const base = await output(deps, "gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], "gh repo view");
      const head = await output(deps, "gh", ["api", `repos/{owner}/{repo}/actions/runs/${id}`, "--jq", ".head_repository.full_name"], "gh api");
      if (base === "" || base.toLowerCase() !== head.toLowerCase()) throw new Error(`webshots: run ${id} is from a fork`);

      tmp = await mkdtemp(join(tmpdir(), "klyro-webshots-"));
      const download = await deps.exec("gh", ["run", "download", String(id), "--name", "webshots", "--dir", tmp]);
      if (download.code !== 0) {
        throw new Error(
          `webshots: run ${id} has no webshots artifact: its screenshots matched, or the Web checks job stopped before them. ` +
            `If neither is so, the download failed (an artifact past its 7 days, the network or gh's sign-in): run gh run download ${id} --name webshots yourself to see gh's reason`,
        );
      }
      dir = tmp;
      source = `run ${id}`;
    }

    const { picked, refused } = await pickShots(dir, expectedShots(SHOT_PATHS));
    for (const r of refused) deps.log(`webshots: refused ${r}`);
    if (picked.length === 0) throw new Error(`webshots: ${source} left no usable screenshot`);
    const target = join(deps.root, "web", "e2e", "screenshots");
    await mkdir(target, { recursive: true });
    for (const file of picked) {
      // The bytes written are checked again: the file could change between picking and copying.
      const bytes = await readShotFile(join(dir, file), MAX_SHOT_BYTES);
      const problem = shotProblem(file, bytes);
      if (problem !== undefined) throw new Error(`webshots: ${file} changed after it was checked: ${problem}`);
      await writeFile(join(target, file), bytes);
      deps.log(`webshots: wrote web/e2e/screenshots/${file}`);
    }
    deps.log(`webshots: ${picked.length} screenshot(s) from ${source}; commit web/e2e/screenshots/`);
  } finally {
    if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  }
}

/** Runs a program without a shell; a non-zero exit comes back in `code`. */
function run(command: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: process.cwd(), maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error === null) return resolve({ code: 0, stdout });
      const code = typeof error.code === "number" ? error.code : 127;
      resolve({ code, stdout });
    });
  });
}

if (import.meta.main) {
  const at = process.argv.indexOf("--from");
  const from = at === -1 ? undefined : process.argv[at + 1];
  if (at !== -1 && (from === undefined || from === "")) {
    console.error("webshots: --from needs a folder");
    process.exitCode = 1;
  } else {
    try {
      await fetchShots({
        root: process.cwd(),
        ...(from === undefined ? {} : { from }),
        exec: run,
        log: (line) => console.log(line),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
