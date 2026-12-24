import { useSyncExternalStore } from "react";
import { Select } from "../components";
import { getTheme, onThemeChange, setTheme, THEME_CHOICES, type ThemeChoice } from "../theme";
import { PageRow } from "./settings/SettingRow";

const THEME_LABELS: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };
const OPTIONS = THEME_CHOICES.map((choice) => ({ value: choice, label: THEME_LABELS[choice] }));

/**
 * The Theme row of Settings > General: System, Light or Dark, kept in this browser only.
 * It writes localStorage and data-theme through theme.ts and sends no request, so it
 * never goes through the settings service and needs no passkey or remote signature.
 */
export function Appearance() {
  const choice = useSyncExternalStore(onThemeChange, getTheme);
  return (
    <PageRow name="Theme" sentence="Applies to this browser only. System follows your device's light or dark setting.">
      {(describedBy) => <Select label="Theme" labelHidden describedBy={describedBy} options={OPTIONS} value={choice} onChange={(value) => setTheme(value as ThemeChoice)} />}
    </PageRow>
  );
}
