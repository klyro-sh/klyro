import type { After } from "../src/clock.js";
import type { Runner, RunResult } from "../src/exec.js";
import type { ControlSpawn } from "../src/sessions/tmux-control.js";

/** What the tests of a runtime's sign-in share: timers the test turns, and a tmux that is only made up. */

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets everything that waits for no timer run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await tick();
}

/** Below the time a test has in vitest.config.ts, so that a wait in vain says what it waited for. */
const UNTIL_MS = 15_000;

/** Waits for what real work on the disk or a socket brings, which takes as long as the machine needs. */
export async function until(holds: () => boolean, ms = UNTIL_MS): Promise<void> {
  const end = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > end) throw new Error(`waited ${ms} ms in vain for ${holds.toString()}`);
    await tick();
  }
}

export class ManualTimers {
  private readonly pending: Array<{ readonly ms: number; readonly fn: () => void }> = [];
  readonly after: After = (ms, fn) => {
    const timer = { ms, fn };
    this.pending.push(timer);
    return () => {
      const at = this.pending.indexOf(timer);
      if (at !== -1) this.pending.splice(at, 1);
    };
  };

  count(ms: number): number {
    return this.pending.filter((timer) => timer.ms === ms).length;
  }

  /** Ends every wait of `ms` that runs now, and lets what follows happen. */
  async fire(ms: number): Promise<void> {
    for (const timer of this.pending.filter((t) => t.ms === ms)) {
      this.pending.splice(this.pending.indexOf(timer), 1);
      timer.fn();
    }
    await settle();
  }
}

export interface TmuxCall {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv | undefined;
}

type Step = "new-session" | "kill-session" | "kill-server" | "list-panes";

/** One control client: what it was sent, and what it hands on. */
export interface FakeClient {
  readonly session: string;
  readonly lines: string[];
  output(text: string): void;
  exit(): void;
  ended: boolean;
}

/** A tmux server with the sessions it was asked for, and its control clients. */
export class FakeSignInTmux {
  readonly calls: TmuxCall[] = [];
  /** `#{pane_dead}|#{pane_dead_status}` of each session. */
  readonly sessions = new Map<string, string>();
  readonly clients: FakeClient[] = [];
  /** What a step answers in place of what it does; a promise holds it back. */
  readonly answers: Partial<Record<Step, (args: readonly string[]) => Partial<RunResult> | undefined | Promise<Partial<RunResult> | undefined>>> = {};
  screen = "Open https://example.com/device";
  /** The control client never answers a command, as while it attaches. */
  silent = false;
  /** Called with each command of a client before it is answered. */
  onCommand: (client: FakeClient, line: string) => void = () => {};
  private n = 100;

  /** The calls of one tmux command, as its arguments. */
  of(step: string): readonly (readonly string[])[] {
    return this.calls.filter((call) => call.args.includes(step)).map((call) => call.args);
  }

  readonly run: Runner = async (_program, args, options) => {
    this.calls.push({ args, env: options?.env });
    const step = (["new-session", "kill-session", "kill-server", "list-panes"] as const).find((name) => args.includes(name));
    if (step === undefined) throw new Error(`unexpected tmux call: ${args.join(" ")}`);
    const given = await this.answers[step]?.(args);
    const done: RunResult = { code: 0, stdout: "", stderr: "", ...given };
    if (done.code !== 0) return done;
    const target = args[args.indexOf("-t") + 1]?.replace(/^=|:$/g, "") ?? "";
    if (step === "new-session") this.sessions.set(args[args.indexOf("-s") + 1] ?? "", "0|");
    if (step === "kill-server") this.sessions.clear();
    if (step === "kill-session" && !this.sessions.delete(target)) return { code: 1, stdout: "", stderr: `can't find session: ${target}` };
    if (step === "list-panes") {
      const state = this.sessions.get(target);
      return state === undefined ? { code: 1, stdout: "", stderr: "can't find window" } : { ...done, stdout: `${state}\n` };
    }
    return done;
  };

  readonly spawn: ControlSpawn = (_program, args, options) => {
    this.calls.push({ args, env: options.env });
    let data: (chunk: Buffer) => void = () => {};
    let exited: (code: number | null, stderr: string) => void = () => {};
    let gone = false;
    const exit = () => {
      if (gone) return;
      gone = client.ended = true;
      exited(0, "");
    };
    const client: FakeClient = {
      session: args.at(-1)?.slice(1) ?? "",
      lines: [],
      ended: false,
      output: (text) => data(Buffer.from(`%output %3 ${text.replaceAll("\n", "\\012")}\n`)),
      exit,
    };
    this.clients.push(client);
    return {
      write: (line) => {
        client.lines.push(line);
        this.onCommand(client, line);
        if (this.silent) return;
        const n = ++this.n;
        const body = line.includes("pane_id") ? "%3 0\n" : line.includes("cursor_x") ? "0 1 1\n" : line.startsWith("capture-pane") ? `${this.screen}\n` : "";
        setImmediate(() => {
          if (!gone) data(Buffer.from(`%begin 2 ${n} 1\n${body}%end 2 ${n} 1\n`));
        });
      },
      end: () => setImmediate(exit),
      kill: exit,
      onData: (listener) => void (data = listener),
      onExit: (listener) => void (exited = listener),
    };
  };
}
