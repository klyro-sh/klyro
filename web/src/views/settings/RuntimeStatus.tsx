import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type RuntimeStatus, type RuntimesView, runtimeBadge, SIGN_IN_WORDS } from "../../../../src/web/shared-runtime-status";
import { useActions } from "../../action-dialog";
import { api } from "../../api";
import { timeOf } from "../../by-day";
import { Badge, Button, ErrorState, FactList, useToast } from "../../components";
import { OnMac } from "./on-mac";

const PATH = "/api/admin/runtimes";

/** What the page knows of the last check, and the way to ask again. */
export interface RuntimeCheckState {
  /** The rows of the last check that was answered; they stay while another runs and after one that failed. */
  readonly rows: readonly RuntimeStatus[] | undefined;
  readonly busy: boolean;
  /** Why the newest check failed. */
  readonly error: string | undefined;
  /** When the last answer came. */
  readonly checkedAt: string | undefined;
  /** Asks every program again. */
  readonly again: () => void;
}

/**
 * The status of the configured runtimes: read when Safety comes to show and,
 * while it shows, when `configured` changes. Never on a timer, so not
 * `usePoll`: each read may start every configured program.
 */
export function useRuntimeChecks(shown: boolean, configured: string): RuntimeCheckState {
  const [state, setState] = useState<Omit<RuntimeCheckState, "again">>({ rows: undefined, busy: false, error: undefined, checkedAt: undefined });
  // Only the newest request sets what the cards show.
  const newest = useRef(0);
  const ask = useCallback(async (refresh: boolean) => {
    const request = ++newest.current;
    const settle = (next: Partial<RuntimeCheckState>) => {
      if (request === newest.current) setState((now) => ({ ...now, ...next, busy: false }));
    };
    setState((now) => ({ ...now, busy: true, error: undefined }));
    try {
      const { runtimes } = await api<RuntimesView>(refresh ? `${PATH}?refresh=1` : PATH);
      settle({ rows: runtimes, checkedAt: new Date().toISOString() });
    } catch (e) {
      settle({ error: (e as Error).message });
    }
  }, []);
  useEffect(() => {
    if (shown) void ask(false);
  }, [ask, shown, configured]);
  // An answer that comes after the page is gone sets nothing.
  useEffect(() => () => void newest.current++, []);
  return { ...state, again: () => void ask(true) };
}

/** The head of the Runtimes group: the one button that checks them all, and what came of the last check. */
export function RuntimesHead({ checks: { busy, error, checkedAt, again } }: { checks: RuntimeCheckState }) {
  return (
    <>
      <div className="setting-runtimes-head">
        <Button variant="secondary" busy={busy} onClick={again}>
          Check again
        </Button>
        <p className="muted small" role="status">
          {busy ? "Klyro is checking the runtimes." : checkedAt !== undefined && `Checked at ${timeOf(checkedAt)}.`}
        </p>
      </div>
      {error !== undefined && <ErrorState title="Could not check the runtimes" message={error} />}
    </>
  );
}

/** What the last check said of one runtime. */
export function RuntimeStatusLines({ id, checks: { rows, busy, error } }: { id: string; checks: RuntimeCheckState }) {
  const row = rows?.find((r) => r.id === id);
  if (row === undefined) return <p className="muted small setting-note">{busy || (rows === undefined && error === undefined) ? "Checking" : "Not known"}</p>;
  const { words, tone } = runtimeBadge(row);
  const found = row.state !== "missing";
  const { sessions } = row;
  const facts = [
    { label: "Version", value: row.version ?? "unknown" },
    ...(row.signIn === "none" ? [] : [{ label: "Sign-in", value: <SignIn words={SIGN_IN_WORDS[row.signIn]} command={found && row.signIn === "no" ? `klyro runtime sign-in ${id}` : undefined} /> }]),
    ...(sessions === undefined
      ? []
      : [
          {
            label: "Sessions' sign-in",
            value: <SignIn words={sessions.used ? SIGN_IN_WORDS[sessions.signIn] : "not needed"} command={found && sessions.used && sessions.signIn === "no" ? `klyro runtime sign-in ${id} --sessions` : undefined} />,
          },
        ]),
  ];
  return (
    <div className="setting-runtime-status">
      <p>
        <Badge tone={tone}>{words}</Badge> {row.sentence}
      </p>
      {row.installHint !== undefined && <p>To get it: {row.installHint}</p>}
      <FactList facts={facts} />
    </div>
  );
}

/** A sign-in, and the command that makes a missing one; signing in stays on the Mac. */
function SignIn({ words, command }: { words: string; command: string | undefined }): ReactNode {
  const { remote } = useActions();
  const toast = useToast();
  if (command === undefined) return words;
  if (remote) {
    return (
      <>
        {words}. <OnMac />
      </>
    );
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast.show("Copied", "good");
    } catch {
      toast.show("Could not copy", "bad");
    }
  };
  return (
    <>
      {words}
      <span className="pending">
        <span>Run in a terminal:</span>
        <code>{command}</code>
        {navigator.clipboard !== undefined && (
          <Button variant="secondary" aria-label={`Copy ${command}`} onClick={() => void copy()}>
            Copy
          </Button>
        )}
      </span>
    </>
  );
}
