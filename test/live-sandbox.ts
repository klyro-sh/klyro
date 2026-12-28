/**
 * What test/process-sandbox-live.test.ts does where the system refuses any
 * sandbox. Not a test file itself: test/live-sandbox.test.ts tests it.
 */

/** Set to `required` where a sandbox must start, as CI's job on Linux does: a refusal then fails the tests instead of skipping them. */
export const LIVE_VARIABLE = "KLYRO_SANDBOX_LIVE";

export type LiveChoice = { readonly do: "run" } | { readonly do: "skip" | "fail"; readonly reason: string };

/** `refusal`: why a sandbox started without Klyro's module failed; undefined when it started. */
export function liveChoice(setting: string | undefined, refusal: string | undefined): LiveChoice {
  if (refusal === undefined) return { do: "run" };
  return { do: setting === "required" ? "fail" : "skip", reason: refusal };
}

/** The refusal in a finished try of the system's own sandbox, with that program's own error. */
export function refusalOf(program: string, tried: { readonly status: number | null; readonly signal: NodeJS.Signals | null; readonly stderr: string | null; readonly error?: Error | undefined }): string | undefined {
  if (tried.status === 0) return undefined;
  const said = cut((tried.stderr ?? "").trim()) || tried.error?.message || endOf(tried.status, tried.signal);
  return `${program} cannot start a sandbox here, also without Klyro: ${said}`;
}

/** How a program ended, for the log. */
export const endOf = (code: number | null, signal: NodeJS.Signals | null) => (signal === null ? `exit code ${code}` : `ended by ${signal}`);

const MOST = 2_000;

/** Text for the log, at a fixed length at most. */
export const cut = (text: string) => (text.length > MOST ? `${text.slice(0, MOST)}… (cut)` : text);
