import { useSyncExternalStore } from "react";
import { getTheme, onThemeChange, setTheme, THEME_CHOICES, type ThemeChoice } from "../theme";

const THEME_LABELS: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };

/**
 * Settings > General > Appearance: System, Light or Dark, kept in this browser only.
 * It writes localStorage and data-theme through theme.ts and sends no request, so it
 * never goes through the settings service and needs no passkey or remote signature.
 */
export function Appearance() {
  const choice = useSyncExternalStore(onThemeChange, getTheme);
  return (
    <section aria-labelledby="appearance">
      <h3 id="appearance">Appearance</h3>
      <div role="radiogroup" aria-label="Theme" aria-describedby="appearance-hint" className="inline">
        {THEME_CHOICES.map((c) => (
          <label key={c} className="k-label">
            <input type="radio" className="k-checkbox" name="klyro-theme" value={c} checked={choice === c} onChange={() => setTheme(c)} />
            {THEME_LABELS[c]}
          </label>
        ))}
      </div>
      <p id="appearance-hint" className="k-hint">
        Applies to this browser only. System follows your device's light or dark setting.
      </p>
    </section>
  );
}
