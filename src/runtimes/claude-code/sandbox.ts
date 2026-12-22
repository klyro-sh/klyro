import type { Runner } from "../../exec.js";
import { type SandboxSupport, sandboxSupport } from "../../sessions/os-sandbox.js";

/** Claude Code version that has every key its rendered settings use (blockWritesOutsideWorkingDirectories). */
export const MIN_CLAUDE_VERSION: readonly [number, number, number] = [2, 1, 314];

/**
 * Whether a worker can get the sandbox Klyro asks for: the OS sandbox runs,
 * and Claude Code is new enough to honour every key (an older one would
 * ignore `strictAllowlist` or `blockWritesOutsideWorkingDirectories`
 * without a word).
 */
export async function claudeSandboxReadiness(platform: NodeJS.Platform, run: Runner, claude: string): Promise<SandboxSupport> {
  const support = await sandboxSupport(platform, run);
  if (!support.ok) return support;
  const result = await run(claude, ["--version"], { timeoutMs: 15_000 });
  const version = parseClaudeVersion(result.stdout);
  if (version === undefined) return { ok: false, detail: `could not read Claude Code's version from \`${claude} --version\`` };
  if (!versionAtLeast(version, MIN_CLAUDE_VERSION)) {
    return { ok: false, detail: `Claude Code ${version.join(".")} is older than ${MIN_CLAUDE_VERSION.join(".")}, which Klyro's sandbox settings need; update it` };
  }
  return { ok: true, detail: `${support.detail}; Claude Code ${version.join(".")}` };
}

/** Reads `claude --version` output ("2.1.336 (Claude Code)"); undefined when it cannot. */
export function parseClaudeVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(version: readonly [number, number, number], min: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    const a = version[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}
