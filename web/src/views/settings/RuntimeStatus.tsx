import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { adminCommand } from "../../../../src/web/shared-admin";
import { type RuntimeStatus, type RuntimesView, runtimeBadge, SIGN_IN_WORDS } from "../../../../src/web/shared-runtime-status";
import { useActions } from "../../action-dialog";
import { api } from "../../api";
import { timeOf } from "../../by-day";
import { Badge, Button, ErrorState, FactList } from "../../components";
import { runtimeSignInHref } from "../../places";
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
    ...(row.signIn === "none" ? [] : [{ label: "Sign-in", value: <SignIn words={SIGN_IN_WORDS[row.signIn]} missing={found && row.signIn === "no" ? { id, sessions: false } : undefined} /> }]),
    ...(sessions === undefined
      ? []
      : [
          {
            label: "Sessions' sign-in",
            value: <SignIn words={sessions.used ? SIGN_IN_WORDS[sessions.signIn] : "not needed"} missing={found && sessions.used && sessions.signIn === "no" ? { id, sessions: true } : undefined} />,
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

/** A sign-in, and for a `missing` one the link to the page that makes it, with the command that does the same; signing in stays on the Mac. */
function SignIn({ words, missing }: { words: string; missing: { readonly id: string; readonly sessions: boolean } | undefined }): ReactNode {
  const { remote } = useActions();
  if (missing === undefined) return words;
  if (remote) {
    return (
      <>
        {words}. <OnMac />
      </>
    );
  }
  const { id, sessions } = missing;
  // A plain link: the page needs a policy it gets only when it is loaded, and the browser asks first when a change is unsaved.
  return (
    <>
      {words}
      <span className="pending">
        <a href={runtimeSignInHref(id, sessions)} aria-label={sessions ? `Sign in Klyro's sessions on ${id}` : `Sign in to ${id}`}>
          Sign in
        </a>
        <code>{adminCommand({ id: "runtime-sign-in", runtime: id, sessions })}</code>
      </span>
    </>
  );
}
