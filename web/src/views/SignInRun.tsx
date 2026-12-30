import { useEffect, useRef, useState } from "react";
import type { AdminAction } from "../../../src/web/shared-admin";
import type { SignInState } from "../../../src/web/shared-runtime-status";
import { ApiError, api } from "../api";
import { Button, useToast } from "../components";
import { signChange } from "../signed-config";
import { sectionHref } from "./settings/areas";
import { LiveTerminal, type TerminalEnd } from "./terminal/LiveTerminal";
import { signInTerminalUrl } from "./terminal/protocol";
import "./sign-in-page.css";
import "./terminal/terminal.css";

/** What the server answers to a signed start. The run opens the terminal once; it stays in this page's memory and shows nowhere. */
interface Started {
  readonly run: string;
  readonly sentence: string;
}

/** What the one status line says. `retry`: the sign-in it could not look at. */
interface Line {
  readonly text: string;
  readonly error?: boolean;
  readonly retry?: TerminalEnd;
}

/** `open`: the terminal runs. `checking`: it ended, and the page asks whether the owner is signed in. `reading`: "Check again" with no sign-in before it. */
type Phase = "idle" | "starting" | "open" | "checking" | "reading";

const couldNotCheck = (e: unknown) => `Klyro could not check whether you are signed in: ${(e as Error).message}`;
const COULD_NOT_TELL = "Klyro could not tell whether you are signed in.";

/** What came of a sign-in: how its terminal ended, and what the status says of it now. */
function outcome(end: TerminalEnd, state: SignInState | undefined): string {
  if ("error" in end) {
    const now = state === "yes" ? "You are signed in." : state === "no" ? "You are not signed in." : COULD_NOT_TELL;
    return `${sentence(end.error)} ${now}`;
  }
  const how = end.ended === null ? "the program was stopped." : `the program ended with code ${end.ended}.`;
  if (state === "yes") return end.ended === 0 ? "Signed in." : `You are signed in, but ${how}`;
  if (state === "no") return `Not signed in: ${how}`;
  return COULD_NOT_TELL;
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export interface SignInRunProps {
  /** What the passkey signs. */
  readonly action: AdminAction;
  /** Where the start is sent, and what goes with the assertion. */
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  /** The terminal's name, and what it is the terminal of. */
  readonly name: string;
  readonly label: string;
  /** Whether a sign-in can start. When none can any more, the ended terminal and the status line stay. */
  readonly canStart: boolean;
  /** Whether "Check again" shows with no ended sign-in to look at: for a status that could not tell. */
  readonly canCheck?: boolean;
  /** Reads the status anew and updates the page's facts; undefined when it cannot tell. It throws when the read failed. */
  readonly readState: () => Promise<SignInState | undefined>;
}

/**
 * One sign-in in a terminal, from the press on "Sign in" to the line that says what came of it: the shared part of the
 * pages that sign in to a runtime and to GitHub. Nothing starts before the owner presses "Sign in" and signs.
 */
export function SignInRun({ action, path, body, name, label, canStart, canCheck = false, readState }: SignInRunProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [started, setStarted] = useState<Started>();
  const [line, setLine] = useState<Line>();
  const status = useRef<HTMLParagraphElement>(null);
  /** A second press may come before the first one has rendered. */
  const pressed = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  const start = async () => {
    if (pressed.current) return;
    pressed.current = true;
    setPhase("starting");
    setLine(undefined);
    let sent = false;
    try {
      const assertion = await signChange({ kind: "admin", action }, false);
      if (!mounted.current) return;
      sent = true;
      const answer = await api<Partial<Started>>(path, { ...body, assertion });
      if (typeof answer.run !== "string" || typeof answer.sentence !== "string") throw new Error("the answer was not Klyro's");
      setStarted({ run: answer.run, sentence: answer.sentence });
      setPhase("open");
    } catch (e) {
      // A refusal started nothing. A lost answer or a server error may have come after the start.
      const nothing = !sent || (e instanceof ApiError && e.status < 500);
      setLine({ text: `${nothing ? "Not started" : "It is not clear whether the sign-in started"}: ${(e as Error).message}`, error: true });
      setPhase("idle");
    } finally {
      pressed.current = false;
    }
  };

  const check = async (end: TerminalEnd) => {
    setPhase("checking");
    setLine({ text: "The sign-in ended. Klyro is checking whether you are signed in." });
    try {
      const state = await readState();
      if (!mounted.current) return;
      setLine({ text: outcome(end, state) });
    } catch (e) {
      if (!mounted.current) return;
      const why = "error" in end ? `${sentence(end.error)} ` : "";
      setLine({ text: `${why}${couldNotCheck(e)}`, error: true, retry: end });
    }
    setPhase("idle");
  };

  /** Reads the status with no sign-in to judge: the facts say what it found. */
  const reread = async () => {
    setPhase("reading");
    try {
      await readState();
      if (!mounted.current) return;
      setLine(undefined);
    } catch (e) {
      if (!mounted.current) return;
      setLine({ text: couldNotCheck(e), error: true });
    }
    setPhase("idle");
  };

  const ended = (end: TerminalEnd) => {
    status.current?.focus();
    void check(end);
  };

  const { retry } = line ?? {};
  return (
    <>
      {started !== undefined && (
        <>
          <p>
            {started.sentence}
            {phase === "open" && " Leaving this page ends the sign-in."}
          </p>
          <LiveTerminal key={started.run} name={name} label={label} once={{ url: signInTerminalUrl(location, started.run), onEnd: ended }} />
        </>
      )}
      <p className={line?.error === true ? "status error" : "status"} role="status" tabIndex={-1} ref={status}>
        {line?.text ?? ""}
      </p>
      <div className="pending">
        {canStart && phase !== "open" && (
          <Button busy={phase === "starting"} disabled={phase === "checking"} onClick={() => void start()}>
            Sign in
          </Button>
        )}
        {retry !== undefined && phase === "idle" && (
          <Button variant="secondary" onClick={() => void check(retry)}>
            Check again
          </Button>
        )}
        {canCheck && retry === undefined && (phase === "idle" || phase === "reading") && (
          <Button variant="secondary" busy={phase === "reading"} onClick={() => void reread()}>
            Check again
          </Button>
        )}
      </div>
    </>
  );
}

/** The command that makes the same sign-in in a terminal, with Copy. */
export function TerminalCommand({ command }: { command: string }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast.show("Copied", "good");
    } catch {
      toast.show("Could not copy", "bad");
    }
  };
  return (
    <span className="pending">
      <code>{command}</code>
      <Button variant="secondary" aria-label={`Copy ${command}`} onClick={() => void copy()}>
        Copy
      </Button>
    </span>
  );
}

/** Why a page offers no "Sign in" on a Mac with no passkey; the page shows the command above it. */
export function NeedsPasskey() {
  return (
    <>
      Signing in here needs your passkey, and this Mac has none: <a href={sectionHref("access")}>register one under Access in Settings</a>, or run the command above in a terminal.
    </>
  );
}
