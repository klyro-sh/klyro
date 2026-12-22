import { act } from "@testing-library/react";
import { vi } from "vitest";

// What the sign-in suites share: this browser's storage, its passkey prompt, and the page's open requests.

/** An empty localStorage in memory, since Node's own hides happy-dom's; the map is what it holds. */
export function stubStorage(): Map<string, string> {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  return kept;
}

/** Records the newest abort signal per path, over the fetch stubbed so far. */
export function recordSignals(): Map<string, AbortSignal> {
  const signals = new Map<string, AbortSignal>();
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    if (init.signal) signals.set(path, init.signal);
    return answer(path, init);
  });
  return signals;
}

/** Lets answers and React updates settle. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

/** The passkey stand-in: each prompt answers a credential that names the options it was asked with; a suite may make one reject. */
export function stubPasskey() {
  const get = vi.fn(async (_options: unknown): Promise<unknown> => ({ toJSON: () => ({ id: "fake-assertion" }) }));
  const create = vi.fn(async (_options: unknown): Promise<unknown> => ({ toJSON: () => ({ id: "fake-registration" }) }));
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get, create }, configurable: true });
  return { get, create };
}

/** Takes the stand-in away again; the global goes with vi.unstubAllGlobals(). */
export function removePasskey(): void {
  Reflect.deleteProperty(navigator, "credentials");
}

/** What a browser throws when the owner cancels the prompt or lets it time out. */
export function dismissed(): DOMException {
  return new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
}
