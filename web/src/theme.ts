/**
 * The owner's theme: System, Light or Dark, kept in this browser's
 * localStorage under `klyro.theme`. Light and Dark set data-theme on <html>,
 * which tokens.css reads; System sets none and follows the OS. web/public/theme.js
 * applies the stored choice before first paint; this module keeps it in step
 * after that, for the switch, the logo and the terminal.
 */
export type ThemeChoice = "system" | "light" | "dark";
export type AppliedTheme = "light" | "dark";

export const THEME_KEY = "klyro.theme";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];
const DARK_QUERY = "(prefers-color-scheme: dark)";

type Listener = (theme: AppliedTheme) => void;
const listeners = new Set<Listener>();

/**
 * The choice in force: Light or Dark while the page carries that data-theme, System otherwise.
 * theme.js set it from storage before first paint, where a missing or unknown value, or storage
 * that throws, means System; setTheme keeps it after that, so it holds even when storage is off.
 */
export function getTheme(): ThemeChoice {
  const set = document.documentElement.dataset.theme;
  return set === "light" || set === "dark" ? set : "system";
}

function osDark(): boolean {
  return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches;
}

/** The theme the page shows now: the attribute when the switch set one, otherwise the OS's. */
export function appliedTheme(): AppliedTheme {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return osDark() ? "dark" : "light";
}

function notify(): void {
  const theme = appliedTheme();
  for (const listener of listeners) listener(theme);
}

/** Saves the choice where storage allows, and applies it to the page at once. */
export function setTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Storage is off: the choice holds for this page's lifetime.
  }
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme;
  else root.dataset.theme = choice;
  notify();
}

/**
 * Calls back with the applied theme whenever it changes: on the switch, or
 * when the OS changes while on System. Returns the unsubscribe.
 */
export function onThemeChange(callback: Listener): () => void {
  listeners.add(callback);
  const query = typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : undefined;
  const onOs = () => {
    if (document.documentElement.dataset.theme === undefined) callback(appliedTheme());
  };
  query?.addEventListener("change", onOs);
  return () => {
    listeners.delete(callback);
    query?.removeEventListener("change", onOs);
  };
}
