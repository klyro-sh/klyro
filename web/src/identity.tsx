import { createContext, type ReactNode, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { IdentityView } from "../../src/web/shared-admin";
import { api } from "./api";
import { clearToken, dropToken, onAskIdentity, storedToken } from "./session";

/**
 * Whether this page, the localhost one or the Tailscale one, needs a sign-in,
 * read from `/api/identity`. App decides from it what to show.
 */
export interface IdentityState {
  /** The first read has ended, with an answer or without one; until then only the logo shows. */
  readonly settled: boolean;
  /** The last answer; undefined before one came, which reads as sign-in off. */
  readonly view: IdentityView | undefined;
  /** Set from Sign out until the next answer: no view shows. `error` says why the read failed. */
  readonly leaving: { readonly error?: string } | undefined;
  /** What became of a sign-in whose token was stored but that has not opened the page. */
  readonly unopened: { readonly kind: "unread"; readonly error: string } | { readonly kind: "refused" } | undefined;
}

export interface Identity extends IdentityState {
  /** Reads `/api/identity`, or once more after the read that is open. */
  ask(): void;
  /** Reads `/api/identity`, unless a read is open or due already, and waits until none is. */
  reread(): Promise<void>;
  /** Starts a sign-in attempt; nothing is read until it ends. False while one runs. */
  begin(): boolean;
  /** Ends the attempt and reads once; `stored` when it stored a token. Resolves when that read has ended. */
  finish(stored: boolean): Promise<void>;
  signOut(): void;
}

/** Whether the sign-in screen takes the place of the views. */
export function needsSignIn(view: IdentityView | undefined): boolean {
  return view?.signIn === true && view.signedIn !== true;
}

/** Whether this browser has a live session. */
export function isSignedIn(view: IdentityView | undefined): boolean {
  return view?.signIn === true && view.signedIn === true;
}

interface Store {
  readonly state: () => IdentityState;
  readonly subscribe: (fn: () => void) => () => void;
  readonly start: () => () => void;
  readonly actions: Pick<Identity, "ask" | "reread" | "begin" | "finish" | "signOut">;
}

/** The reads of `/api/identity`, one at a time, and what they answered. */
function createStore(): Store {
  let state: IdentityState = { settled: false, view: undefined, leaving: undefined, unopened: undefined };
  const watchers = new Set<() => void>();
  let open: AbortController | undefined;
  /** A reason to ask came while a read was open or an attempt ran: one more read follows. */
  let again = false;
  let attempting = false;
  let running = false;
  /** A stored token that no answer has confirmed yet. */
  let confirming = false;
  let waiters: Array<() => void> = [];
  /** Those who wait until no read is open or due. */
  let idlers: Array<() => void> = [];

  const update = (next: Partial<IdentityState>) => {
    state = { ...state, ...next };
    for (const fn of [...watchers]) fn();
  };

  /** Whether a read is open or due. */
  const pending = () => open !== undefined || again;

  const release = () => {
    const idle = idlers;
    idlers = [];
    for (const done of idle) done();
  };

  const ask = () => {
    if (!running) return;
    if (open !== undefined || attempting) again = true;
    else void read();
  };

  const answered = (view: IdentityView, sent: string | undefined) => {
    const out = needsSignIn(view);
    // The server does not know the token this read carried: forget it without asking again.
    if (out) dropToken(sent);
    const unopened = out && (confirming || state.unopened?.kind === "refused") ? ({ kind: "refused" } as const) : undefined;
    confirming = false;
    const same = JSON.stringify(view) === JSON.stringify(state.view);
    if (same && state.settled && state.leaving === undefined && state.unopened?.kind === unopened?.kind) return;
    update({ settled: true, view: same ? state.view : view, leaving: undefined, unopened });
  };

  const failed = (error: string) => {
    if (state.settled && state.leaving === undefined && !confirming) return;
    update({
      settled: true,
      ...(state.leaving !== undefined ? { leaving: { error } } : {}),
      ...(confirming ? { unopened: { kind: "unread" as const, error } } : {}),
    });
  };

  const read = async () => {
    const own = new AbortController();
    const sent = storedToken();
    const waiting = waiters;
    open = own;
    again = false;
    waiters = [];
    let outcome: { view: IdentityView } | { error: string };
    try {
      outcome = { view: await api<IdentityView>("/api/identity", undefined, own.signal) };
    } catch (e) {
      outcome = { error: (e as Error).message };
    }
    // Sign out, or the page's end, took over from this read.
    if (open !== own) return;
    open = undefined;
    // An answer about another token says nothing about the one stored now. A failure that no read follows still ends the first wait.
    if (storedToken() !== sent && ("view" in outcome || again)) {
      again = true;
      waiters = [...waiting, ...waiters];
    } else {
      if ("view" in outcome) answered(outcome.view, sent);
      else failed(outcome.error);
      for (const done of waiting) done();
    }
    if (again && !attempting) void read();
    if (pending()) return;
    release();
  };

  return {
    state: () => state,
    subscribe: (fn) => {
      watchers.add(fn);
      return () => void watchers.delete(fn);
    },
    start: () => {
      running = true;
      const stop = onAskIdentity(ask);
      ask();
      return () => {
        running = false;
        stop();
        open?.abort();
        open = undefined;
        again = false;
        release();
      };
    },
    actions: {
      ask,
      reread: () => {
        if (!pending()) ask();
        // Still nothing: the store does not run, so no read will come.
        return pending() ? new Promise((done) => idlers.push(done)) : Promise.resolve();
      },
      begin: () => {
        if (attempting) return false;
        attempting = true;
        confirming = false;
        if (state.unopened !== undefined) update({ unopened: undefined });
        return true;
      },
      finish: (stored) => {
        attempting = false;
        confirming = stored;
        return new Promise((done) => {
          waiters.push(done);
          ask();
        });
      },
      signOut: () => {
        // The request takes the token as it is sent; the page waits for neither its answer nor the next read.
        api("/api/signout", {}).catch(() => {});
        clearToken();
        open?.abort();
        open = undefined;
        update({ leaving: {}, unopened: undefined });
        ask();
      },
    },
  };
}

const IdentityContext = createContext<Identity>({
  settled: true,
  view: undefined,
  leaving: undefined,
  unopened: undefined,
  ask: () => {},
  reread: async () => {},
  begin: () => false,
  finish: async () => {},
  signOut: () => {},
});

/** Without a provider it reads as sign-in off. */
export function useIdentity(): Identity {
  return useContext(IdentityContext);
}

export function IdentityProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createStore);
  const state = useSyncExternalStore(store.subscribe, store.state);
  useEffect(() => store.start(), [store]);

  const signedOut = needsSignIn(state.view);
  useEffect(() => {
    if (!signedOut) return;
    // Sign-in may have been turned off, or done in another tab, while the owner was elsewhere.
    const shown = () => {
      if (document.visibilityState === "visible") store.actions.ask();
    };
    document.addEventListener("visibilitychange", shown);
    addEventListener("focus", store.actions.ask);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      removeEventListener("focus", store.actions.ask);
    };
  }, [signedOut, store]);

  const identity = useMemo(() => ({ ...state, ...store.actions }), [state, store]);
  return <IdentityContext.Provider value={identity}>{children}</IdentityContext.Provider>;
}
