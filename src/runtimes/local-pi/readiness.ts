import { z } from "zod";
import type { ProbeRun, RuntimeProbe } from "../types.js";
import { type LocalPiSettings, LOOPBACK_ENDPOINT } from "./settings.js";

/** A failure in Klyro's own words, safe to show: it never holds model output, a prompt or a program's own text. */
export class LocalPiError extends Error {}

/** Each readiness step's limit. */
export const READINESS_TIMEOUT_MS = 10_000;

/** The Pi versions a live run has shown to work. Another version is reported, never refused: `readReply` refuses a stream it does not know. */
export const KNOWN_PI_VERSIONS: readonly string[] = ["1.10.0"];

const KNOWN = `known to work with Pi ${KNOWN_PI_VERSIONS.join(", ")}`;

export const LOCAL_PI_INSTALL_HINTS: Readonly<Record<LocalPiSettings["server"], string>> = {
  rec: "install Rec and set up Pi through it",
  "openai-compatible": "install Pi: https://pi.dev",
};

/** What a readiness check found; `version` is Pi's `x.y.z`, null when it cannot be read or Rec keeps it to itself. */
export type LocalReadiness =
  | { readonly state: "missing"; readonly problem: string }
  | { readonly state: "not-ready"; readonly version: string | null; readonly problem: string }
  | { readonly state: "ready"; readonly version: string | null; readonly contextTokens: number | null; readonly note: string };

const RecStatus = z.object({ ready: z.literal(true), model: z.literal("flint"), endpoint: LOOPBACK_ENDPOINT, context: z.number().int().positive() });
const RecNotReady = z.object({ ready: z.literal(false) });
const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) });

/** `text` as JSON, or undefined: a parse error's message may quote the text, so it is dropped. */
function jsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const missing = (command: string, server: LocalPiSettings["server"]): LocalReadiness =>
  ({ state: "missing", problem: `${command} not found or not working; ${LOCAL_PI_INSTALL_HINTS[server]}` });

/**
 * Whether the configured server can take a prompt, without inference: Rec's
 * own status, or Pi's version and the server's model list. `timeoutMs` is
 * read before each step and may throw to end the check.
 */
export async function localReadiness(run: ProbeRun, local: LocalPiSettings, request: typeof fetch, timeoutMs: () => number = () => READINESS_TIMEOUT_MS): Promise<LocalReadiness> {
  return local.server === "rec" ? recReadiness(run, timeoutMs) : serverReadiness(run, local, request, timeoutMs);
}

async function recReadiness(run: ProbeRun, timeoutMs: () => number): Promise<LocalReadiness> {
  const notReady = (problem: string): LocalReadiness => ({ state: "not-ready", version: null, problem });
  const status = await run("rec", ["status"], { timeoutMs: timeoutMs() });
  if (status.code === 127) return missing("rec", "rec");
  if (status.code === 124) return notReady("`rec status` did not answer in time; check Rec");
  if (status.code !== 0) return notReady(`\`rec status\` exited ${status.code}; start Flint in Rec`);
  const answer = jsonOrUndefined(status.stdout);
  const server = RecStatus.safeParse(answer);
  if (server.success) {
    return { state: "ready", version: null, contextTokens: server.data.context, note: `Rec serves flint, context ${server.data.context} tokens; Rec picks its own Pi version, and Pi's start is not checked` };
  }
  return notReady(RecNotReady.safeParse(answer).success ? "Rec says Flint is not ready; start Flint in Rec" : "`rec status` gave an answer Klyro cannot read");
}

async function serverReadiness(run: ProbeRun, local: Extract<LocalPiSettings, { server: "openai-compatible" }>, request: typeof fetch, timeoutMs: () => number): Promise<LocalReadiness> {
  const pi = await run("pi", ["--version"], { timeoutMs: timeoutMs() });
  if (pi.code === 127) return missing("pi", local.server);
  const version = pi.code === 0 ? (/\b\d+\.\d+\.\d+\b/.exec(`${pi.stdout}\n${pi.stderr}`)?.[0] ?? null) : null;
  const notReady = (problem: string): LocalReadiness => ({ state: "not-ready", version, problem });
  if (pi.code === 124) return notReady("`pi --version` did not answer in time; check Pi");
  if (pi.code !== 0) return notReady(`\`pi --version\` exited ${pi.code}; run it yourself to see why`);
  const signal = AbortSignal.timeout(timeoutMs());
  let response: Response;
  try {
    response = await request(`${local.baseUrl}/models`, { redirect: "error", signal });
  } catch {
    return notReady(`no model server answers at ${local.baseUrl}; start it`);
  }
  if (!response.ok) return notReady(`the model server at ${local.baseUrl} answered HTTP ${response.status} for its model list`);
  const list = ModelList.safeParse(await response.json().catch(() => undefined));
  if (!list.success) return notReady(`the model server at ${local.baseUrl} gave a model list Klyro cannot read`);
  if (!list.data.data.some((model) => model.id === local.model)) return notReady(`the model server at ${local.baseUrl} does not list ${local.model}`);
  return { state: "ready", version, contextTokens: null, note: `${KNOWN}; ${local.baseUrl} lists ${local.model}` };
}

/** What to add to a failed run's error, so an owner sees a Pi version Klyro does not know. */
export const versionHint = (version: string | null): string => (version === null ? KNOWN : `Pi ${version}, ${KNOWN}`);

/** The readiness as a runtime probe: no sign-in and no version Klyro needs, so an unknown version is not a failure. */
export async function localProbe(run: ProbeRun, local: LocalPiSettings, request: typeof fetch): Promise<RuntimeProbe> {
  const found = await localReadiness(run, local, request);
  const probe = { requirement: null, versionOk: true, signedIn: null };
  switch (found.state) {
    case "missing":
      return { ...probe, installed: false, version: null, versionOk: null };
    case "not-ready":
      return { ...probe, installed: true, version: found.version, problem: found.problem };
    case "ready":
      return { ...probe, installed: true, version: found.version, note: found.note };
  }
}
