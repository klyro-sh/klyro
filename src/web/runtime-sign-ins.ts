/**
 * The sign-ins that the localhost page started, to an AI runtime or to the
 * code host (SPEC "API", Sign-in terminal): one object for the life of the
 * server. A signed route keeps a run here, and the WebSocket takes it. What
 * runs is the plan `signInPlan` or `githubSignInPlan` built for the route:
 * nothing a later request says changes it.
 */
import { randomBytes } from "node:crypto";
import type { KlyroConfig } from "../config.js";
import { Refusal } from "../refusal.js";
import { type SignInDeps, type SignInPlan, signInPlan } from "../runtimes/sign-in.js";
import type { SignInPage, SignInScreen, SignInTmux, TerminalSize } from "../sessions/sign-in-terminal.js";

/** A run nobody took is dropped after this. */
export const SIGN_IN_WAIT_MS = 30_000;

export interface RuntimeSignInRequest {
  readonly runtime: string;
  /** True: the sign-in of Klyro's own sessions. */
  readonly sessions: boolean;
}

/** What a sign-in is to. The kind keeps a runtime with the id `github` apart from GitHub. */
export interface SignInTarget {
  readonly kind: "runtime" | "code-host";
  readonly id: string;
}

/** GitHub, the only code host Klyro has. */
export const GITHUB_TARGET: SignInTarget = { kind: "code-host", id: "github" };

/** Shows a taken run on its page. */
export type OpenSignIn = (size: TerminalSize, page: SignInPage) => SignInScreen;

export interface RuntimeSignInsDeps {
  readonly signIn: SignInDeps;
  /** The config as saved now. */
  readonly config: () => Promise<KlyroConfig>;
  readonly tmux: SignInTmux;
}

/** A sign-in that waits for its terminal or runs. */
interface HeldSignIn {
  readonly target: SignInTarget;
  readonly folder: string | null;
}

interface Waiting {
  readonly held: HeldSignIn;
  readonly plan: SignInPlan;
  readonly cancel: () => void;
}

export class RuntimeSignIns {
  private readonly held = new Set<HeldSignIn>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly screens = new Set<SignInScreen>();
  private setReady: () => void = () => {};
  /** Resolves once the sign-ins an earlier server left are ended: neither the route nor its socket answers before. */
  readonly ready = new Promise<void>((resolve) => {
    this.setReady = resolve;
  });
  private clearing: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly deps: RuntimeSignInsDeps) {}

  /**
   * Ends what an earlier server left. Called once the port is bound, so a second server on the same port ends nobody's
   * sign-in. One on another port does end those of the first: every server of this user shares the one tmux server.
   * The error their page gets names that as a possible cause.
   */
  begin(): void {
    this.clearing ??= this.deps.tmux.clear().then(this.setReady);
  }

  /** Throws when a sign-in to this target is open, a runtime's own and its sessions' counted together. */
  refuseOpen({ kind, id }: SignInTarget): void {
    if (this.closed) throw new Refusal("Klyro's web server is stopping");
    if (![...this.held].some(({ target }) => target.kind === kind && target.id === id)) return;
    throw new Refusal(kind === "runtime" ? `a sign-in of ${id} is already open` : "a sign-in to GitHub is already open");
  }

  /** What would run for a runtime, from the saved config. Throws a `Refusal` when it could not work or its folder is in use. */
  async plan({ runtime, sessions }: RuntimeSignInRequest): Promise<SignInPlan> {
    const plan = await signInPlan(this.deps.signIn, await this.deps.config(), runtime, sessions ? "sessions" : "own");
    // tmux hands a program with no argument to a shell.
    if (plan.args.length === 0) throw new Refusal(`the sign-in of ${runtime} cannot run on this page; run klyro runtime sign-in in a terminal`);
    this.refuseFolder(plan.folder);
    return plan;
  }

  /** Keeps the plan until a terminal takes it. It checks and keeps in one synchronous step, so of two at once only one is kept. */
  keep(target: SignInTarget, plan: SignInPlan): string {
    this.refuseOpen(target);
    this.refuseFolder(plan.folder);
    const run = randomBytes(32).toString("hex");
    const held: HeldSignIn = { target, folder: plan.folder };
    this.held.add(held);
    this.waiting.set(run, { held, plan, cancel: this.deps.tmux.after(SIGN_IN_WAIT_MS, () => this.drop(run)) });
    return run;
  }

  /** Takes a run, once; undefined for one that is unknown, taken or dropped. */
  take(run: string): OpenSignIn | undefined {
    const waiting = this.waiting.get(run);
    if (waiting === undefined) return undefined;
    waiting.cancel();
    this.waiting.delete(run);
    const { held, plan } = waiting;
    return (size, page) => {
      const screen = this.deps.tmux.open({ id: loggedId(held.target), session: `sign-in-${run.slice(0, 16)}`, plan, size }, page);
      this.screens.add(screen);
      void screen.done.then(() => {
        this.screens.delete(screen);
        this.held.delete(held);
      });
      return screen;
    };
  }

  /** Drops what waits, ends what runs, and then the tmux server. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const run of [...this.waiting.keys()]) this.drop(run);
    const screens = [...this.screens];
    for (const screen of screens) screen.end();
    // For a socket that still waits: its run is gone.
    this.setReady();
    // One that never began has ended nobody's sign-in, and leaves none.
    if (this.clearing === undefined) return;
    await this.clearing;
    await Promise.all(screens.map((screen) => screen.done));
    await this.deps.tmux.clear();
  }

  private drop(run: string): void {
    const waiting = this.waiting.get(run);
    if (waiting === undefined) return;
    waiting.cancel();
    this.waiting.delete(run);
    this.held.delete(waiting.held);
  }

  private refuseFolder(folder: string | null): void {
    if (folder !== null && [...this.held].some((held) => held.folder === folder)) throw new Refusal("a sign-in to the same folder is already open");
  }
}

/** What the log calls a sign-in. */
const loggedId = ({ kind, id }: SignInTarget): string => (kind === "runtime" ? id : `${id} (code host)`);
