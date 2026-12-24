import { type SettingHelp, settingHelp, SETTINGS_HELP, type SettingsHelp } from "./web/shared-settings-help.js";

/** The most keys `klyro config explain` suggests for an unknown key. */
const SUGGESTIONS = 3;
/** The furthest a key may be from the text, in edits, to be suggested when none contains it. */
const MAX_DISTANCE = 3;

const TAKES_EFFECT: Readonly<Record<SettingHelp["takesEffect"], string>> = {
  now: "now: the next command or scheduled run reads it",
  "next-session": "for sessions started after the change",
  restart: "once klyro inbox serve restarts",
  "remote-setup": "the next time remote access is set up; if it is on, turn it off first",
};

/**
 * `klyro config explain <key>`'s text: the entry for a config key, a
 * setting of any runtime or a `track.<name>` switch, or for an unknown key, `Unknown setting: <key>` and
 * up to three catalogue keys it may mean. The key is only looked up, never used
 * as a path or evaluated.
 */
export function explainSetting(key: string, help: SettingsHelp = SETTINGS_HELP): { found: boolean; text: string } {
  const entry = settingHelp(key, help);
  if (entry === undefined) {
    const near = suggestSettings(key, Object.keys(help));
    const lines = [`Unknown setting: ${key}`];
    if (near.length > 0) lines.push("Did you mean:", ...near.map((k) => `  ${k}`));
    return { found: false, text: `${lines.join("\n")}\n` };
  }
  const lines = [`${key}: ${entry.title}`, "", entry.what, "", `When to change it: ${entry.when}`, `Default: ${entry.default}`];
  if (entry.units !== undefined) lines.push(`Units: ${entry.units}`);
  if (entry.range !== undefined) lines.push(`Range: ${entry.range.min ?? "no minimum"} to ${entry.range.max ?? "no maximum"}`);
  if (entry.options !== undefined) {
    lines.push("Options:");
    for (const option of entry.options) lines.push(`  ${option.value}: ${option.text}`);
  }
  lines.push(`Risk: ${entry.risk}`);
  if (entry.confirm !== undefined) {
    const on = entry.confirm.value !== undefined ? ` (asked when set to ${String(entry.confirm.value)})` : "";
    lines.push(`Confirmation${on}: ${entry.confirm.text}`);
  }
  lines.push(`Takes effect: ${TAKES_EFFECT[entry.takesEffect]} (${entry.source})`);
  if (entry.related.length > 0) lines.push(`Related: ${entry.related.join(", ")}`);
  return { found: true, text: `${lines.join("\n")}\n` };
}

/**
 * Up to three keys that contain `text`, case-insensitively, shortest first;
 * when none does, those at most three edits away, nearest first.
 */
export function suggestSettings(text: string, keys: readonly string[]): string[] {
  const wanted = text.toLowerCase();
  if (wanted === "") return [];
  const containing = keys.filter((k) => k.toLowerCase().includes(wanted)).sort((a, b) => a.length - b.length);
  if (containing.length > 0) return containing.slice(0, SUGGESTIONS);
  return keys
    .map((k) => ({ k, d: levenshtein(wanted, k.toLowerCase()) }))
    .filter(({ d }) => d <= MAX_DISTANCE)
    .sort((a, b) => a.d - b.d)
    .slice(0, SUGGESTIONS)
    .map(({ k }) => k);
}

export function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
