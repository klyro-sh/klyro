import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { adminCommand } from "../../../src/web/shared-admin";
import { type RuntimeStatus, type RuntimesView, SIGN_IN_WORDS, type SignInState } from "../../../src/web/shared-runtime-status";
import { api } from "../api";
import { Button, ErrorState, FactList, LoadingState, useToast } from "../components";
import { macPasskey } from "../signed-config";
import { visibleText } from "../visible-text";
import { sectionHref, settingHref } from "./settings/areas";
import { SignInRun } from "./SignInRun";
import "./runtime-sign-in.css";

const STATUS = "/api/admin/runtimes";
const START = "/api/admin/runtime-sign-in";

/** What the page read as it loaded, the rows again after a sign-in ended. */
interface Known {
  readonly rows: readonly RuntimeStatus[];
  readonly passkey: boolean;
}

async function readRows(refresh: boolean): Promise<readonly RuntimeStatus[]> {
  const { runtimes } = await api<Partial<RuntimesView>>(refresh ? `${STATUS}?refresh=1` : STATUS);
  if (!Array.isArray(runtimes)) throw new Error("the answer was not Klyro's");
  return runtimes as readonly RuntimeStatus[];
}

const rowOf = (rows: readonly RuntimeStatus[], id: string) => rows.find((r) => r.id === id);
const stateOf = (row: RuntimeStatus | undefined, sessions: boolean): SignInState | undefined => (sessions ? row?.sessions?.signIn : row?.signIn);

/**
 * The page that runs one configured runtime's own sign-in in a terminal (SPEC.md "API", Sign-in terminal), on the
 * localhost page alone. Any link can open it with any id, so nothing starts before the owner presses "Sign in" and
 * signs, and an id that no row has gives no command to copy.
 */
export function RuntimeSignIn({ runtime, sessions }: { runtime: string; sessions: boolean }) {
  const [known, setKnown] = useState<Known>();
  const [unread, setUnread] = useState<string>();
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

  const readState = async () => {
    const rows = await readRows(true);
    if (mounted.current) setKnown((now) => now && { ...now, rows });
    return stateOf(rowOf(rows, runtime), sessions);
  };

  const refusal = row === undefined ? undefined : refusalOf(row, sessions, known.passkey);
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
      <SignInRun
        action={{ id: "runtime-sign-in", runtime, sessions }}
        path={START}
        body={{ runtime, sessions }}
        name={runtime}
        label={sessions ? `the sign-in of Klyro's ${row?.displayName ?? runtime} sessions` : `the sign-in to ${row?.displayName ?? runtime}`}
        canStart={row !== undefined && refusal === undefined}
        readState={readState}
      />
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
