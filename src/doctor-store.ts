import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type After, type Clock, realAfter } from "./clock.js";
import type { CheckResult, CheckStatus } from "./doctor.js";
import { type CertificateProblem, certificateProblem } from "./egress/authority.js";
import { type CertificateRead, readCertificate } from "./egress/authority-files.js";
import { waitForProxy } from "./egress/ready.js";
import { type EgressFileRead, type EgressFileSystem, readEgressFile } from "./egress/session-file.js";
import { isNotFound } from "./fsutil.js";
import { inSession } from "./owner-only.js";
import type { Env } from "./paths.js";
import { Refusal } from "./refusal.js";
import type { SecretStore } from "./secret-store/store.js";
import { SAFE_NAME } from "./sessions/activity.js";
import { safeText } from "./text.js";

/**
 * Doctor's `secret store` and `egress proxy` checks (SPEC.md "The secret
 * store" and "The egress proxy"): whether the store opens, and whether the
 * proxy serves the sessions that use it. System > Health shows them over
 * Tailscale too, so no detail holds a value, a token, a host, a port or a
 * secret's name, nor the text of an error that is not the store's own refusal.
 */

type Result = Omit<CheckResult, "name">;

const NOT_CHECKED: Result = { status: "ok", detail: "not checked in a Klyro session" };

export interface StoreCheckDeps {
  readonly env: Env;
  readonly store: Pick<SecretStore, "list" | "readAll">;
  /** The folder the store is in: reads of one folder's store share an answer. */
  readonly configDir: string;
  /** Runs the time limit; `realAfter`, unless a test passes its own. */
  readonly after?: After;
  /** The reads that run now; those of this process, unless a test passes its own. */
  readonly reads?: Map<string, Promise<number>>;
}

const STORE_LIMIT_MS = 30_000;

/** The reads of a store that run now in this process, by config folder. Each gives only how many values there were. */
const readsNow = new Map<string, Promise<number>>();

/** Opens the store and counts its values, which are dropped at once. Calls while a read runs share it, so none queues behind another for the store's lock. */
function countValues({ store, configDir, reads = readsNow }: StoreCheckDeps): Promise<number> {
  const running = reads.get(configDir);
  if (running !== undefined) return running;
  const count = (async () => (await store.readAll()).size)().finally(() => reads.delete(configDir));
  reads.set(configDir, count);
  return count;
}

export async function checkSecretStore(deps: StoreCheckDeps): Promise<Result> {
  if (inSession(deps.env)) return NOT_CHECKED;
  const none: Result = { status: "ok", detail: "no secret is stored" };
  let cancel = (): void => {};
  try {
    if ((await deps.store.list()).length === 0) return none;
    const late = new Promise<"late">((resolve) => {
      cancel = (deps.after ?? realAfter)(STORE_LIMIT_MS, () => resolve("late"));
    });
    const count = await Promise.race([countValues(deps), late]);
    if (count === "late") {
      return { status: "fail", detail: "the secret store did not answer in 30 seconds; the keychain may wait for you to unlock it, or another Klyro command uses the store" };
    }
    // The last one can have been removed since the names were read.
    return count === 0 ? none : { status: "ok", detail: count === 1 ? "1 secret stored, and the key in the keychain opens it" : `${count} secrets stored, and the key in the keychain opens them` };
  } catch (error) {
    return { status: "fail", detail: error instanceof Refusal ? safeText(error.message) : "the secret store could not be read" };
  } finally {
    cancel();
  }
}

export interface ProxyCheckDeps {
  readonly env: Env;
  readonly stateDir: string;
  readonly logsDir: string;
  /** `sessions.network.egressProxy`. */
  readonly egressProxy: boolean;
  readonly clock: Clock;
  /** `proxyAnswers`, unless a test passes its own. */
  readonly answers?: (port: number) => Promise<boolean>;
  readonly files?: EgressFileSystem;
}

const MAX_FINDINGS = 5;
/** The proxy scans the sessions' files every second, and makes a new certificate after a restore changed a session's hosts. */
const SECOND_LOOK_MS = 3_000;

interface Finding {
  readonly status: Exclude<CheckStatus, "ok">;
  readonly text: string;
}

/** `error` is one of the machine, such as too many open files. Its text is dropped. */
type SessionFile = EgressFileRead | { readonly kind: "error" };
type GoodFile = Extract<EgressFileRead, { kind: "ok" }>;

/** What is wrong with a session's certificate, or that this could not be checked. */
type CertificateFault = { readonly kind: "problem"; readonly word: CertificateProblem | Exclude<CertificateRead["kind"], "text"> } | { readonly kind: "unchecked" };

/** What one look at a session with an egress file found. */
interface Look {
  readonly session: string;
  readonly file: Exclude<SessionFile, { kind: "missing" }>;
  /** Only for a good file: whether the proxy answers on its port. */
  readonly answers?: boolean;
  /** Only for a good file with secrets: what is wrong with its certificate, if anything is. */
  readonly certificate?: CertificateFault | undefined;
}

const readFile = (deps: ProxyCheckDeps, session: string): Promise<SessionFile> => readEgressFile(deps.stateDir, session, deps.files).catch(() => ({ kind: "error" }));

async function certificateOf(deps: ProxyCheckDeps, session: string, { secrets }: GoodFile): Promise<CertificateFault | undefined> {
  if (secrets === undefined) return undefined;
  try {
    const read = await readCertificate(deps.stateDir, session);
    const word = read.kind === "text" ? certificateProblem(read.text, secrets.hosts, deps.clock.now()) : read.kind;
    return word === undefined ? undefined : { kind: "problem", word };
  } catch {
    return { kind: "unchecked" };
  }
}

async function firstLook(deps: ProxyCheckDeps, session: string): Promise<Look | undefined> {
  const file = await readFile(deps, session);
  if (file.kind === "missing") return undefined;
  if (file.kind !== "ok") return { session, file };
  const { clock, answers: asked } = deps;
  const answers = await waitForProxy({ port: file.port, clock, ...(asked === undefined ? {} : { answers: asked }) });
  return { session, file, answers, certificate: await certificateOf(deps, session, file) };
}

/** Looks again at a session with a finding; undefined when it was stopped since, and `started` when it was started anew, so that nobody looked at it as it is now. */
async function secondLook(deps: ProxyCheckDeps, first: Look): Promise<Look | "started" | undefined> {
  const { session, file: before } = first;
  const file = await readFile(deps, session);
  if (file.kind === "missing") return undefined;
  // Nobody asked this session's port, so a file that can be read by now proves nothing.
  if (before.kind === "error") return first;
  if (file.kind === "error") return first.certificate === undefined ? first : { ...first, certificate: { kind: "unchecked" } };
  if (file.kind === "bad") return { session, file };
  if (before.kind === "bad" || file.port !== before.port || file.secrets?.environment !== before.secrets?.environment) return "started";
  return first.certificate === undefined ? first : { ...first, file, certificate: await certificateOf(deps, session, file) };
}

function findingsOf({ session, file, answers, certificate }: Look, logsDir: string): Finding[] {
  const name = safeText(session);
  const unchecked: Finding = { status: "warn", text: `${name} could not be checked` };
  if (file.kind === "error") return [unchecked];
  if (file.kind === "bad") return [{ status: "warn", text: `the egress file of ${name} is bad (${file.reason})` }];
  const findings: Finding[] = [];
  if (answers !== true) {
    findings.push({ status: "fail", text: `the proxy does not answer for ${name}, so its commands have no network; run klyro install, and see ${join(logsDir, "egress.out.log")}` });
  }
  if (certificate?.kind === "unchecked") findings.push(unchecked);
  else if (certificate !== undefined) findings.push({ status: "warn", text: `the certificate of ${name} is ${certificate.word}; stop the session and start its ticket again` });
  return findings;
}

/** The names of the sessions' folders that the proxy looks at too. */
async function sessionNames(stateDir: string): Promise<string[]> {
  try {
    return (await readdir(join(stateDir, "sessions"))).filter((name) => SAFE_NAME.test(name)).sort();
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/** Looks at every session with an egress file, whatever the setting says: the proxy's job stays while one is left. */
export async function checkEgressProxy(deps: ProxyCheckDeps): Promise<Result> {
  if (inSession(deps.env)) return NOT_CHECKED;
  let sessions: string[];
  try {
    sessions = await sessionNames(deps.stateDir);
  } catch {
    return { status: "fail", detail: "the sessions could not be listed" };
  }
  const found = (look: Look): Finding[] => findingsOf(look, deps.logsDir);

  const first = (await Promise.all(sessions.map((session) => firstLook(deps, session)))).filter((look) => look !== undefined);
  if (first.some(({ certificate }) => certificate !== undefined)) await deps.clock.sleep(SECOND_LOOK_MS);
  const left = (await Promise.all(first.map((look) => (found(look).length === 0 ? look : secondLook(deps, look))))).filter((look) => look !== undefined);
  const looks = left.filter((look) => look !== "started");

  const findings = looks.flatMap(found);
  if (findings.length > 0) return worst(findings);
  if (left.length === 0) return { status: "ok", detail: deps.egressProxy ? "on; no session uses it now" : "off (sessions.network.egressProxy)" };
  return { status: "ok", detail: `${deps.egressProxy ? "on" : "off for new workers"}; answers for ${looks.length} ${looks.length === 1 ? "session" : "sessions"}` };
}

function worst(findings: readonly Finding[]): Result {
  const failed = findings.filter(({ status }) => status === "fail");
  const named = [...failed, ...findings.filter(({ status }) => status !== "fail")].slice(0, MAX_FINDINGS);
  const more = findings.length - named.length;
  return { status: failed.length > 0 ? "fail" : "warn", detail: `${named.map(({ text }) => text).join("; ")}${more > 0 ? `; and ${more} more` : ""}` };
}
