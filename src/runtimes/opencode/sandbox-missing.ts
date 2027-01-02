/**
 * What the sandbox Klyro supplies gives as `stderr`, with the code
 * `SANDBOX_NOT_FOUND`, when its own program is missing. ./run.ts and
 * ./ripgrep.ts tell that apart from a program inside that is missing.
 */
const SANDBOX_MISSING = /^(?:bwrap|\/usr\/bin\/sandbox-exec|\/(?:.*\/)?bwrap): not found$/;

export function saysSandboxMissing(stderr: string): boolean {
  return SANDBOX_MISSING.test(stderr);
}
