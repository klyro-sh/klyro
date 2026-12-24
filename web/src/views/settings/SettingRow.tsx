import { createContext, type MouseEvent, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { type SettingHelp, settingHelp, type SettingTakesEffect } from "../../../../src/web/shared-settings-help";
import { Button, NumberField, Select, type SelectOption, TextField } from "../../components";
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

/** The first sentence of a setting's `what`, up to the first full stop that a space follows, and the rest; "" when there is none. */
export function splitHelp(what: string): readonly [sentence: string, rest: string] {
  const end = what.indexOf(". ");
  return end === -1 ? [what, ""] : [what.slice(0, end + 1), what.slice(end + 2)];
}

/** The range the schema allows, such as "1–20". One with an open end has none: the App id's greatest value says nothing to the owner. */
function rangeText({ range }: SettingHelp): string | undefined {
  return range?.min === undefined || range.max === undefined ? undefined : `${range.min}–${range.max}`;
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

/** A line the owner sees without a press: `warn` stands out, and `error` says that something is wrong. */
export interface Line {
  readonly key: string;
  readonly text: ReactNode;
  readonly warn?: boolean;
  readonly error?: boolean;
}

/** The lines a value gives a row, in their order. */
function linesOf({ chosen, changed, looser, note }: { chosen?: string | undefined; changed: boolean; looser?: string | undefined; note?: string | undefined }): Line[] {
  return [
    ...(chosen !== undefined ? [{ key: "chosen", text: chosen }] : []),
    ...(changed ? [{ key: "changed", text: "Changed from the default." }] : []),
    ...(looser !== undefined ? [{ key: "looser", text: looser, warn: true }] : []),
    ...(note !== undefined ? [{ key: "note", text: note }] : []),
  ];
}

const lineClass = ({ warn, error }: Line) => `setting-line${warn === true ? " setting-looser" : ""}${error === true ? " setting-error" : ""}`;

/** A row's text and the ids of its sentence, if it has one, and its lines, which describe its control. */
export function rowText(id: string, name: ReactNode, sentence: ReactNode, lines: readonly Line[]): { readonly text: ReactNode; readonly describedBy: string } {
  return {
    describedBy: [...(sentence === undefined ? [] : [`${id}-what`]), ...lines.map(({ key }) => `${id}-${key}`)].join(" "),
    text: (
      <div className="setting-text">
        <p className="setting-name">{name}</p>
        {sentence !== undefined && (
          <p id={`${id}-what`} className="setting-help">
            {sentence}
          </p>
        )}
        {lines.map((line) => (
          <p key={line.key} id={`${id}-${line.key}`} className={lineClass(line)}>
            {line.text}
          </p>
        ))}
      </div>
    ),
  };
}

/** A choice as More names it: a switch's two as the page shows them, another's as the command takes it. */
const choiceName = (value: string) => (value === "true" ? "On" : value === "false" ? "Off" : value);

/** What is one press away, under "More"; a screen reader hears what it is about. */
export function RowMore({ about, children }: { about: string; children: ReactNode }) {
  return (
    <details className="setting-more">
      <summary>
        More<span className="k-sr-only"> about {about}</span>
      </summary>
      <div className="setting-about">{children}</div>
    </details>
  );
}

/** The command a press on a row's control runs, as More shows it before it runs. */
export function PressRuns({ command }: { command: string }) {
  return (
    <p>
      A press runs <code>{command}</code>
    </p>
  );
}

/** What a setting's More holds: the rest of the help, its choices, range and default, when a change applies, and `children`. */
function More({ help, about, children }: { help: SettingHelp; about: string; children?: ReactNode }) {
  const rest = splitHelp(help.what)[1];
  const range = rangeText(help);
  return (
    <RowMore about={about}>
      {rest !== "" && <p>{rest}</p>}
      <p>{help.when}</p>
      {help.options !== undefined && (
        <ul>
          {help.options.map(({ value, text }) => (
            <li key={value}>
              <strong>{choiceName(value)}</strong>: {text}
            </li>
          ))}
        </ul>
      )}
      {range !== undefined && <p>Range: {range}</p>}
      <p>Default: {help.default}</p>
      <p>{TAKES_EFFECT[help.takesEffect]}</p>
      {children}
    </RowMore>
  );
}

/**
 * Where a row's control stands: a "switch" and a "number" at the right at every width, a "field" there and on a phone
 * under the text, and "parts", a control of several, under the text always.
 */
export type RowShape = "switch" | "number" | "field" | "parts";

export interface SettingRowProps {
  /** The catalogue key, such as "maxWorkingSessions" or "track.autoMerge". */
  setting: string;
  /** The name the row shows, where the heading above already says whose it is; the catalogue's title without it. */
  name?: string | undefined;
  shape: RowShape;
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
  /** For a control that applies on click, such as a switch: the command a click runs, which More shows before it runs. */
  command?: string | undefined;
  /** For a gate looser than its default: the text that says so and what loosens it. */
  looser?: string | undefined;
  /** The text of the option a select shows. */
  chosen?: string | undefined;
  /** What the owner should know of the saved value. */
  note?: string | undefined;
  /** The unit of a number, drawn beside it. */
  unit?: string | undefined;
  /** What the last change did. A row that passes one, even with no text, always holds its status line, so a new text is announced. */
  result?: SettingResult | undefined;
  /** The control, labelled settingLabel(setting, scope) and described by the ids it is given: the row's sentence, its lines and the unit. */
  children: (describedBy: string) => ReactNode;
}

/**
 * One setting: its name and what it does at the left with what the owner must see, its control at the right, and Save
 * with the change's warning once it is changed. The rest of its help, its default, Reset and Link are under More, which
 * comes last: the focus goes to the first control in the row.
 */
export function SettingRow({ setting, name, shape, saved, fallback, draft, error, onReset, change, onSave, busy = false, scope, command, looser, chosen, note, unit, result, children }: SettingRowProps) {
  const id = useId();
  const help = helpOf(setting);
  const label = settingLabel(setting, scope);
  const { row, fromSave } = useFocusAfterSave(busy);
  const applies = help.takesEffect === "now" ? undefined : TAKES_EFFECT[help.takesEffect];
  const lines = linesOf({ chosen, changed: fallback !== undefined && saved !== fallback, looser, note });
  // A switch has no Save to say it beside.
  if (command !== undefined && applies !== undefined) lines.push({ key: "applies", text: applies });
  const { text, describedBy } = rowText(id, name ?? help.title, splitHelp(help.what)[0], lines);
  return (
    <div ref={row} className={`setting-row setting-row-${shape}`} data-setting={setting} data-scope={scope}>
      {text}
      <div className="setting-control">
        {children(unit === undefined ? describedBy : `${describedBy} ${id}-unit`)}
        {unit !== undefined && (
          <span id={`${id}-unit`} className="setting-unit">
            {unit}
          </span>
        )}
      </div>
      {change !== undefined && error === undefined && (
        <div className="pending">
          <p>{help.when}</p>
          {applies !== undefined && <p>{applies}</p>}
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
      <More help={help} about={label}>
        {command !== undefined && <PressRuns command={command} />}
        <div className="setting-actions">
          {fallback !== undefined && (
            <Button variant="text" size="sm" aria-label={`Reset ${label} to default`} disabled={saved === fallback && draft === fallback} onClick={onReset}>
              Reset
            </Button>
          )}
          <RowLink setting={setting} scope={scope} />
        </div>
      </More>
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
  /** The name the row shows, as SettingRow's. */
  name?: string | undefined;
  /** One text, or a list's items. */
  value: string | readonly string[];
  /** The value as the catalogue's choices name it, where it can be one of them. */
  choice?: string | undefined;
  changed: boolean;
  /** What the owner should know of the value. */
  note?: string | undefined;
}

/** A setting the Tailscale page shows but does not change: its value as text, and where to change it. */
export function MacSettingRow(props: ShownRowProps) {
  return <ShownSettingRow {...props} how={<OnMac />} />;
}

/** The longest value that stands at the right of its row; a longer one, such as a path, stands under the text. */
const SHORT_VALUE = 30;

/**
 * A setting this page shows but does not change: its value as text, and `how` it is changed. With no control
 * to focus, the row itself takes the focus an address gives it (showRow in use-place.ts).
 */
export function ShownSettingRow({ setting, name, value, choice, changed, note, how }: ShownRowProps & { how: ReactNode }) {
  const id = useId();
  const help = helpOf(setting);
  const label = settingLabel(setting);
  const lines = linesOf({ chosen: choice === undefined ? undefined : optionText(help, choice), changed, note });
  const { text, describedBy } = rowText(id, name ?? help.title, splitHelp(help.what)[0], [...lines, { key: "how", text: how }]);
  const short = typeof value === "string" && value.length <= SHORT_VALUE;
  return (
    <div className={`setting-row ${short ? "setting-row-shown" : "setting-row-parts"}`} data-setting={setting} role="group" aria-label={label} aria-describedby={describedBy} tabIndex={-1}>
      {text}
      <div className="setting-control">
        {typeof value === "string" ? (
          <span className="setting-value">{value}</span>
        ) : (
          <ul className="setting-value">
            {value.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        )}
      </div>
      <More help={help} about={label}>
        <div className="setting-actions">
          <RowLink setting={setting} />
        </div>
      </More>
    </div>
  );
}

/** A key with no value to show on this page: what it is and `how` it is changed. It has no address, so no Link. */
export function KeySettingRow({ setting, how }: { setting: string; how: ReactNode }) {
  const id = useId();
  const help = helpOf(setting);
  return (
    <div className="setting-row setting-row-parts">
      {rowText(id, help.title, splitHelp(help.what)[0], [{ key: "how", text: how }]).text}
      <More help={help} about={settingLabel(setting)} />
    </div>
  );
}

/**
 * A choice of the page's own that is no key of the config, such as the theme: it looks as a setting's row with a field,
 * with no help, no address and nothing to save. `children` gets the id of its sentence, which describes the control.
 */
export function PageRow({ name, sentence, children }: { name: string; sentence: string; children: (describedBy: string) => ReactNode }) {
  const { text, describedBy } = rowText(useId(), name, sentence, []);
  return (
    <div className="setting-row setting-row-field">
      {text}
      <div className="setting-control">{children(describedBy)}</div>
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
  /** The name the row shows, as SettingRow's. */
  name?: string | undefined;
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
  /** For a gate looser than its default: the text that says so. */
  looser?: string | undefined;
  /** What the last change did, for a row that shows it itself. */
  result?: SettingResult | undefined;
  /** What the owner should know of the saved value. */
  note?: string | undefined;
}

/** A row whose value is edited as a draft and sent with Save: a number, a text or a choice. */
export function DraftRow({ setting, name, scope, saved, fallback, nullable = false, field, command, save, looser, result, note }: DraftRowProps) {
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
  const shared = { label, labelHidden: true, error };
  const placeholder = field.kind === "select" ? undefined : field.placeholder;
  const control = (describedBy: string): ReactNode => {
    if (field.kind === "select") return <Select {...shared} describedBy={describedBy} options={field.options} value={draft} onChange={setDraft} />;
    const range = { min: help.range?.min, max: help.range?.max };
    if (field.kind === "number" && field.step === undefined) return <NumberField {...shared} {...range} describedBy={describedBy} placeholder={placeholder} value={draft} onChange={setDraft} />;
    const type = field.kind === "number" ? { type: "number", step: field.step, ...range } : {};
    return <TextField {...shared} {...type} describedBy={describedBy} placeholder={placeholder} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  };
  // The default's text stands for a choice that means the default and has none of its own.
  const chosen = field.kind !== "select" ? undefined : (optionText(help, value) ?? (value === "null" || value === fallback ? help.default : undefined));
  return (
    <SettingRow
      setting={setting}
      name={name}
      // A number that may be empty shows what applies then, which needs a phone's whole width.
      shape={field.kind === "number" && !nullable ? "number" : "field"}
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
      chosen={chosen}
      note={note}
      unit={field.kind === "number" ? help.units : undefined}
      result={result}
    >
      {control}
    </SettingRow>
  );
}
