/**
 * This page's sign-in token (SPEC.md "Identity"): the only file that touches
 * its key in this browser's localStorage, which the localhost page and the
 * Tailscale page each have their own of. api.ts, live.ts and the
 * terminal send it; App hears from here when to ask `/api/identity` again.
 * Storage that is missing or throws means no token, never a broken page, and
 * nothing is kept in memory instead.
 */

/** Not `klyro.session`: that key holds the last shown session's name (views/terminal/protocol.ts). */
const KEY = "klyro.signin";
/** Written, read back and removed by storageWorks(), so the check never touches the token. */
const CHECK_KEY = "klyro.storage-check";

const askers = new Set<() => void>();

/** The stored token. One that no header can carry counts as none: another tab can write anything here. */
export function storedToken(): string | undefined {
  try {
    const token = localStorage.getItem(KEY);
    return token !== null && /^[\x21-\x7e]+$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a new session's token and asks App to read `/api/identity`; false when storage did not take it. */
export function storeToken(token: string): boolean {
  try {
    localStorage.setItem(KEY, token);
  } catch {
    return false;
  }
  if (storedToken() !== token) return false;
  askIdentity();
  return true;
}

/** Forgets the token, whatever it is; the caller decides what the page does next. */
export function clearToken(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage is off, so it holds no token.
  }
}

/** Forgets `token` only while it is still the stored one, so a late answer never drops a newer session. */
export function dropToken(token: string | undefined): void {
  if (token !== undefined && storedToken() === token) clearToken();
}

/**
 * The server refused a request sent with `token`, or with none. App is asked
 * either way: sign-in may have been turned on while the page was open. `ask`
 * is false for `/api/identity` itself, which must not ask for itself again.
 */
export function refusedToken(token: string | undefined, ask = true): void {
  dropToken(token);
  if (ask) askIdentity();
}

/** The header that signs a request in; none without a token. */
export function authorization(token: string | undefined): Record<string, string> {
  return token === undefined ? {} : { Authorization: `Bearer ${token}` };
}

/** Whether this browser keeps what the page stores: a sign-in that cannot be kept must not cost a code. */
export function storageWorks(): boolean {
  try {
    localStorage.setItem(CHECK_KEY, "1");
    const kept = localStorage.getItem(CHECK_KEY) === "1";
    localStorage.removeItem(CHECK_KEY);
    return kept;
  } catch {
    return false;
  }
}

/** Asks App to read `/api/identity` again. */
export function askIdentity(): void {
  for (const fn of [...askers]) fn();
}

/** Calls `fn` when `/api/identity` should be read again, also after another tab changed the token; returns the unsubscribe. */
export function onAskIdentity(fn: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // A null key means that all of storage was cleared.
    if (event.key === KEY || event.key === null) fn();
  };
  askers.add(fn);
  addEventListener("storage", onStorage);
  return () => {
    askers.delete(fn);
    removeEventListener("storage", onStorage);
  };
}
