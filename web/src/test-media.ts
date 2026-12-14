import { vi } from "vitest";

/** A stubbed matchMedia for the OS's dark mode, for the web app's tests; `set` flips it and fires a change. */
export function stubOs(dark: boolean): { set(next: boolean): void } {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    media: "(prefers-color-scheme: dark)",
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  vi.stubGlobal("matchMedia", () => query);
  return {
    set(next: boolean) {
      query.matches = next;
      for (const l of listeners) l();
    },
  };
}
