import { userInfo } from "node:os";
import { join } from "node:path";
import { type Clock, systemClock } from "../../clock.js";
import type { Runner } from "../../exec.js";
import { type Env, resolvePaths } from "../../paths.js";
import { sandboxHolds } from "../../platform/process-sandbox.js";
import { Refusal } from "../../refusal.js";
import { RunFolderError, withRunFolder } from "../../run-folder.js";
import { DEFAULT_TEMP_ROOTS, safeCommand, safePath, sessionWritableRoots } from "../../runtime-command.js";
import type { SecretStore } from "../../secret-store/store.js";
import { safeText } from "../../text.js";
import { DEFAULT_SCREEN_READER } from "../default-screen.js";
import type { AgentRuntime, AskInput, AskIsolation, AskResult, ProbeRun, RuntimeProbe } from "../types.js";
import { versionBelow } from "../verdict.js";
import { OPENCODE_CREDENTIAL_PATHS } from "./credentials.js";
import { OPENCODE_SOURCE_VERSION } from "./preview.js";
import { openCodeManagedPaths, refuseManaged, runOpenCode } from "./run.js";
import { OPENCODE_CAPABILITIES, OPENCODE_CATALOG, type OpenCodeProvider, type OpenCodeSettings } from "./settings.js";

/** The release whose source the run is written from, and the first one that may work otherwise. */
const MIN_VERSION = OPENCODE_SOURCE_VERSION;
const NEXT_MAJOR = 3;
const REQUIREMENT = `${MIN_VERSION} or newer, below ${NEXT_MAJOR}.0.0`;
const VERSION_TIMEOUT_MS = 15_000;

const INSTALL_HINT = `install OpenCode ${REQUIREMENT}, in a folder no session can write, or set \`command\` to its full path`;
const SYSTEM = "Answer the message from its text alone. You have no tools.";
const STORE_UNREADABLE = "Klyro could not read its secret store";

export interface OpenCodeProgramSearch {
  readonly command: string;
  /** The caller's `PATH`. */
  readonly path: string | undefined;
  /** The account's home folder. */
  readonly home: string;
  readonly stateDir: string;
  /** `sessions.sandbox.writable`. */
  readonly writable: readonly string[];
  /** The runtime's id, for a refusal. */
  readonly id: string;
}

/** What a test replaces; the real ones when left out. */
export interface OpenCodeParts {
  readonly findProgram?: typeof findOpenCode;
  readonly runOpenCode?: typeof runOpenCode;
  /** Throws when a managed configuration exists or cannot be ruled out. */
  readonly refuseManaged?: () => Promise<void>;
  readonly sandboxHolds?: typeof sandboxHolds;
}

/** What the runtime takes from its caller. Without the first three it takes this process's own. */
export interface OpenCodeDeps {
  /** Holds the `PATH` the probe searches; an ask searches its own. */
  readonly env?: Env | undefined;
  readonly home?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly clock?: Pick<Clock, "now"> | undefined;
  /** `sessions.sandbox.writable`; `resolveRuntime` fills it in from the config. */
  readonly writable?: readonly string[] | undefined;
  /** The owner's secrets: `probe` lists the names, and only an ask reads a value. */
  readonly secrets?: Pick<SecretStore, "list" | "read"> | undefined;
  readonly openCode?: OpenCodeParts | undefined;
}

export interface OpenCodeRuntime extends AgentRuntime {
  readonly kind: "opencode";
}

/** The program file to start, never one a session could have planted, or why there is none. */
export async function findOpenCode({ command, path, home, stateDir, writable, id }: OpenCodeProgramSearch): Promise<{ readonly file: string } | { readonly reason: string }> {
  const roots = await sessionWritableRoots({ cwd: stateDir, stateDir, home, tempRoots: DEFAULT_TEMP_ROOTS, writable });
  return safeCommand(command, await safePath(path, roots), roots, id);
}

/** What `--version` said: `failed` when the call failed, null for output Klyro cannot read. */
type VersionRead = "failed" | string | null;

/** Runs outside the sandbox with an environment built from nothing, since OpenCode makes its folders at every start. */
async function readVersion(run: ProbeRun, file: string, stateDir: string, timeoutMs: number): Promise<VersionRead> {
  return withRunFolder(stateDir, "opencode", async (folder) => {
    const env = {
      HOME: folder,
      XDG_DATA_HOME: folder,
      XDG_CACHE_HOME: folder,
      XDG_CONFIG_HOME: folder,
      XDG_STATE_HOME: folder,
      TMPDIR: folder,
      PATH: "/usr/bin:/bin",
      NO_COLOR: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    };
    const result = await run(file, ["--version"], { cwd: folder, env, timeoutMs }).catch(() => undefined);
    if (result === undefined || result.code !== 0) return "failed";
    return /^opencode\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?)$/.exec(result.stdout.trim())?.[1] ?? null;
  });
}

function versionFit(version: string): "ok" | "too-old" | "too-new" {
  // By the major number, so that a prerelease of the next one is too new as well.
  if (Number(version.split(".", 1)[0]) >= NEXT_MAJOR) return "too-new";
  return versionBelow(version, MIN_VERSION) ? "too-old" : "ok";
}

const noSecretText = (name: string) => `no secret is named ${name}; store the key with klyro secret set ${name}`;

/** Why an ask did not reach `runOpenCode`: a text in Klyro's own words. */
class NotStarted extends Error {}

/** The key, or why there is none. An error that is no `Refusal` could quote a value, so it is dropped. */
async function readKey(secrets: OpenCodeDeps["secrets"], name: string): Promise<string> {
  if (secrets === undefined) throw new NotStarted(STORE_UNREADABLE);
  let key: string | undefined;
  try {
    key = await secrets.read(name);
  } catch (error) {
    throw new NotStarted(error instanceof Refusal ? safeText(error.message) : STORE_UNREADABLE);
  }
  if (key === undefined) throw new NotStarted(noSecretText(name));
  return key;
}

/** What the store says of the key by its name alone: a problem, a note, or nothing. */
async function keyState(secrets: OpenCodeDeps["secrets"], { secret }: OpenCodeProvider): Promise<Pick<RuntimeProbe, "problem" | "note">> {
  if (secrets === undefined) return { note: `Klyro did not look for the key ${secret} here; klyro doctor does` };
  try {
    return (await secrets.list()).includes(secret) ? {} : { problem: noSecretText(secret) };
  } catch {
    return { problem: `Klyro could not list its secret store, so it cannot tell whether the key ${secret} is there; klyro secret list says why` };
  }
}

/** Other systems have no sandbox either, which `sandboxHolds` says. */
async function refuseManagedHere(): Promise<void> {
  const { platform } = process;
  if (platform === "darwin" || platform === "linux") await refuseManaged(() => openCodeManagedPaths(platform));
}

function unsupported(): never {
  throw new Error("OpenCode supports one-shot requests only");
}

/**
 * The `opencode` runtime under `id`: a one-shot ask with the owner's own API
 * key, its probe and the check of its isolation. Every session member
 * refuses. Written from the source of OpenCode v2.6.7; no real OpenCode has
 * run it.
 */
export function openCodeRuntime(id: string, { command, provider }: OpenCodeSettings, deps: OpenCodeDeps = {}): OpenCodeRuntime {
  const { clock = systemClock, writable = [], secrets, openCode: parts = {} } = deps;
  const ownStateDir = () => deps.stateDir ?? resolvePaths().stateDir;
  const find = (path: string | undefined) =>
    (parts.findProgram ?? findOpenCode)({ command, path, home: deps.home ?? userInfo().homedir, stateDir: ownStateDir(), writable, id });

  async function ask(run: Runner, input: AskInput): Promise<AskResult> {
    if (input.model !== null && input.model !== provider.model) throw new NotStarted(`it runs only its configured model, ${provider.model}`);
    const deadline = clock.now() + input.timeoutMs;
    const remaining = () => {
      const ms = deadline - clock.now();
      if (ms <= 0) throw new NotStarted(`the time limit of ${input.timeoutMs / 1000} s passed`);
      return ms;
    };
    const stateDir = ownStateDir();
    const program = await find(input.env.PATH);
    if ("reason" in program) throw new NotStarted(safeText(program.reason));
    const version = await readVersion(run, program.file, stateDir, Math.min(VERSION_TIMEOUT_MS, remaining()));
    // First, since a call cut short by the ask's own limit says nothing about the version.
    remaining();
    if (version === "failed" || version === null) throw new NotStarted("Klyro could not read its version");
    if (versionFit(version) !== "ok") throw new NotStarted(`OpenCode ${version} is not a version Klyro can use: it needs ${REQUIREMENT}`);
    const key = await readKey(secrets, provider.secret);
    const { api, model } = provider;
    return (parts.runOpenCode ?? runOpenCode)({ command: program.file, api, model, key, system: SYSTEM, prompt: input.prompt, read: null, stateDir, timeoutMs: remaining() });
  }

  async function probe(run: ProbeRun): Promise<RuntimeProbe> {
    const missing: RuntimeProbe = { installed: false, version: null, requirement: REQUIREMENT, versionOk: null, signedIn: null };
    const program = await find((deps.env ?? process.env).PATH);
    if ("reason" in program) return missing;
    const version = await readVersion(run, program.file, ownStateDir(), VERSION_TIMEOUT_MS);
    if (version === "failed") return missing;
    const fit = version === null ? null : versionFit(version);
    return {
      installed: true,
      version,
      requirement: REQUIREMENT,
      // Never false for a version that is too new: that is worded "too old".
      versionOk: fit === null || fit === "too-new" ? null : fit === "ok",
      signedIn: null,
      ...(fit === "too-new" ? { problem: `Klyro knows OpenCode ${NEXT_MAJOR - 1} only` } : await keyState(secrets, provider)),
    };
  }

  return {
    id,
    kind: "opencode",
    displayName: "OpenCode",
    command,
    catalog: OPENCODE_CATALOG,
    capabilities: OPENCODE_CAPABILITIES,
    screen: DEFAULT_SCREEN_READER,
    hooks: { event: unsupported, reply: unsupported },
    delivery: { rulesAppendix: null, plan: unsupported, prepare: unsupported },
    launchArgs: unsupported,
    launchOptions: unsupported,
    promptArgs: unsupported,
    parseLaunchArgs: () => undefined,
    security: { credentialPaths: OPENCODE_CREDENTIAL_PATHS, render: unsupported, sandboxReadiness: unsupported },
    installHint: INSTALL_HINT,
    signInArgs: null,
    probe,
    async askIsolation(_run, _env, { stateDir, configDir }): Promise<AskIsolation> {
      try {
        await (parts.refuseManaged ?? refuseManagedHere)();
      } catch (error) {
        return { status: "fail", detail: error instanceof Error ? error.message : String(error) };
      }
      // The check makes files and ports of its own: only which fields are there, and what is in `execute`, is an ask's.
      const folder = join(stateDir, "run");
      const policy = { read: [folder], write: [folder], execute: [process.execPath], service: { port: 1, socket: join(folder, "relay.sock") }, ownPort: 2 };
      const { ok, detail } = await (parts.sandboxHolds ?? sandboxHolds)(policy, { stateDir, configDir });
      return { status: ok ? "ok" : "fail", detail };
    },
    async ask(run, input) {
      try {
        return await ask(run, input);
      } catch (error) {
        // Any other error could quote what it was given.
        let reason = "Klyro could not prepare it";
        if (error instanceof NotStarted) reason = error.message;
        else if (error instanceof RunFolderError) reason = `Klyro could not make a folder of its own in ${safeText(join(ownStateDir(), "run"))}`;
        return { ok: false, error: `OpenCode was not started: ${reason}` };
      }
    },
  };
}
