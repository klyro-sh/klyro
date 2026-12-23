import { createContext, type ReactNode, useContext } from "react";
import type { DecisionsResponse, SessionsResponse } from "../../src/web/shared";
import type { HealthView } from "../../src/web/shared-admin";
import { read } from "./api";
import { groupOf } from "./decision-groups";
import { type Polled, usePoll } from "./usePoll";

/** What the navigation counts; undefined for zero, before the first answer and after a failed read. */
export interface Counts {
  /** Open decisions. */
  readonly inbox: number | undefined;
  /** Running workers. */
  readonly sessions: number | undefined;
  /** Failed setup checks. */
  readonly toFix: number | undefined;
}

const NONE: Counts = { inbox: undefined, sessions: undefined, toFix: undefined };
const CountsContext = createContext<Counts>(NONE);
const HealthContext = createContext<string | undefined>(undefined);

const COUNT_MS = 60_000;
const HEALTH_MS = 10 * 60_000;

/** The counts beside the navigation's labels, and the Inbox count in the tab's title. */
export function useCounts(): Counts {
  return useContext(CountsContext);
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
  const decisions = usePoll(() => read<DecisionsResponse>("/api/decisions"), COUNT_MS, { on: ["decision"], off: !known });
  // A worker can end without an event: keep polling.
  const sessions = usePoll(() => read<SessionsResponse>("/api/sessions"), COUNT_MS, { on: ["session", "sessions"], always: true, off: !known });
  // A read the server's five-minute cache does not answer runs every check, a git fetch and calls to GitHub included: read it seldom.
  const checks = usePoll(() => read<HealthView>("/api/health"), HEALTH_MS, { on: [], always: true, off: !known || !health });
  const failed = fresh(checks, (view) => count(view.checks, (c) => c.status === "fail"));
  const counts: Counts = {
    inbox: shown(fresh(decisions, (data) => count(data.decisions, (v) => groupOf(v) === "open"))),
    sessions: shown(fresh(sessions, (data) => (data.error === undefined ? count(data.sessions, (s) => s.role === "worker" && s.state === "running") : undefined))),
    toFix: shown(failed),
  };
  return (
    <CountsContext.Provider value={counts}>
      <HealthContext.Provider value={failed === undefined ? undefined : failed === 0 ? "No check failed" : `${failed} to fix`}>{children}</HealthContext.Provider>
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
