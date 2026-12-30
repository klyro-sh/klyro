import { describeTarget, type EnvironmentsSnapshot, type EnvironmentStore, EnvironmentsUnreadable } from "./environments/store.js";
import type { KlyroConfig } from "./config.js";
import type { CheckResult } from "./doctor.js";
import { parseAllowlist } from "./egress/allowlist.js";
import { inSession } from "./owner-only.js";
import type { Env } from "./paths.js";
import { ticketIdentity } from "./refs.js";
import { roleRefusal } from "./runtimes/capabilities.js";
import { CLAUDE_CODE_CONFIG_VARIABLE } from "./runtimes/credentials.js";
import { type KnownRuntime, roleRuntime } from "./runtimes/index.js";
import type { SecretStore } from "./secret-store/store.js";
import { namedFolderProblem } from "./sessions/credential-files.js";
import { DEFAULT_ALLOWED_DOMAINS, type SandboxSupport } from "./sessions/sandbox.js";
import { reaches, workerOutside, type WorkerLookup } from "./sessions/session-secrets.js";
import { safeText } from "./text.js";
import type { TrackRegistry } from "./tracks/registry.js";
import type { CheckFix } from "./web/shared-admin.js";

/**
 * Doctor's `environments` check (SPEC.md "Who gets secrets"): which workers get
 * no secrets and why, and what is wrong with an environment that is bound.
 * System > Health shows it over Tailscale too, so no detail holds a host, a
 * header, a variable, a value or a port, and of the store only names are read.
 */

export interface SecretsCheckDeps {
  readonly env: Env;
  /** Undefined when it cannot be read. */
  readonly config: KlyroConfig | undefined;
  readonly environments: Pick<EnvironmentStore, "snapshot">;
  readonly store: Pick<SecretStore, "list">;
  readonly tracks: Pick<TrackRegistry, "list">;
  /** Where `workerOutside` looks for running workers. */
  readonly sessions: WorkerLookup;
  readonly runtimeOf: (config: KlyroConfig, id: string) => KnownRuntime;
  /** The kept answer whether the runtime's sandbox can run here. */
  readonly readiness: (config: KlyroConfig, runtime: KnownRuntime) => Promise<SandboxSupport>;
  readonly settingLink: (key: string) => CheckFix;
}

type Result = Omit<CheckResult, "name">;
type Environment = EnvironmentsSnapshot["environments"][number];

interface Finding {
  readonly text: string;
  readonly fix?: CheckFix;
}

const MAX_FINDINGS = 8;
const SIGN_AGAIN = "correct or sign it again on the Environments page";

/** Something the check reads failed. The error itself is dropped: its text could hold anything. */
class Unchecked extends Error {}

async function reading<T>(what: string, read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof EnvironmentsUnreadable) throw error;
    throw new Unchecked(`could not be checked: ${what}`);
  }
}

const counts = ({ why }: { readonly why?: string }): boolean => why === undefined;

export async function checkSecrets(deps: SecretsCheckDeps): Promise<Result> {
  if (inSession(deps.env)) return { status: "ok", detail: "not checked in a Klyro session" };
  if (deps.config === undefined) return { status: "warn", detail: "not checked: the config cannot be read" };
  try {
    return await check(deps, deps.config);
  } catch (error) {
    if (error instanceof EnvironmentsUnreadable) return { status: "fail", detail: safeText(error.reason) };
    if (error instanceof Unchecked) return { status: "fail", detail: error.message };
    throw error;
  }
}

async function check(deps: SecretsCheckDeps, config: KlyroConfig): Promise<Result> {
  const snapshot = await reading("the environments", () => deps.environments.snapshot());
  const none: Result = { status: "ok", detail: "no environment is bound" };
  const all = snapshot.bindings.filter(({ environment }) => environment !== null);
  if (all.length === 0) return none;
  const tracks = new Set((await reading("the registered tracks", () => deps.tracks.list())).map(({ ref }) => ticketIdentity(ref)));
  // Nothing runs on a track that is not registered; a track can have tickets in any repo.
  const bindings = all.filter(({ kind, target }) => kind === "repo" || tracks.has(target));
  if (bindings.length === 0) return none;

  const byName = new Map(snapshot.environments.map((environment) => [environment.name, environment]));
  const there = bindings.flatMap((binding) => {
    const environment = byName.get(binding.environment ?? "");
    return environment === undefined ? [] : [{ place: describeTarget(binding), environment }];
  });
  const bound = [...new Set(there.map(({ environment }) => environment))];

  const findings: Finding[] = [
    ...(await withoutSecrets(deps, config, there)),
    ...bindings.flatMap((binding) => (binding.why === undefined ? [] : [{ text: `the binding of ${describeTarget(binding)} does not count: ${binding.why}; ${SIGN_AGAIN}` }])),
    ...(await environmentFindings(deps, config, bound)),
  ];
  return findings.length > 0 ? warning(findings) : inOrder(bound);
}

function warning(findings: readonly Finding[]): Result {
  const named = findings.slice(0, MAX_FINDINGS);
  const more = findings.length - named.length;
  // Two environments can lack a value for the same secret, which one command stores.
  const fixes = [...new Map(named.flatMap(({ fix }) => (fix === undefined ? [] : [[fix.command, fix] as const]))).values()];
  return {
    status: "warn",
    detail: `${named.map(({ text }) => safeText(text)).join("; ")}${more > 0 ? `; and ${more} more` : ""}`,
    ...(fixes.length > 0 ? { fixes } : {}),
  };
}

function inOrder(bound: readonly Environment[]): Result {
  const alone = bound.filter(({ entries }) => entries.length === 0).map(({ name }) => safeText(name));
  const [have, their] = alone.length === 1 ? ["has", "its"] : ["have", "their"];
  const commands = alone.length === 0 ? "" : `; ${alone.join(", ")} ${have} broker commands alone, so ${their} workers get no placeholder`;
  return { status: "ok", detail: `${bound.length} ${bound.length === 1 ? "environment" : "environments"} bound, all in order${commands}` };
}

/** The finding that names the workers without secrets and the first cause that holds, if one does. */
async function withoutSecrets(deps: SecretsCheckDeps, config: KlyroConfig, there: readonly { readonly place: string; readonly environment: Environment }[]): Promise<Finding[]> {
  if (there.length === 0) return [];
  const runtime = await reading("the workers' runtime", () => deps.runtimeOf(config, roleRuntime(config, "worker")));
  const finding = (places: typeof there, cause: string, setting?: string): Finding[] => [
    { text: `workers of ${places.map(({ place }) => place).join(", ")} get no secrets: ${cause}`, ...(setting !== undefined ? { fix: deps.settingLink(setting) } : {}) },
  ];

  const sandbox = await sandboxAtStart(deps, config, runtime);
  if (sandbox === "no start") return [];
  if (!config.sessions.network.egressProxy) return finding(there, "sessions.network.egressProxy is off", "sessions.network.egressProxy");
  if (runtime.security.egressProxy !== true) return finding(there, `${runtime.displayName} cannot use Klyro's egress proxy`);
  if (sandbox === "off") return finding(there, "sessions.sandbox.enabled is off", "sessions.sandbox.enabled");
  if (sandbox === "cannot run") return finding(there, "the sandbox cannot run here, and sessions.sandbox.whenUnavailable is guard-only; the sandbox check says why");

  // The other causes stop entries alone.
  const withEntry = there.filter(({ environment }) => environment.entries.some(counts));
  if (withEntry.length === 0) return [];
  const folder = namedFolderProblem(CLAUDE_CODE_CONFIG_VARIABLE, deps.env[CLAUDE_CODE_CONFIG_VARIABLE]);
  if (folder !== undefined) return finding(withEntry, folder);
  try {
    const outside = await workerOutside(deps.sessions, "", (id) => deps.runtimeOf(config, id));
    return outside === undefined ? [] : finding(withEntry, `${outside.name} runs, and its network does not go through Klyro's proxy; stop it, then start the others again`);
  } catch {
    return finding(withEntry, "Klyro could not tell whether a worker outside its proxy runs");
  }
}

/** What `sessionSecurityPolicy` (src/sessions/service.ts) makes of the sandbox at a worker's start. test/doctor-secrets.test.ts holds the two together. */
async function sandboxAtStart(deps: SecretsCheckDeps, config: KlyroConfig, runtime: KnownRuntime): Promise<"on" | "off" | "cannot run" | "no start"> {
  if (roleRefusal("worker", runtime, config) !== undefined) return "no start";
  const { enabled, whenUnavailable } = config.sessions.sandbox;
  if (!enabled) return "off";
  if (!runtime.capabilities.has("os-sandbox")) return "cannot run";
  const support = await reading("whether the sandbox can run here", () => deps.readiness(config, runtime));
  if (support.ok) return "on";
  return support.cause === "model-server" || runtime.security.sandboxRequired === true || whenUnavailable === "refuse" ? "no start" : "cannot run";
}

async function environmentFindings(deps: SecretsCheckDeps, config: KlyroConfig, bound: readonly Environment[]): Promise<Finding[]> {
  if (bound.length === 0) return [];
  const stored = new Set(await reading("the names in the secret store", () => deps.store.list()));
  const allowed = await reading("sessions.network.allow", () => parseAllowlist([...DEFAULT_ALLOWED_DOMAINS, ...config.sessions.network.allow]));

  return bound.flatMap(({ name, entries, commands }) => {
    const refused = (what: string, why: string | undefined): Finding[] => (why === undefined ? [] : [{ text: `${what} of ${name} does not count: ${why}; ${SIGN_AGAIN}` }]);
    const [secrets, brokers] = [entries.filter(counts), commands.filter(counts)];
    // Only names that count: those keep the rule for a secret's name, so the command is safe to copy.
    const used = new Set([...secrets.map(({ secret }) => secret), ...brokers.flatMap(({ variables }) => variables.map(({ secret }) => secret))]);
    return [
      ...entries.flatMap(({ secret, why }) => refused(`secret ${secret}`, why)),
      ...commands.flatMap(({ command, why }) => refused(`broker command ${command}`, why)),
      ...[...used].filter((secret) => !stored.has(secret)).map((secret) => ({ text: `secret ${secret} of ${name} has no value in the secret store`, fix: storeValue(secret) })),
      ...secrets
        .filter(({ hosts }) => hosts.some((host) => !reaches(allowed, host)))
        .map(({ secret }) => ({ text: `secret ${secret} of ${name} has a host that sessions.network.allow does not have; klyro env show ${name} lists its hosts` })),
      ...(secrets.length + brokers.length === 0 ? [{ text: `${name} has no secret or broker command that counts` }] : []),
    ];
  });
}

const storeValue = (secret: string): CheckFix => ({
  kind: "command",
  command: `klyro secret set ${secret}`,
  why: "stores the secret's value; only you may do that, in a terminal outside Klyro sessions",
});
