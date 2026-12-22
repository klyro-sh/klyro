import { useMemo, useState } from "react";
import { type ConfigField, configCommand } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { ErrorState, ListField, LoadingState, Toggle } from "../../components";
import type { ConfigSource } from "../Admin";
import { confirmed, DraftRow, helpOf, invalid, optionText, type SettingResult, SettingRow, settingLabel, useDraft } from "./SettingRow";
import { invalidItem } from "./validate";

const GROUPS = [
  { title: "Sandbox", keys: ["sessions.sandbox.enabled", "sessions.sandbox.whenUnavailable", "sessions.sandbox.writable", "sessions.network.allow"] },
  { title: "Before a merge", keys: ["qualityGate.requiredScanners", "qualityGate.semgrepConfig", "github.checksApp.id", "sensitivePaths", "github.acceptedBypass"] },
] as const;

/**
 * The settings that hold the sandbox and the merge checks. Each change asks the
 * catalogue's question and is signed with the passkey. A row shows only what the
 * server answered, never a default in place of a value the page could not read.
 */
export function Safety({ config }: { config: ConfigSource }) {
  const { view, error } = config;
  const onTailscale = useActions().remote;
  return (
    <section aria-labelledby="safety">
      <h2 id="safety">Safety</h2>
      <p className="muted small setting-note">
        The guard, the permission mode and the Claude Code command are not here yet. Set them in All settings under <code>runtimes</code>, or in a terminal with{" "}
        <code>klyro config set runtimes.claude-code.plugin</code>, <code>klyro config set runtimes.claude-code.permissionMode</code> or <code>klyro config set runtimes.claude-code.command</code> and a value.
      </p>
      {onTailscale ? (
        <p className="notice">These settings change only on the localhost page on Klyro's machine.</p>
      ) : (
        view?.passkey === false && <p className="notice">A change here needs your passkey. Register one under Access, or run the command a row shows in a terminal.</p>
      )}
      {error !== undefined && <ErrorState title="Could not load the settings" message={error} />}
      {view === undefined && error === undefined && <LoadingState />}
      {view !== undefined &&
        GROUPS.map(({ title, keys }) => (
          <div key={title} className="setting-list">
            <h3>{title}</h3>
            {keys.map((key) => {
              const field = view.fields.find((f) => f.key === key);
              return field !== undefined && <SafetyRow key={key} field={field} save={config.save} />;
            })}
          </div>
        ))}
    </section>
  );
}

interface RowProps {
  field: ConfigField;
  /** The value in use and the default, as `klyro config set` takes them. */
  saved: string;
  fallback: string;
  result: SettingResult;
  save: (value: string) => Promise<void>;
}

const NO_RESULT: SettingResult = { text: "", error: false };

function SafetyRow({ field, save }: { field: ConfigField; save: ConfigSource["save"] }) {
  const [result, setResult] = useState(NO_RESULT);
  const Row = field.type === "boolean" ? ToggleRow : field.type === "list" ? ListRow : FieldRow;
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

/** A value given as JSON, as `klyro config set` takes it: a text without its quotes, the rest as JSON. */
function asText(json: string): string {
  const value: unknown = JSON.parse(json);
  return typeof value === "string" ? value : json;
}

/** A switch that applies on click: it shows the saved value until the server has accepted another. */
function ToggleRow({ field: { key }, saved, fallback, result, save }: RowProps) {
  const [saving, setSaving] = useState(false);
  const set = async (value: string) => {
    if (saving || !confirmed(key, value)) return;
    setSaving(true);
    await save(value);
    setSaving(false);
  };
  const on = saved === "true";
  return (
    <SettingRow setting={key} saved={saved} fallback={fallback} draft={saved} command={configCommand(key, String(!on))} onReset={() => void set(fallback)} onSave={() => undefined} result={result}>
      <Toggle label={settingLabel(key)} hint={optionText(helpOf(key), saved)} checked={on} onChange={(checked) => void set(String(checked))} />
    </SettingRow>
  );
}

/** A choice or a text. The App id is a text too: a number field's hint would show its range, up to 9007199254740991. */
function FieldRow({ field: { key, type, nullable, choices = [] }, saved, fallback, result, save }: RowProps) {
  return (
    <DraftRow
      setting={key}
      saved={saved}
      fallback={fallback}
      nullable={nullable}
      field={type === "enum" ? { kind: "select", options: choices.map((value) => ({ value, label: value })) } : { kind: "text", placeholder: nullable ? "None" : undefined }}
      command={(value) => configCommand(key, value)}
      save={save}
      result={result}
    />
  );
}

/** A list, edited as a draft and saved whole. */
function ListRow({ field: { key, choices }, saved, fallback, result, save }: RowProps) {
  const [draft, setDraft] = useDraft(saved);
  // ListField places the focus when the array changes, so it changes only with the draft.
  const items = useMemo(() => JSON.parse(draft) as string[], [draft]);
  const [saving, setSaving] = useState(false);
  const error = invalid(key, draft);
  const onSave = async () => {
    if (!confirmed(key, draft)) return;
    setSaving(true);
    await save(draft);
    setSaving(false);
  };
  return (
    <SettingRow
      setting={key}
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
      result={result}
    >
      <ListField
        label={settingLabel(key)}
        items={items}
        onChange={(next) => setDraft(JSON.stringify(next))}
        validate={(item) => invalidItem(key, item)}
        choices={choices?.map((value) => ({ value, label: `${value}: ${optionText(helpOf(key), value) ?? ""}` }))}
        error={error}
        disabled={saving}
      />
    </SettingRow>
  );
}
