import { type ReactNode, useState } from "react";
import { type SettingHelp, SETTINGS_HELP, type SettingTakesEffect } from "../../../../src/web/shared-settings-help";
import { Badge, Button, Select, type SelectOption, TextField } from "../../components";

const TAKES_EFFECT: Readonly<Record<SettingTakesEffect, string>> = {
  now: "Takes effect at once.",
  "next-session": "Applies to sessions started after the change.",
  restart: "Applies after klyro inbox serve restarts.",
};

/** A catalogue entry; every key this page shows has one (areas.test.ts checks it). */
export function helpOf(key: string): SettingHelp {
  const help = SETTINGS_HELP[key];
  if (help === undefined) throw new Error(`No help for the setting ${key}`);
  return help;
}

/** A row's label: the catalogue title, after the track ref on a track row; a helper agent's reads "<name> Model". */
export function settingLabel(key: string, scope?: string): string {
  if (key === "sessions.agents") return `${scope ?? "Helper agent"} Model`;
  const title = helpOf(key).title;
  return scope === undefined ? title : `${scope} ${title}`;
}

/** A number field's hint: its units and the range the schema allows, such as "sessions, 1–20". */
export function rangeHint(help: SettingHelp): string | undefined {
  const range = help.range === undefined ? undefined : `${help.range.min ?? ""}–${help.range.max ?? ""}`;
  const parts = [help.units, range].filter((p): p is string => p !== undefined);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** The text of the option a value picks, from the catalogue. */
export function optionText(help: SettingHelp, value: string): string | undefined {
  return help.options?.find((o) => o.value === value)?.text;
}

/**
 * Asks once more before a change the catalogue marks: a switch only when set to
 * the value that loosens it, a config key on any change. False when the owner declines.
 */
export function confirmed(key: string, value: string, scope?: string): boolean {
  const ask = SETTINGS_HELP[key]?.confirm;
  if (ask === undefined) return true;
  if (ask.value !== undefined) return String(ask.value) === value ? window.confirm(scope === undefined ? ask.text : `${scope}: ${ask.text}`) : true;
  return window.confirm(ask.text);
}

export interface SettingRowProps {
  /** The catalogue key, such as "maxWorkingSessions" or "track.autoMerge". */
  setting: string;
  /** The saved value and the default, both as the page sends them. */
  saved: string;
  fallback: string;
  draft: string;
  error?: string | undefined;
  onReset: () => void;
  /** The command the pending change runs; none while the draft equals the saved value. */
  change?: string | undefined;
  onSave: () => void;
  /** The track ref or the helper agent's name, for a row that belongs to one. */
  scope?: string | undefined;
  /** For a control that applies on click, such as a switch: the command a click runs, shown before it runs. */
  command?: string | undefined;
  /** The control, labelled settingLabel(setting, scope). */
  children: ReactNode;
}

/** One setting: its control, the catalogue's help, its default and when a change applies, a Reset, and Save once changed. */
export function SettingRow({ setting, saved, fallback, draft, error, onReset, change, onSave, scope, command, children }: SettingRowProps) {
  const help = helpOf(setting);
  const label = settingLabel(setting, scope);
  return (
    <div className="setting-row" data-setting={setting} data-scope={scope}>
      {children}
      <p className="setting-help">
        {help.what} {help.when}
      </p>
      <div className="setting-meta">
        <span>Default: {help.default}</span>
        <span aria-hidden="true">·</span>
        <span>{TAKES_EFFECT[help.takesEffect]}</span>
        {command !== undefined && <code className="setting-command">{command}</code>}
        {saved !== fallback && <Badge tone="accent">changed</Badge>}
        <Button variant="secondary" size="sm" aria-label={`Reset ${label} to default`} disabled={saved === fallback && draft === fallback} onClick={onReset}>
          Reset
        </Button>
      </div>
      {change !== undefined && error === undefined && (
        <div className="pending">
          <code>{change}</code>
          <Button onClick={onSave}>Save</Button>
        </div>
      )}
    </div>
  );
}

/**
 * A field's draft, reset to the saved value only when that value changes.
 * The reset happens during render, not in an effect: an effect can run after the
 * owner has already typed, and would wipe the draft back to the saved value.
 */
export function useDraft(current: string): [string, (value: string) => void] {
  const [draft, setDraft] = useState(current);
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setDraft(current);
  }
  return [draft, setDraft];
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The message for a value the server would refuse, checked as src/config.ts checks it; undefined when it is fine. */
export function invalid(setting: string, value: string): string | undefined {
  const help = helpOf(setting);
  if (help.range !== undefined) {
    if (value === "null") return undefined;
    // No leading zero: the server reads the value as JSON, where "05" is not a number.
    const n = /^(0|[1-9]\d*)$/.test(value) ? Number(value) : Number.NaN;
    const { min = 0, max = Number.MAX_SAFE_INTEGER } = help.range;
    return Number.isInteger(n) && n >= min && n <= max ? undefined : `Must be a whole number from ${min} to ${max}.`;
  }
  if (setting === "timeZone") {
    if (value === "") return "Must be an IANA time zone such as Europe/Sofia.";
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return undefined;
    } catch {
      return "Must be an IANA time zone such as Europe/Sofia.";
    }
  }
  if (setting === "awayHours" && value !== "null") {
    const hours = JSON.parse(value) as { start: string; end: string };
    return TIME.test(hours.start) && TIME.test(hours.end) ? undefined : "Must be a 24-hour time such as 23:00.";
  }
  if (setting.endsWith(".model") && value.length > 200) return "At most 200 characters.";
  return undefined;
}

export type DraftField =
  | { readonly kind: "number" | "text"; readonly placeholder?: string | undefined }
  | { readonly kind: "select"; readonly options: readonly SelectOption[] };

export interface DraftRowProps {
  setting: string;
  scope?: string | undefined;
  /** The saved value and the default, as the page sends them. */
  saved: string;
  fallback: string;
  /** An empty field sends "null". */
  nullable?: boolean | undefined;
  field: DraftField;
  /** The command a value runs, shown before it is saved. */
  command: (value: string) => string;
  /** Sends the value; called only once it is valid and confirmed. */
  save: (value: string) => void;
}

/** A row whose value is edited as a draft and sent with Save: a number, a text or a choice. */
export function DraftRow({ setting, scope, saved, fallback, nullable = false, field, command, save }: DraftRowProps) {
  const shown = (value: string) => (nullable && value === "null" ? "" : value);
  const [draft, setDraft] = useDraft(shown(saved));
  const value = nullable && draft.trim() === "" ? "null" : draft.trim();
  const error = invalid(setting, value);
  const help = helpOf(setting);
  const label = settingLabel(setting, scope);
  const onSave = () => {
    if (error !== undefined || !confirmed(setting, value, scope)) return;
    save(value);
  };
  let control: ReactNode;
  if (field.kind === "select") {
    const hint = value === "null" || value === fallback ? (optionText(help, value) ?? help.default) : optionText(help, value);
    control = <Select label={label} hint={hint} error={error} options={field.options} value={draft} onChange={setDraft} />;
  } else if (field.kind === "number") {
    control = (
      <TextField
        label={label}
        type="number"
        min={help.range?.min}
        max={help.range?.max}
        hint={rangeHint(help)}
        error={error}
        placeholder={field.placeholder}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
    );
  } else {
    control = <TextField label={label} hint={undefined} error={error} placeholder={field.placeholder} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  }
  return (
    <SettingRow
      setting={setting}
      scope={scope}
      saved={saved}
      fallback={fallback}
      draft={value}
      error={error}
      onReset={() => setDraft(shown(fallback))}
      change={value !== saved ? command(value) : undefined}
      onSave={onSave}
    >
      {control}
    </SettingRow>
  );
}
