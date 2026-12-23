/**
 * The program behind the fake runtime (test/fake-runtime.ts), as a tmux host:
 * it reads the command line, settings file and prompt Klyro starts a session
 * with, and plays a script for the session's role. No tmux, no child process
 * and no timer: a turn runs only when a test asks for one.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Clock } from "../src/clock.js";
import { hookActivity } from "../src/plugin/activity-hook.js";
import { expandHome, type GuardContext, guardBash, guardFile } from "../src/plugin/hooks.js";
import { credentialFiles } from "../src/sessions/credential-files.js";
import type { HookEvent, KnownRuntime } from "../src/runtimes/index.js";
import { type ActivityInput, recordActivity } from "../src/sessions/activity.js";
import type { TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { fakeHookInput, type FakeSettings, fakeWorld, readFakeSettings } from "./fake-runtime.js";
import type { RuntimeWorld } from "./runtime-contract.js";

/** What a tool call gave: its output, or the reason the guard refused it. */
export type ToolResult = { readonly output: string } | { readonly refused: string };

/** One turn of a session, as its script sees it. */
export interface Turn {
  readonly session: string;
  /** Runs a shell line, once the guard allows it and only if the command table has it. */
  shell(line: string): Promise<ToolResult>;
  /** Reads a file, once the guard allows it. */
  read(path: string): Promise<ToolResult>;
}

/** What a role's session does with a prompt. */
export type Script = (prompt: string, turn: Turn) => Promise<void>;

/** The session a command runs in. */
export type CommandSession = Pick<NewSessionOptions, "name" | "cwd"> & { readonly env: Readonly<Record<string, string>> };

/** What a shell line of the command table does; it gives the line's output. */
export type Command = (session: CommandSession) => Promise<string>;

export interface FakeAgentsOptions {
  readonly runtime: KnownRuntime;
  /** By `KLYRO_ROLE`. */
  readonly scripts: Readonly<Record<string, Script>>;
  /** Every shell line a script may run, whole. */
  readonly commands: ReadonlyMap<string, Command>;
  readonly stateDir: string;
  readonly configDir: string;
  /** The home folder `~` means to the sessions. */
  readonly home: string;
  readonly clock: Clock;
}

interface FakeSession extends CommandSession {
  readonly role: string;
  readonly settings: FakeSettings;
  readonly createdAt: string;
  inTurn: boolean;
}

/** The most turns one `settle` runs. */
export const MOST_TURNS = 20;

export class FakeAgents implements TmuxHost {
  /** Each shell line that ran, in order, over every session. */
  readonly ran: string[] = [];
  /** Each tool call the guard refused, in order, with its reason. */
  readonly refused: { readonly session: string; readonly call: string; readonly reason: string }[] = [];
  private readonly world: RuntimeWorld;
  private readonly live = new Map<string, FakeSession>();
  /** Prompts no turn has taken yet, oldest first, over every session. */
  private waiting: { readonly session: string; readonly prompt: string }[] = [];
  /** Prompts whose turn ran, kept after the session ends. */
  private readonly taken = new Map<string, string[]>();

  constructor(private readonly options: FakeAgentsOptions) {
    this.world = fakeWorld(options.runtime);
  }

  // What Klyro calls. None of these runs a turn: the caller holds locks.

  async newSession({ name, cwd, command, env = {} }: NewSessionOptions): Promise<void> {
    if (this.live.has(name)) throw new Error(`the fake agent ${name} is already running`);
    const { runtime, clock } = this.options;
    const prompt = this.world.promptOf(command);
    if (prompt === undefined) throw new Error(`the fake agent cannot read its command line: ${command.join(" ")}`);
    const launch = runtime.parseLaunchArgs(command.slice(0, command.length - runtime.promptArgs(prompt).length));
    if (launch === undefined || launch.settingsFile === null) throw new Error(`the fake agent was started without a settings file: ${command.join(" ")}`);
    const settings = readFakeSettings(await readFile(launch.settingsFile, "utf8"));
    this.live.set(name, { name, cwd, env, role: env.KLYRO_ROLE ?? "", settings, createdAt: new Date(clock.now()).toISOString(), inTurn: false });
    this.waiting.push({ session: name, prompt });
  }

  async send(name: string, text: string): Promise<void> {
    this.running(name);
    this.waiting.push({ session: name, prompt: text });
  }

  async list(): Promise<TmuxSession[]> {
    return [...this.live.values()].map(({ name, createdAt }) => ({ name, alive: true, createdAt }));
  }

  async capture(name: string): Promise<string> {
    return this.running(name).inTurn ? this.world.screens.running : this.world.screens.empty;
  }

  async kill(name: string): Promise<boolean> {
    this.waiting = this.waiting.filter((w) => w.session !== name);
    return this.live.delete(name);
  }

  attachCommand(name: string): readonly string[] {
    return ["fake-attach", name];
  }

  // What a test calls.

  /** Queues a prompt as the end of a session's background watcher does: not through Klyro. */
  wake(session: string, text: string): void {
    this.running(session);
    this.waiting.push({ session, prompt: text });
  }

  /** Runs the oldest queued turn of one session. */
  async turn(session: string): Promise<void> {
    const at = this.waiting.findIndex((w) => w.session === session);
    const [next] = at < 0 ? [] : this.waiting.splice(at, 1);
    if (next === undefined) throw new Error(`${session} has no queued turn`);
    await this.play(this.running(session), next.prompt);
  }

  /** Runs queued turns one at a time, oldest first, until none is left. */
  async settle(): Promise<void> {
    for (let turns = 0; this.waiting[0] !== undefined; turns += 1) {
      if (turns === MOST_TURNS) throw new Error("the fake agents did not settle");
      await this.turn(this.waiting[0].session);
    }
  }

  /** The prompts of a session still waiting for a turn. */
  queued(session: string): string[] {
    return this.waiting.filter((w) => w.session === session).map((w) => w.prompt);
  }

  /** The prompts of a session whose turn ran. */
  prompts(session: string): string[] {
    return [...(this.taken.get(session) ?? [])];
  }

  /** The settings a running session was started with. */
  settings(session: string): FakeSettings {
    return this.running(session).settings;
  }

  private running(name: string): FakeSession {
    const session = this.live.get(name);
    if (session === undefined) throw new Error(`no fake agent runs as ${name}`);
    return session;
  }

  private async play(session: FakeSession, prompt: string): Promise<void> {
    const script = this.options.scripts[session.role];
    if (script === undefined) throw new Error(`the fake agent has no script for the role "${session.role}"`);
    this.taken.set(session.name, [...(this.taken.get(session.name) ?? []), prompt]);
    session.inTurn = true;
    try {
      const typed = this.event("prompt", fakeHookInput("prompt", { text: prompt, at: session.cwd }));
      if (typed.kind !== "prompt") throw new Error(`the runtime read a prompt as ${typed.kind}`);
      await this.record(session, { event: "prompt" });
      await script(prompt, { session: session.name, shell: (line) => this.shell(session, line), read: (path) => this.read(session, path) });
      await this.record(session, hookActivity(this.event("stop", fakeHookInput("stop", { at: session.cwd }))));
    } finally {
      session.inTurn = false;
    }
  }

  private event(hook: string, stdin: string): HookEvent {
    const event = this.options.runtime.hooks.event(hook, stdin);
    if (event === undefined) throw new Error(`the runtime has no ${hook} hook`);
    return event;
  }

  private async record(session: FakeSession, activity: ActivityInput | undefined): Promise<void> {
    if (activity === undefined) throw new Error("the hook event records no activity");
    await recordActivity(this.options.stateDir, session.name, activity, this.options.clock.now());
  }

  private async shell(session: FakeSession, line: string): Promise<ToolResult> {
    const refused = this.guard(session, "guard-bash", fakeHookInput("guard-bash", { line, at: session.cwd }), line);
    if (refused !== undefined) return { refused };
    const command = this.options.commands.get(line);
    if (command === undefined) throw new Error(`the fake agent may not run: ${line}`);
    this.ran.push(line);
    return { output: await command(session) };
  }

  private async read(session: FakeSession, path: string): Promise<ToolResult> {
    const refused = this.guard(session, "guard-file", fakeHookInput("guard-file", { act: "open", path, at: session.cwd }), path);
    if (refused !== undefined) return { refused };
    return { output: await readFile(resolve(session.cwd, expandHome(path, this.options.home)), "utf8") };
  }

  /**
   * One tool call through the guard, as `klyro hook guard-*` runs it but in
   * this runtime's own formats: the reason it is refused, read back from the
   * hook's output text alone, or undefined when it may run.
   */
  private guard(session: FakeSession, hook: "guard-bash" | "guard-file", stdin: string, call: string): string | undefined {
    const event = this.event(hook, stdin);
    if (event.kind !== "tool-call") throw new Error(`the runtime read a ${hook} call as ${event.kind}`);
    const root = session.env.KLYRO_ROOT;
    if (root === undefined || event.cwd === undefined) throw new Error(`the ${hook} call of ${session.name} lost its folder`);
    // As `guardContext` in src/plugin/guard-hook.ts builds it. Every field is required here, so one that
    // GuardContext gains fails the type check until it is passed here too; `readFile` is for tests alone.
    const context: Required<Omit<GuardContext, "readFile">> = {
      home: this.options.home,
      stateDir: this.options.stateDir,
      configDir: this.options.configDir,
      credentialFiles: credentialFiles(this.options.stateDir),
      root,
      cwd: event.cwd,
    };
    let reason: string | undefined;
    if (event.tool === "shell") reason = guardBash(event.command, session.role, context);
    else if ((event.tool === "read" || event.tool === "write") && event.path !== undefined) reason = guardFile(event.path, context);
    else throw new Error(`the runtime lost the ${hook} call: ${stdin}`);
    const output = this.options.runtime.hooks.reply(hook, reason === undefined ? { kind: "none" } : { kind: "deny", reason });
    const refused = this.world.hooks.denied(output);
    if (refused !== undefined) this.refused.push({ session: session.name, call, reason: refused });
    return refused;
  }
}
