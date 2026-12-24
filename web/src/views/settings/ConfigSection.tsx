import { type ComponentType, type ReactNode, useMemo, useState } from "react";
import { type ConfigField, configCommand } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { ErrorState, ListField, LoadingState, Toggle } from "../../components";
import type { ConfigSource } from "../Admin";
import { type SettingGroup, type ShownOnly, shownOnly } from "./areas";
import { LinearMappingRow } from "./LinearMapping";
import { useStaysOnMac } from "./on-mac";
import { SectionHeading } from "./SectionHeading";
import { confirmed, type DraftField, DraftRow, helpOf, MacSettingRow, optionText, type SettingResult, SettingRow, ShownSettingRow, settingLabel, useDraft } from "./SettingRow";
import { invalidItem, invalidList } from "./validate";

/** A section of config rows, with a notice of the rows that need a passkey while none is registered. `headingHidden` is for one whose heading repeats its tab. */
export function ConfigSection({ id, title, headingHidden = false, groups, config }: { id: string; title: string; headingHidden?: boolean; groups: readonly SettingGroup[]; config: ConfigSource }) {
  return (
    <section aria-labelledby={id}>
      {headingHidden ? <SectionHeading id={id}>{title}</SectionHeading> : <h2 id={id}>{title}</h2>}
      <SignedNotice groups={groups} config={config} />
      <ConfigGroups groups={groups} config={config} />
    </section>
  );
}

/** Names the rows whose change needs a passkey while the Mac has none: only rows this page can change. */
export function SignedNotice({ groups, config: { view } }: { groups: readonly SettingGroup[]; config: ConfigSource }) {
  const { remote } = useActions();
  const staysOnMac = useStaysOnMac();
  if (view?.passkey !== false) return null;
  // The server says which fields are signed; the page keeps no list of its own.
  const signed = groups.flatMap((group) => group.keys).filter((key) => !staysOnMac(key) && view.fields.some((f) => f.key === key && f.signed && shownOnly(f) === undefined));
  if (signed.length === 0) return null;
  const names = signed.map((key) => settingLabel(key)).join(", ");
  return (
    <p className="notice">
      A change of these needs {remote ? "a" : "your"} passkey: {names}.{" "}
      {remote ? "Register one on Klyro's Mac first." : "Register one under Access on the localhost page, or run the command a row shows in a terminal."}
    </p>
  );
}

/**
 * The rows of a section built on the config view, under their headings. A row
 * shows only what the server answered, never a default in place of a value the
 * page could not read. With `notices`, each group has its own notice of the
 * rows that need a passkey, for a section where only some groups are built so.
 * `inPlace` gives what a group shows under its heading in place of its rows, by title.
 */
export function ConfigGroups({ groups, config, notices = false, inPlace = {} }: { groups: readonly SettingGroup[]; config: ConfigSource; notices?: boolean; inPlace?: Readonly<Record<string, ReactNode>> }) {
  const { view, error, save } = config;
  return (
    <>
      {error !== undefined && <ErrorState title="Could not load the settings" message={error} />}
      {view === undefined && error === undefined && <LoadingState />}
      {view !== undefined &&
        groups.map((group) => (
          <div key={group.title} className="setting-list">
            <h3>{group.title}</h3>
            {notices && <SignedNotice groups={[group]} config={config} />}
            {inPlace[group.title] ??
              group.keys.map((key) => {
                const field = view.fields.find((f) => f.key === key);
                return field !== undefined && <ConfigFieldRow key={key} field={field} fields={view.fields} save={save} />;
              })}
          </div>
        ))}
    </>
  );
}

export interface RowProps {
  field: ConfigField;
  /** The value in use and the default, as `klyro config set` takes them. */
  saved: string;
  fallback: string;
  /** What the last change did, shown on the row. */
  result: SettingResult;
  save: (value: string) => Promise<void>;
}

const NO_RESULT: SettingResult = { text: "", error: false };

/** How the value of a key with no control is changed. */
export function HowChanged({ setting, shown, fields }: { setting: string; shown: ShownOnly; fields: readonly ConfigField[] }) {
  return (
    <>
      {shown.how(fields)}
      {shown.command !== undefined && (
        <>
          {" "}
          <code>{configCommand(setting, shown.command)}</code>
        </>
      )}
    </>
  );
}

/** The keys whose value has fields of its own. */
const OWN_ROWS: Readonly<Record<string, ComponentType<RowProps>>> = { "providers.linear": LinearMappingRow };

/** The row of one field of the config view: by its type or its key, or `as` another one; with no control where this page cannot change it. */
export function ConfigFieldRow({ field, fields, save, as }: { field: ConfigField; fields: readonly ConfigField[]; save: ConfigSource["save"]; as?: ComponentType<RowProps> }) {
  const [result, setResult] = useState(NO_RESULT);
  const staysOnMac = useStaysOnMac();
  const onMac = staysOnMac(field.key);
  const only = shownOnly(field);
  if (onMac || only !== undefined) {
    const changed = field.default === undefined ? field.set : asText(field.value) !== asText(field.default);
    const shown = { setting: field.key, value: valueText(field), choice: asText(field.value), changed };
    return onMac || only === undefined ? <MacSettingRow {...shown} /> : <ShownSettingRow {...shown} how={<HowChanged setting={field.key} shown={only} fields={fields} />} />;
  }
  const Row = as ?? OWN_ROWS[field.key] ?? (field.type === "boolean" ? ToggleRow : field.type === "list" ? ListRow : FieldRow);
  return (
    <Row
      field={field}
      saved={asText(field.value)}
      fallback={asText(field.default ?? field.value)}
      result={result}
      save={async (value) => {
        // An old result must not stand beside a change that is still being signed.
        setResult(NO_RESULT);
        setResult(await save(field, value));
      }}
    />
  );
}

/** The value a JSON text holds; undefined when it is not JSON, so that one bad value cannot take the section down. */
function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** A value given as JSON, as `klyro config set` takes it: a text without its quotes, the rest as it is. */
function asText(json: string): string {
  const value = parsed(json);
  return typeof value === "string" ? value : json;
}

/** A value as its control reads it, for a row with no control. */
function valueText({ type, value }: ConfigField): string | readonly string[] {
  if (type === "boolean") return value === "true" ? "On" : "Off";
  if (type === "list") {
    const items = parsed(value);
    if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) return asText(value);
    return items.length > 0 ? items : "None";
  }
  if (type === "object") {
    const map = parsed(value);
    if (typeof map !== "object" || map === null || Array.isArray(map)) return asText(value);
    const entries = Object.entries(map);
    if (!entries.every(([, item]) => typeof item === "string")) return asText(value);
    return entries.length > 0 ? entries.map(([name, item]) => `${name}: ${item}`) : "None";
  }
  return value === "null" ? "Not set" : asText(value);
}

/** The text of a gate the server says is looser than its default. */
const looserText = ({ looser }: ConfigField): string | undefined => (looser === true ? "looser than default" : undefined);

/** A switch that applies on click: it shows the saved value until the server has accepted another. */
function ToggleRow({ field, saved, fallback, result, save }: RowProps) {
  const { key } = field;
  const [saving, setSaving] = useState(false);
  const set = async (value: string) => {
    if (saving || !confirmed(key, value)) return;
    setSaving(true);
    await save(value);
    setSaving(false);
  };
  const on = saved === "true";
  return (
    <SettingRow setting={key} shape="switch" saved={saved} fallback={fallback} draft={saved} command={configCommand(key, String(!on))} onReset={() => void set(fallback)} onSave={() => undefined} looser={looserText(field)} result={result}>
      {(describedBy) => <Toggle label={settingLabel(key)} labelHidden describedBy={describedBy} checked={on} onChange={(checked) => void set(String(checked))} />}
    </SettingRow>
  );
}

/** The control of a field that is neither a switch nor a list. The App id has no lower bound, so it is a text: a number field would have buttons that step through ids. */
function draftField({ type, nullable, min, max, choices = [] }: ConfigField): DraftField {
  if (type === "enum") {
    const options = choices.map((value) => ({ value, label: value }));
    return { kind: "select", options: nullable ? [{ value: "", label: "Not set" }, ...options] : options };
  }
  const placeholder = nullable ? "Not set" : undefined;
  if (min !== undefined && max !== undefined) return { kind: "number", placeholder, step: type === "number" ? "any" : undefined };
  return { kind: "text", placeholder };
}

/** A choice, a number or a text, edited as a draft. */
function FieldRow({ field, saved, fallback, result, save }: RowProps) {
  const { key, nullable } = field;
  return (
    <DraftRow
      setting={key}
      saved={saved}
      fallback={fallback}
      nullable={nullable}
      field={draftField(field)}
      command={(value) => configCommand(key, value)}
      save={save}
      looser={looserText(field)}
      result={result}
    />
  );
}

/** A list, edited as a draft and saved whole. */
function ListRow({ field, saved, fallback, result, save }: RowProps) {
  const { key, choices } = field;
  const [draft, setDraft] = useDraft(saved);
  // ListField places the focus when the array changes, so it changes only with the draft.
  const items = useMemo(() => JSON.parse(draft) as string[], [draft]);
  const [saving, setSaving] = useState(false);
  const error = invalidList(key, draft);
  const onSave = async () => {
    if (!confirmed(key, draft)) return;
    setSaving(true);
    await save(draft);
    setSaving(false);
  };
  return (
    <SettingRow
      setting={key}
      shape="parts"
      saved={saved}
      fallback={fallback}
      draft={draft}
      error={error}
      onReset={() => {
        if (!saving) setDraft(fallback);
      }}
      change={draft !== saved ? configCommand(key, draft) : undefined}
      onSave={() => void onSave()}
      busy={saving}
      looser={looserText(field)}
      result={result}
    >
      {(describedBy) => (
        <ListField
          label={settingLabel(key)}
          labelHidden
          describedBy={describedBy}
          items={items}
          onChange={(next) => setDraft(JSON.stringify(next))}
          validate={(item) => invalidItem(key, item)}
          choices={choices?.map((value) => ({ value, label: `${value}: ${optionText(helpOf(key), value) ?? ""}` }))}
          error={error}
          disabled={saving}
        />
      )}
    </SettingRow>
  );
}
