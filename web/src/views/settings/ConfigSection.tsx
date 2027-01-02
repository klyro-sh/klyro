import { type ComponentType, Fragment, type ReactNode, useMemo } from "react";
import { type ConfigField, configCommand } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { ListField, LoadingState } from "../../components";
import type { ConfigSource } from "../Admin";
import { type SettingGroup, type ShownOnly, shownOnly } from "./areas";
import { LinearMappingRow } from "./LinearMapping";
import { RepoCodeHostsRow } from "./RepoCodeHosts";
import type { SettingResult } from "./bar-state";
import { useResult } from "./drafts";
import { useStaysOnMac } from "./on-mac";
import { SectionHeading } from "./SectionHeading";
import { SettingBlock } from "./SettingBlock";
import { confirmed, type DraftField, DraftRow, helpOf, MacSettingRow, optionText, SettingRow, ShownSettingRow, settingLabel, useDraft } from "./SettingRow";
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
      {remote ? "Register one on Klyro's Mac first." : "Register one under Access on the localhost page, or run the command the page shows in a terminal."}
    </p>
  );
}

/**
 * The rows of a section built on the config view, a block per group. A row
 * shows only what the server answered, never a default in place of a value the
 * page could not read; the page says above its tabs why it could not. With `notices`, each group has its own notice of the
 * rows that need a passkey, for a section where only some groups are built so.
 * `inPlace` gives what a group shows under its line in place of its rows, by title, and `before` what stands above a
 * key's row, by key.
 */
export function ConfigGroups({ groups, config, notices = false, inPlace = {}, before = {} }: { groups: readonly SettingGroup[]; config: ConfigSource; notices?: boolean; inPlace?: Readonly<Record<string, ReactNode>>; before?: Readonly<Record<string, ReactNode>> }) {
  const { view, error, save } = config;
  return (
    <>
      {view === undefined && error === undefined && <LoadingState />}
      {view !== undefined &&
        groups.map((group) => (
          <SettingBlock key={group.title} title={group.title} about={group.about}>
            {notices && <SignedNotice groups={[group]} config={config} />}
            {inPlace[group.title] ??
              group.keys.map((key) => {
                const field = view.fields.find((f) => f.key === key);
                return (
                  <Fragment key={key}>
                    {before[key]}
                    {field !== undefined && <ConfigFieldRow field={field} fields={view.fields} save={save} />}
                  </Fragment>
                );
              })}
          </SettingBlock>
        ))}
    </>
  );
}

export interface RowProps {
  field: ConfigField;
  /** Every field of the config view, for a row that depends on another setting. */
  fields: readonly ConfigField[];
  /** The value in use and the default, as `klyro config set` takes them. */
  saved: string;
  fallback: string;
  /** Sends a value and says what came of it; the row shows that. */
  save: (value: string) => Promise<SettingResult>;
}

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
const OWN_ROWS: Readonly<Record<string, ComponentType<RowProps>>> = { "providers.linear": LinearMappingRow, "providers.repoCodeHosts": RepoCodeHostsRow };

/** The row of one field of the config view: by its type or its key, or `as` another one; with no control where this page cannot change it. */
export function ConfigFieldRow({ field, fields, save, as }: { field: ConfigField; fields: readonly ConfigField[]; save: ConfigSource["save"]; as?: ComponentType<RowProps> }) {
  const staysOnMac = useStaysOnMac();
  const onMac = staysOnMac(field.key);
  const only = shownOnly(field);
  if (onMac || only !== undefined) {
    const changed = field.default === undefined ? field.set : asText(field.value) !== asText(field.default);
    const shown = { setting: field.key, value: valueText(field), choice: asText(field.value), changed };
    return onMac || only === undefined ? <MacSettingRow {...shown} /> : <ShownSettingRow {...shown} how={<HowChanged setting={field.key} shown={only} fields={fields} />} />;
  }
  const Row = as ?? OWN_ROWS[field.key] ?? (field.type === "list" ? ListRow : FieldRow);
  return (
    <Row
      field={field}
      fields={fields}
      saved={asText(field.value)}
      fallback={asText(field.default ?? field.value)}
      save={(value) => save(field, value)}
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
  return value === "null" ? "Not set" : asText(value);
}

/** The text of a gate the server says is looser than its default. */
const looserText = ({ looser }: ConfigField): string | undefined => (looser === true ? "looser than default" : undefined);

/** The control of a field that is no list. The App id has no lower bound, so it is a text: a number field would have buttons that step through ids. */
function draftField({ type, nullable, min, max, choices = [] }: ConfigField): DraftField {
  if (type === "boolean") return { kind: "switch" };
  if (type === "enum") {
    const options = choices.map((value) => ({ value, label: value }));
    return { kind: "select", options: nullable ? [{ value: "", label: "Not set" }, ...options] : options };
  }
  const placeholder = nullable ? "Not set" : undefined;
  if (min !== undefined && max !== undefined) return { kind: "number", placeholder, step: type === "number" ? "any" : undefined };
  return { kind: "text", placeholder };
}

/** A switch, a choice, a number or a text, edited as a draft. */
function FieldRow({ field, saved, fallback, save }: RowProps) {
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
      keepsLine
      looser={looserText(field)}
    />
  );
}

/** A list, edited as a draft and saved whole. */
function ListRow({ field, saved, fallback, save }: RowProps) {
  const { key, choices } = field;
  const [result, send] = useResult(save);
  const [draft, setDraft] = useDraft(saved);
  // ListField places the focus when the array changes, so it changes only with the draft.
  const items = useMemo(() => JSON.parse(draft) as string[], [draft]);
  const error = invalidList(key, draft);
  return (
    <SettingRow
      setting={key}
      shape="parts"
      saved={saved}
      fallback={fallback}
      draft={draft}
      error={error}
      onReset={() => setDraft(fallback)}
      edit={{ command: configCommand(key, draft), onSave: async () => (error !== undefined || !confirmed(key, draft) ? undefined : send(draft)), onUndo: setDraft }}
      looser={looserText(field)}
      result={result}
    >
      {(describedBy, busy) => (
        <ListField
          label={settingLabel(key)}
          labelHidden
          describedBy={describedBy}
          items={items}
          onChange={(next) => setDraft(JSON.stringify(next))}
          validate={(item) => invalidItem(key, item)}
          choices={choices?.map((value) => ({ value, label: `${value}: ${optionText(helpOf(key), value) ?? ""}` }))}
          error={error}
          disabled={busy}
        />
      )}
    </SettingRow>
  );
}
