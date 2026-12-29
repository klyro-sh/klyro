import type { Runner } from "../exec.js";

/**
 * The OS sandbox probe (Seatbelt, bubblewrap and socat). A leaf module:
 * src/sessions/sandbox.ts re-exports it, and each runtime's readiness check
 * (src/runtimes/claude-code/sandbox.ts) imports it from here, so neither
 * imports the other.
 */

export interface SandboxSupport {
  readonly ok: boolean;
  readonly detail: string;
  /** Set when the sandbox passed and the runtime's model server on this machine did not: `detail` is then about that server. */
  readonly cause?: "model-server";
}

/** Whether Claude Code's Bash sandbox can run here: Seatbelt on macOS, bubblewrap and socat on Linux. */
export async function sandboxSupport(platform: NodeJS.Platform, run: Runner): Promise<SandboxSupport> {
  if (platform === "darwin") {
    const probe = await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeoutMs: 10_000 });
    return probe.code === 0
      ? { ok: true, detail: "Seatbelt (sandbox-exec) works" }
      : { ok: false, detail: "sandbox-exec does not run, so Claude Code cannot sandbox Bash" };
  }
  if (platform === "linux") {
    const missing: string[] = [];
    if ((await run("bwrap", ["--version"], { timeoutMs: 10_000 })).code !== 0) missing.push("bubblewrap");
    if ((await run("socat", ["-V"], { timeoutMs: 10_000 })).code !== 0) missing.push("socat");
    return missing.length === 0
      ? { ok: true, detail: "bubblewrap and socat found" }
      : { ok: false, detail: `${missing.join(" and ")} missing; install them (e.g. \`sudo apt-get install bubblewrap socat\`) so Claude Code can sandbox Bash` };
  }
  return { ok: false, detail: `Claude Code has no Bash sandbox on ${platform}` };
}
