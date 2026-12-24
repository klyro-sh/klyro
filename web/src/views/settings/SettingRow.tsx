import { createContext, type MouseEvent, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { type SettingHelp, settingHelp, type SettingTakesEffect } from "../../../../src/web/shared-settings-help";
import { Badge, Button, Select, type SelectOption, TextField } from "../../components";
import { settingHref } from "./areas";
import { OnMac } from "./on-mac";
import { invalid } from "./validate";

export { invalid };

/** Opens a setting's address without loading the page again; undefined leaves a Link to the browser. */
export const SettingLinks = createContext<((event: MouseEvent<HTMLAnchorElement>, href: string) => void) | undefined>(undefined);

const TAKES_EFFECT: Readonly<Record<SettingTakesEffect, string>> = {
  now: "Takes effect at once.",
  "next-session": "Applies to sessions started after the change.",
  restart: "Applies after klyro inbox serve restarts.",
  "remote-setup": "Applies the next time remote access is set up; if it is on, turn it off first.",
};

/** A setting's help; every key this page shows has one (areas.test.tsx checks it). */
export function helpOf(key: string): SettingHelp {
  const help = settingHelp(key);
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
 * Asks once more before a change the catalogue marks: one with a value only when
 * set to that value, such as a switch's loosening one, else on any change. False
 * when the owner declines.
 */
export function confirmed(key: string, value: string, scope?: string): boolean {
  const ask = settingHelp(key)?.confirm;
  if (ask === undefined) return true;
  if (ask.value !== undefined) return String(ask.value) === value ? window.confirm(scope === undefined ? ask.text : `${scope}: ${ask.text}`) : true;
  return window.confirm(ask.text);
}

/** What a row's last change did, shown on the row itself. */
export interface SettingResult {
  readonly text: string;
  readonly error: boolean;
}

/** Where the focus goes in a row: its first enabled field, else its first enabled button. */
export function firstControl(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>(["input", "select", "textarea"].map((tag) => `${tag}:not([disabled])`).join()) ?? row.querySelector<HTMLElement>("button:not([disabled])");
}

/**
 * Gives the focus back after a save. A busy Save is disabled, so it can lose the
 * focus: once the save settles, focus that was on Save and is now on nothing goes
 * to Save again, or to the row's first control when Save is gone.
 */
function useFocusAfterSave(busy: boolean) {
  const row = useRef<HTMLDivElement>(null);
  const fromSave = useRef(false);
  const wasBusy = useRef(false);
  useEffect(() => {
    const settled = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!settled || !fromSave.current || row.current === null) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (row.current.querySelector<HTMLElement>(".pending button") ?? firstControl(row.current))?.focus();
  }, [busy]);
  return { row, fromSave };
}

export interface SettingRowProps {
  /** The catalogue key, such as "maxWorkingSessions" or "track.autoMerge". */
  setting: string;
  /** The saved value and the default, both as the page sends them. A setting that has no default has no Reset either. */
  saved: string;
  fallback: string | undefined;
  draft: string;
  error?: string | undefined;
  onReset: () => void;
  /** The command the pending change runs; none while the draft equals the saved value. */
  change?: string | undefined;
  onSave: () => void;
  /** True while a save is under way: Save is off, so a second click cannot send it again. */
  busy?: boolean | undefined;
  /** The track ref or the helper agent's name, for a row that belongs to one. */
  scope?: string | undefined;
  /** For a control that applies on click, such as a switch: the command a click runs, shown before it runs. */
  command?: string | undefined;
  /** For a gate looser than its default: the badge that says so and what loosens it. */
  looser?: string | undefined;
  /** What the last change did. A row that passes one, even with no text, always holds its status line, so a new text is announced. */
  result?: SettingResult | undefined;
  /** The control, labelled settingLabel(setting, scope). */
  children: ReactNode;
}

/** One setting: its control, the catalogue's help, its default and when a change applies, a Reset, and Save once changed. */
export function SettingRow({ setting, saved, fallback, draft, error, onReset, change, onSave, busy = false, scope, command, looser, result, children }: SettingRowProps) {
  const help = helpOf(setting);
  const label = settingLabel(setting, scope);
  const { row, fromSave } = useFocusAfterSave(busy);
  return (
    <div ref={row} className="setting-row" data-setting={setting} data-scope={scope}>
      {children}
      <p className="setting-help">
        {help.what} {help.when}
      </p>
      <div className="setting-meta">
        <span>Default: {help.default}</span>
        <span aria-hidden="true">·</span>
        <span>{TAKES_EFFECT[help.takesEffect]}</span>
        {command !== undefined && <code className="setting-command">{command}</code>}
        {fallback !== undefined && saved !== fallback && <Badge tone="accent">changed</Badge>}
        {looser !== undefined && <Badge tone="warn">{looser}</Badge>}
        {fallback !== undefined && (
          <Button variant="secondary" size="sm" aria-label={`Reset ${label} to default`} disabled={saved === fallback && draft === fallback} onClick={onReset}>
            Reset
          </Button>
        )}
        <RowLink setting={setting} scope={scope} />
      </div>
      {change !== undefined && error === undefined && (
        <div className="pending">
          <code>{change}</code>
          <Button
            busy={busy}
            onClick={(e) => {
              fromSave.current = document.activeElement === e.currentTarget;
              onSave();
            }}
          >
            Save
          </Button>
        </div>
      )}
      {result !== undefined && (
        <p className={result.error ? "status error" : "status"} role="status">
          {result.text}
        </p>
      )}
    </div>
  );
}

/** The Link to a row's own address. */
function RowLink({ setting, scope }: { setting: string; scope?: string | undefined }) {
  const go = useContext(SettingLinks);
  const href = settingHref(setting, scope);
  return (
    <a href={href} aria-label={`Link to ${settingLabel(setting, scope)}`} onClick={(e) => go?.(e, href)}>
      Link
    </a>
  );
}

interface ShownRowProps {
  setting: string;
  /** One text, or a list's items. */
  value: string | readonly string[];
  changed: boolean;
}

/** A setting the Tailscale page shows but does not change: its value as text, and where to change it. */
export function MacSettingRow(props: ShownRowProps) {
  return <ShownSettingRow {...props} how={<OnMac />} />;
}

/**
 * A setting this page shows but does not change: its value as text, and `how` it is changed. With no control
 * to focus, the row itself takes the focus an address gives it (showRow in Settings.tsx).
 */
export function ShownSettingRow({ setting, value, changed, how }: ShownRowProps & { how: ReactNode }) {
  const id = useId();
  const help = helpOf(setting);
  return (
    <div className="setting-row" data-setting={setting} role="group" aria-labelledby={id} tabIndex={-1}>
      <span id={id} className="k-label">
        {settingLabel(setting)}
      </span>
      {typeof value === "string" ? (
        <span className="setting-value">{value}</span>
      ) : (
        <ul className="setting-value">
          {value.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      )}
      {how}
      <p className="setting-help">
        {help.what} {help.when}
      </p>
      <div className="setting-meta">
        <span>Default: {help.default}</span>
        <span aria-hidden="true">·</span>
        <span>{TAKES_EFFECT[help.takesEffect]}</span>
        {changed && <Badge tone="accent">changed</Badge>}
        <RowLink setting={setting} />
      </div>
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


export type DraftField =
  | { readonly kind: "number"; readonly placeholder?: string | undefined; /** "any" takes a fraction; the default is whole steps. */ readonly step?: "any" | undefined }
  | { readonly kind: "text"; readonly placeholder?: string | undefined }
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
  /** Sends the value; called only once it is valid and confirmed. Save stays off until it settles. */
  save: (value: string) => Promise<void>;
  /** For a gate looser than its default: the badge that says so. */
  looser?: string | undefined;
  /** What the last change did, for a row that shows it itself. */
  result?: SettingResult | undefined;
  /** What the owner should know of the saved value, shown under the control. */
  note?: string | undefined;
}

/** A row whose value is edited as a draft and sent with Save: a number, a text or a choice. */
export function DraftRow({ setting, scope, saved, fallback, nullable = false, field, command, save, looser, result, note }: DraftRowProps) {
  const shown = (value: string) => (nullable && value === "null" ? "" : value);
  const [draft, setDraft] = useDraft(shown(saved));
  const value = nullable && draft.trim() === "" ? "null" : draft.trim();
  const error = invalid(setting, value, { nullable, fraction: field.kind === "number" && field.step === "any" });
  const help = helpOf(setting);
  const label = settingLabel(setting, scope);
  const [saving, setSaving] = useState(false);
  const onSave = async () => {
    if (error !== undefined || !confirmed(setting, value, scope)) return;
    setSaving(true);
    try {
      await save(value);
    } finally {
      setSaving(false);
    }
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
        step={field.step}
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
      onSave={() => void onSave()}
      busy={saving}
      looser={looser}
      result={result}
    >
      {control}
      {note !== undefined && <p className="muted small setting-note">{note}</p>}
    </SettingRow>
  );
}
