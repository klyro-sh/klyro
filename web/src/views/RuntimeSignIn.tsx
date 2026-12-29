import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { adminCommand } from "../../../src/web/shared-admin";
import { type RuntimeStatus, type RuntimesView, SIGN_IN_WORDS, type SignInState } from "../../../src/web/shared-runtime-status";
import { ApiError, api } from "../api";
import { Button, ErrorState, FactList, LoadingState, useToast } from "../components";
import { macPasskey, signChange } from "../signed-config";
import { visibleText } from "../visible-text";
import { sectionHref, settingHref } from "./settings/areas";
import { LiveTerminal, type TerminalEnd } from "./terminal/LiveTerminal";
import { signInTerminalUrl } from "./terminal/protocol";
import "./runtime-sign-in.css";
import "./terminal/terminal.css";

const STATUS = "/api/admin/runtimes";
const START = "/api/admin/runtime-sign-in";

/** What the server answers to a signed start. The run opens the terminal once; it stays in this page's memory and shows nowhere. */
interface Started {
  readonly run: string;
  readonly sentence: string;
}

/** What the page read as it loaded, the rows again after a sign-in ended. */
interface Known {
  readonly rows: readonly RuntimeStatus[];
  readonly passkey: boolean;
}

/** What the one status line says. `retry`: the sign-in it could not look at. */
interface Line {
  readonly text: string;
  readonly error?: boolean;
  readonly retry?: TerminalEnd;
}

/** `open`: the terminal runs. `checking`: it ended, and the page asks whether the owner is signed in. */
type Phase = "idle" | "starting" | "open" | "checking";

async function readRows(refresh: boolean): Promise<readonly RuntimeStatus[]> {
  const { runtimes } = await api<Partial<RuntimesView>>(refresh ? `${STATUS}?refresh=1` : STATUS);
  if (!Array.isArray(runtimes)) throw new Error("the answer was not Klyro's");
  return runtimes as readonly RuntimeStatus[];
}

const rowOf = (rows: readonly RuntimeStatus[], id: string) => rows.find((r) => r.id === id);
const stateOf = (row: RuntimeStatus | undefined, sessions: boolean): SignInState | undefined => (sessions ? row?.sessions?.signIn : row?.signIn);

const COULD_NOT_TELL = "Klyro could not tell whether you are signed in.";

/** What came of a sign-in: how its terminal ended, and what the runtime's row says of it now. */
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

/**
 * The page that runs one configured runtime's own sign-in in a terminal (SPEC.md "API", Sign-in terminal), on the
 * localhost page alone. Any link can open it with any id, so nothing starts before the owner presses "Sign in" and
 * signs, and an id that no row has gives no command to copy.
 */
export function RuntimeSignIn({ runtime, sessions }: { runtime: string; sessions: boolean }) {
  const [known, setKnown] = useState<Known>();
  const [unread, setUnread] = useState<string>();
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

  const load = useCallback(async () => {
    setUnread(undefined);
    try {
      const [rows, passkey] = await Promise.all([readRows(false), macPasskey()]);
      if (mounted.current) setKnown({ rows, passkey });
    } catch (e) {
      if (mounted.current) setUnread((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (known === undefined) {
    return (
      <section className="view runtime-sign-in">
        <h1>Sign in to a runtime</h1>
        {unread === undefined ? <LoadingState /> : <ErrorState title="Could not read the runtimes" message={unread} onRetry={() => void load()} />}
      </section>
    );
  }

  const row = rowOf(known.rows, runtime);

  const start = async (id: string) => {
    if (pressed.current) return;
    pressed.current = true;
    setPhase("starting");
    setLine(undefined);
    let sent = false;
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "runtime-sign-in", runtime: id, sessions } }, false);
      if (!mounted.current) return;
      sent = true;
      const answer = await api<Partial<Started>>(START, { runtime: id, sessions, assertion });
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
      const rows = await readRows(true);
      if (!mounted.current) return;
      setKnown((now) => now && { ...now, rows });
      setLine({ text: outcome(end, stateOf(rowOf(rows, runtime), sessions)) });
    } catch (e) {
      if (!mounted.current) return;
      const why = "error" in end ? `${sentence(end.error)} ` : "";
      setLine({ text: `${why}Klyro could not check whether you are signed in: ${(e as Error).message}`, error: true, retry: end });
    }
    setPhase("idle");
  };

  const ended = (end: TerminalEnd) => {
    status.current?.focus();
    void check(end);
  };

  const refusal = row === undefined ? undefined : refusalOf(row, sessions, known.passkey);
  const { retry } = line ?? {};
  return (
    <section className="view runtime-sign-in">
      <h1>Sign in to a runtime</h1>
      {row === undefined ? (
        <p>
          No runtime with the id <code>{visibleText(runtime)}</code> is configured.
        </p>
      ) : (
        <>
          <About row={row} sessions={sessions} />
          {refusal !== undefined && <p>{refusal}</p>}
        </>
      )}
      {started !== undefined && (
        <>
          <p>
            {started.sentence}
            {phase === "open" && " Leaving this page ends the sign-in."}
          </p>
          <LiveTerminal
            key={started.run}
            name={runtime}
            label={sessions ? `the sign-in of Klyro's ${row?.displayName ?? runtime} sessions` : `the sign-in to ${row?.displayName ?? runtime}`}
            once={{ url: signInTerminalUrl(location, started.run), onEnd: ended }}
          />
        </>
      )}
      <p className={line?.error === true ? "status error" : "status"} role="status" tabIndex={-1} ref={status}>
        {line?.text ?? ""}
      </p>
      <div className="pending">
        {row !== undefined && refusal === undefined && phase !== "open" && (
          <Button busy={phase === "starting"} disabled={phase === "checking"} onClick={() => void start(row.id)}>
            Sign in
          </Button>
        )}
        {retry !== undefined && phase === "idle" && (
          <Button variant="secondary" onClick={() => void check(retry)}>
            Check again
          </Button>
        )}
      </div>
    </section>
  );
}

/** Why the page offers no "Sign in" for a configured runtime; undefined when it does. */
function refusalOf(row: RuntimeStatus, sessions: boolean, passkey: boolean): ReactNode {
  if (row.signIn === "none") return `${row.displayName} has no sign-in, so there is nothing to do here.`;
  if (sessions && row.sessions === undefined) return `Klyro's sessions have no sign-in of their own on ${row.displayName}: they use yours.`;
  if (row.state === "missing") return `Klyro did not find the program of ${row.displayName}.${row.installHint === undefined ? "" : ` To get it: ${row.installHint}`}`;
  if (!passkey) {
    return (
      <>
        Signing in here needs your passkey, and this Mac has none: <a href={sectionHref("access")}>register one under Access in Settings</a>, or run the command above in a terminal.
      </>
    );
  }
  return undefined;
}

/** Which sign-in the page is about, whether it is there, the command that does the same, and the way back to the runtime's card. */
function About({ row, sessions }: { row: RuntimeStatus; sessions: boolean }) {
  const toast = useToast();
  const command = adminCommand({ id: "runtime-sign-in", runtime: row.id, sessions });
  const state = stateOf(row, sessions);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast.show("Copied", "good");
    } catch {
      toast.show("Could not copy", "bad");
    }
  };
  const facts = [
    { label: "Runtime", value: <>{row.displayName} (<code>{row.id}</code>)</> },
    { label: "Sign-in", value: sessions ? "the sign-in of Klyro's sessions" : "your own sign-in" },
    ...(state === undefined ? [] : [{ label: "Now", value: SIGN_IN_WORDS[state] }]),
    {
      label: "In a terminal",
      value: (
        <span className="pending">
          <code>{command}</code>
          <Button variant="secondary" aria-label={`Copy ${command}`} onClick={() => void copy()}>
            Copy
          </Button>
        </span>
      ),
    },
  ];
  return (
    <>
      <p>
        <a href={row.signIn === "none" ? sectionHref("safety") : settingHref(`runtimes.${row.id}.command`)}>Back to the runtime in Settings</a>
      </p>
      <FactList facts={facts} />
    </>
  );
}
