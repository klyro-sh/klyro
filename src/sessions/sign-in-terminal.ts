/**
 * Runs an AI runtime's own sign-in, or the code host's, for the localhost page
 * (SPEC "API", Sign-in terminal), in tmux, since Klyro has no pseudo-terminal
 * of its own. The tmux server is apart from the one of Klyro's sessions, so
 * no session command reaches a sign-in, and it reads no configuration file, so
 * none can log one. Nothing a sign-in prints or is sent goes to a file or the
 * log.
 */
import { type After, realAfter } from "../clock.js";
import type { Runner, RunResult } from "../exec.js";
import { ensurePrivateDir } from "../fsutil.js";
import type { Env } from "../paths.js";
import type { SignInPlan } from "../runtimes/sign-in.js";
import { ControlAttachment, type ControlSpawn, spawnControl } from "./tmux-control.js";
import { alreadyGone, signInEnv } from "./tmux.js";

export const SIGN_IN_SOCKET = "klyro-sign-in";
const NO_CONFIG = "/dev/null";
/** How often tmux is asked whether the program still runs. */
export const SIGN_IN_POLL_MS = 1_000;
/** A sign-in is ended this long after its page opened it. */
export const SIGN_IN_LIMIT_MS = 10 * 60_000;
/** The last output of a program that ended is waited for no longer than this once the attach is ready. */
export const LAST_OUTPUT_MS = 5_000;
const TMUX_TIMEOUT_MS = 5_000;

/**
 * What the page is told; nothing tmux or the program says is ever a part of it.
 * `gone` and `question` are also what it hears when a Klyro server on another
 * port started, since that ends the tmux server both use.
 */
export const SIGN_IN_ERRORS = {
  folder: "Klyro could not make the folder for this sign-in",
  start: "Klyro could not start the sign-in in tmux",
  attach: "Klyro could not open the terminal of the sign-in",
  gone: "the terminal of the sign-in closed before the program ended, perhaps because another Klyro server started; start the sign-in again",
  question: "Klyro could not tell whether the sign-in still runs, perhaps because another Klyro server started, so it was ended; start it again",
  behind: "the page does not keep up with the output of the sign-in, so it was ended",
  limit: "the sign-in was ended after 10 minutes",
} as const;

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

/** The page a sign-in is shown on. After `ended` or `failed` nothing more is told to it. */
export interface SignInPage {
  /** False when the page does not keep up. */
  output(data: Buffer): boolean;
  /** The program ended, with its exit code or null when there is none. */
  ended(code: number | null): void;
  failed(error: string): void;
}

export interface SignInTmuxDeps {
  readonly run: Runner;
  readonly env: Env;
  /** The working folder of every sign-in: the owner's home. */
  readonly home: string;
  /** Starts the tmux control client; tests pass a fake. */
  readonly spawn?: ControlSpawn | undefined;
  /** Runs `fn` after `ms` and returns a cancel; tests pass their own timers. */
  readonly after?: After | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export interface SignInStart {
  /** What the log calls it: a runtime's id, or the code host's with its kind. */
  readonly id: string;
  /** The tmux session's name. */
  readonly session: string;
  readonly plan: SignInPlan;
  readonly size: TerminalSize;
}

/** The tmux server of the sign-ins. Every call has the same environment, since the first one's stays with the server for all its panes. */
export class SignInTmux {
  readonly after: After;
  private readonly env: NodeJS.ProcessEnv;
  /** Sessions whose kill failed, each tried once more before the next start. */
  private left: string[] = [];

  constructor(private readonly deps: SignInTmuxDeps) {
    this.after = deps.after ?? realAfter;
    this.env = signInEnv(deps.env);
  }

  /** Runs one tmux command; a runner that throws counts as a failure. */
  private async tmux(args: readonly string[]): Promise<RunResult> {
    try {
      return await this.deps.run("tmux", ["-L", SIGN_IN_SOCKET, "-f", NO_CONFIG, ...args], { timeoutMs: TMUX_TIMEOUT_MS, env: this.env });
    } catch {
      return { code: 1, stdout: "", stderr: "" };
    }
  }

  /** Ends the whole server, and so every sign-in on it. Never throws. */
  async clear(): Promise<void> {
    this.left = [];
    if (!ended(await this.tmux(["kill-server"]))) this.log("the tmux server of the sign-ins could not be ended");
  }

  open(start: SignInStart, page: SignInPage): SignInScreen {
    return new SignInScreen(this, start, page);
  }

  /** Starts the program, detached; nothing once `stopped` says so. */
  async start({ session, plan, size }: SignInStart, stopped: () => boolean): Promise<"started" | "failed" | "stopped"> {
    for (const name of this.left.splice(0)) await this.tmux(["kill-session", "-t", `=${name}`]);
    if (stopped()) return "stopped";
    const started = await this.tmux([
      // In the same call, before the program runs: one that ends at once still leaves its last screen.
      ...["set-option", "-g", "-w", "remain-on-exit", "on", ";"],
      ...["new-session", "-d", "-s", session, "-c", this.deps.home, "-x", String(size.cols), "-y", String(size.rows)],
      // Not in the call's own environment: the server would keep it for another sign-in.
      ...Object.entries(plan.env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
      // Two or more arguments after `--` are run directly, not through a shell.
      ...["--", plan.program, ...plan.args],
    ]);
    return started.code === 0 ? "started" : "failed";
  }

  attach(session: string, size: TerminalSize): ControlAttachment {
    return new ControlAttachment({ spawn: this.deps.spawn ?? spawnControl, env: this.env, session, ...size, after: this.after, socket: SIGN_IN_SOCKET, configFile: NO_CONFIG });
  }

  /** Whether the program still runs; undefined when tmux does not say. */
  async state(session: string): Promise<"running" | { readonly code: number | null } | undefined> {
    const { code, stdout } = await this.tmux(["list-panes", "-t", `=${session}:`, "-F", "#{pane_dead}|#{pane_dead_status}"]);
    if (code !== 0) return undefined;
    const [dead, status = ""] = stdout.trim().split("|");
    if (dead === "0") return "running";
    // The status is empty after a signal.
    return dead === "1" ? { code: /^\d+$/.test(status) ? Number(status) : null } : undefined;
  }

  async kill(session: string, id: string): Promise<void> {
    if (ended(await this.tmux(["kill-session", "-t", `=${session}`]))) return;
    this.left.push(session);
    this.failed(id, "the end of its tmux session");
  }

  /** The id and the step alone: an error's text may quote the program. */
  failed(id: string, step: string): void {
    this.log(`sign-in of ${id}: ${step} failed`);
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }
}

/** Whether what was to be ended is gone, also when it was not there, or no tmux is. */
const ended = ({ code, stderr }: RunResult): boolean => code === 0 || code === 127 || alreadyGone(stderr);

/**
 * One sign-in, from the moment its page opened it. It ends once, by itself or
 * by `end`; from then on the page hears nothing more, no further step starts,
 * and its tmux session is killed at once, or as soon as tmux has made it.
 */
export class SignInScreen {
  /** Resolves once the sign-in is over and its kill has settled, also when that failed. Never rejects. */
  readonly done: Promise<void>;
  private tellOver: () => void = () => {};
  private readonly over = new Promise<void>((resolve) => {
    this.tellOver = resolve;
  });
  private isOver = false;
  /** Whether tmux may have the session. */
  private made = false;
  private killing: Promise<void> | undefined;
  private attachment: ControlAttachment | undefined;
  /** Set once the page has the first screen: keys typed before it are dropped. */
  private shown = false;
  private showing: Promise<void> = Promise.resolve();
  private concluding = false;
  private size: TerminalSize;
  private readonly cancelLimit: () => void;
  private cancelPoll: () => void = () => {};

  constructor(
    private readonly tmux: SignInTmux,
    private readonly start: SignInStart,
    private readonly page: SignInPage,
  ) {
    this.size = start.size;
    this.cancelLimit = tmux.after(SIGN_IN_LIMIT_MS, () => this.finish(() => page.failed(SIGN_IN_ERRORS.limit)));
    this.done = this.live();
  }

  input(bytes: Uint8Array): void {
    if (this.shown && !this.isOver) this.attachment?.input(bytes);
  }

  resize(size: TerminalSize): void {
    this.size = size;
    if (!this.isOver) this.attachment?.resize(size.cols, size.rows);
  }

  /** Ends the sign-in and tells the page nothing. */
  end(): void {
    this.finish();
  }

  private async live(): Promise<void> {
    await this.begin();
    await this.over;
    await this.killing;
  }

  private async begin(): Promise<void> {
    const { plan } = this.start;
    try {
      if (plan.folder !== null) await ensurePrivateDir(plan.folder);
    } catch {
      return this.fail("folder", "making the folder");
    }
    if (this.isOver) return;
    const started = await this.tmux.start({ ...this.start, size: this.size }, () => this.isOver);
    if (started === "stopped") return;
    // Also after a failure: a call that timed out may have made it.
    this.made = true;
    if (this.isOver) return this.kill();
    if (started === "failed") return this.fail("start", "starting the program in tmux");
    this.attach();
    this.poll();
  }

  private attach(): void {
    const lost = (error: "attach" | "gone") => void this.lost(error);
    let attachment: ControlAttachment;
    try {
      attachment = this.tmux.attach(this.start.session, this.size);
    } catch {
      return lost("attach");
    }
    this.attachment = attachment;
    attachment.onExit(() => lost(this.shown ? "gone" : "attach"));
    this.showing = attachment.ready.then(
      (screen) => {
        this.shown = true;
        this.show(screen);
        attachment.onOutput((data) => this.show(data));
      },
      () => lost("attach"),
    );
  }

  private show(data: Buffer): void {
    if (!this.isOver && !this.page.output(data)) this.fail("behind", "showing the output to a page that does not keep up");
  }

  private poll(): void {
    if (this.isOver || this.concluding) return;
    this.cancelPoll = this.tmux.after(SIGN_IN_POLL_MS, async () => {
      const state = await this.tmux.state(this.start.session);
      if (this.isOver) return;
      if (state === undefined) return this.lostTo("question");
      if (state !== "running") return void this.conclude(state.code);
      this.poll();
    });
  }

  /** The control client is gone. When the program had ended by then, that is what the page hears. */
  private async lost(error: "attach" | "gone"): Promise<void> {
    if (this.isOver || this.concluding) return;
    const state = await this.tmux.state(this.start.session);
    if (state === undefined || state === "running") return this.lostTo(error);
    await this.conclude(state.code);
  }

  /** Nothing is left to hear from tmux, unless the end of the program is known already. */
  private lostTo(error: "attach" | "gone" | "question"): void {
    if (this.concluding) return;
    this.fail(error, { attach: "attaching to its tmux session", gone: "keeping its terminal open", question: "asking tmux whether it runs" }[error]);
  }

  /** The program ended: the page gets the output that is still on its way, then the end. */
  private async conclude(code: number | null): Promise<void> {
    if (this.concluding) return;
    this.concluding = true;
    this.cancelLimit();
    // Bounded by the attach's own timeout.
    await this.showing;
    const attachment = this.attachment;
    if (attachment !== undefined && !this.isOver) {
      await new Promise<void>((resolve) => {
        const cancel = this.tmux.after(LAST_OUTPUT_MS, resolve);
        void attachment.settled().then(() => {
          cancel();
          resolve();
        });
      });
    }
    this.finish(() => this.page.ended(code));
  }

  private fail(error: keyof typeof SIGN_IN_ERRORS, step: string): void {
    if (this.isOver) return;
    this.tmux.failed(this.start.id, step);
    this.finish(() => this.page.failed(SIGN_IN_ERRORS[error]));
  }

  private finish(tell?: () => void): void {
    if (this.isOver) return;
    this.isOver = true;
    this.cancelLimit();
    this.cancelPoll();
    tell?.();
    this.attachment?.close();
    if (this.made) this.kill();
    this.tellOver();
  }

  private kill(): void {
    this.killing ??= this.tmux.kill(this.start.session, this.start.id);
  }
}
