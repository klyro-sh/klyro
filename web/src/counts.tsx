import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import type { SessionsResponse, WaitingView } from "../../src/web/shared";
import type { HealthView } from "../../src/web/shared-admin";
import { read } from "./api";
import { type Polled, usePoll } from "./usePoll";

/** What the navigation counts; undefined for zero, before the first answer and after a failed read. */
export interface Counts {
  /** What needs the owner: the server's count, or the open Inbox's own number. */
  readonly inbox: number | undefined;
  /** Running workers. */
  readonly sessions: number | undefined;
  /** Failed setup checks. */
  readonly toFix: number | undefined;
}

const NONE: Counts = { inbox: undefined, sessions: undefined, toFix: undefined };
const CountsContext = createContext<Counts>(NONE);
const HealthContext = createContext<string | undefined>(undefined);
const InboxCountContext = createContext<(count: number | undefined) => void>(() => {});

const COUNT_MS = 60_000;
const HEALTH_MS = 10 * 60_000;

/** The counts beside the navigation's labels, and the Inbox count in the tab's title. */
export function useCounts(): Counts {
  return useContext(CountsContext);
}

/** Shows the open Inbox's own number in place of the server's count until the page leaves; undefined while it does not know one. */
export function useInboxCount(count: number | undefined): void {
  const give = useContext(InboxCountContext);
  useLayoutEffect(() => {
    give(count);
    return () => give(undefined);
  }, [give, count]);
}

/** The setup checks in a few words, for the More page; undefined before the first answer and after a failed read. */
export function useHealthLine(): string | undefined {
  return useContext(HealthContext);
}

/**
 * Reads what the navigation counts, once for everything on the page that shows it. `known` is whether the page knows
 * which views the server serves, and nothing is read before; `health` is whether it serves the setup checks.
 */
export function CountsProvider({ known, health, children }: { known: boolean; health: boolean; children: ReactNode }) {
  // The Inbox's own number while it is open and knows one; 0 is a number.
  const [own, setOwn] = useState<number>();
  // Labels on GitHub and the setup checks send no event: keep polling.
  const waiting = usePoll(() => read<WaitingView>("/api/now/waiting"), COUNT_MS, { on: ["decision", "session", "sessions", "tracks", "drafts"], always: true, off: !known });
  // A worker can end without an event: keep polling.
  const sessions = usePoll(() => read<SessionsResponse>("/api/sessions"), COUNT_MS, { on: ["session", "sessions"], always: true, off: !known });
  // A read the server's five-minute cache does not answer runs every check, a git fetch and calls to GitHub included: read it seldom.
  const checks = usePoll(() => read<HealthView>("/api/health"), HEALTH_MS, { on: [], always: true, off: !known || !health });
  const failed = fresh(checks, (view) => count(view.checks, (c) => c.status === "fail"));
  const counts: Counts = {
    inbox: shown(own ?? fresh(waiting, (data) => (typeof data.waiting === "number" ? data.waiting : undefined))),
    sessions: shown(fresh(sessions, (data) => (data.error === undefined ? count(data.sessions, (s) => s.role === "worker" && s.state === "running") : undefined))),
    toFix: shown(failed),
  };
  return (
    <CountsContext.Provider value={counts}>
      <HealthContext.Provider value={failed === undefined ? undefined : failed === 0 ? "No check failed" : `${failed} to fix`}>
        <InboxCountContext.Provider value={setOwn}>{children}</InboxCountContext.Provider>
      </HealthContext.Provider>
    </CountsContext.Provider>
  );
}

/** What `say` makes of the data; undefined before the first answer and after a failed read, which keeps the old data. */
export function fresh<T, R>({ data, error }: Pick<Polled<T>, "data" | "error">, say: (data: T) => R): R | undefined {
  return data === undefined || error !== undefined ? undefined : say(data);
}

/**
 * How many of `list` are `wanted`; undefined for no list. `api` gives {} for a success that is not Klyro's JSON, such
 * as another page served at the same address, and a count must not take the whole page down with it.
 */
function count<T>(list: readonly T[] | undefined, wanted: (item: T) => boolean): number | undefined {
  return Array.isArray(list) ? list.filter(wanted).length : undefined;
}

function shown(count: number | undefined): number | undefined {
  return count === 0 ? undefined : count;
}
