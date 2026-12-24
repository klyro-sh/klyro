import { useState } from "react";
import { configCommand } from "../../../../src/web/shared-admin";
import { TextField } from "../../components";
import type { RowProps } from "./ConfigSection";
import { useResult } from "./drafts";
import { confirmed, SettingRow, settingLabel, useDraft } from "./SettingRow";
import { invalidMapping, MAPPING_FIELDS, type MappingDraft, type MappingField, mappingValue } from "./validate";

/** What `providers.linear` is while no mapping is saved. */
const NONE = "null";

const FIELDS: Readonly<Record<MappingField, { readonly name: string; readonly hint: string }>> = {
  workspace: { name: "workspace", hint: "The name in its address: acme in linear.app/acme" },
  prefix: { name: "prefix", hint: "The start of its issues' ids: APP in APP-123" },
  team: { name: "team UUID", hint: "The team's id in Linear, not its name" },
  repo: { name: "repo", hint: "The GitHub repo its issues are worked on in, as owner/repo" },
};

/** A saved `providers.linear` value as its fields hold it; empty fields for none. */
function mappingDraft(json: string): MappingDraft {
  const saved = (JSON.parse(json) ?? {}) as Readonly<Record<string, unknown>>;
  const text = (name: MappingField) => (typeof saved[name] === "string" ? saved[name] : "");
  return { workspace: text("workspace"), prefix: text("prefix"), team: text("team"), repo: text("repo") };
}

/** The Linear team mapping: four fields, saved and reset as one value of `providers.linear`. */
export function LinearMappingRow({ field: { key }, saved, save }: RowProps) {
  const [result, sent] = useResult(save);
  const before = mappingDraft(saved);
  const drafts = {
    workspace: useDraft(before.workspace),
    prefix: useDraft(before.prefix),
    team: useDraft(before.team),
    repo: useDraft(before.repo),
  };
  const [resetting, setResetting] = useState(false);
  const draft: MappingDraft = { workspace: drafts.workspace[0], prefix: drafts.prefix[0], team: drafts.team[0], repo: drafts.repo[0] };
  const errors = invalidMapping(draft);
  const label = settingLabel(key);
  const mapped = saved !== NONE;
  const value = JSON.stringify(mappingValue(draft));
  const empty = MAPPING_FIELDS.every((name) => draft[name] === "");
  /** Puts a value in the fields, as `providers.linear` holds it. */
  const put = (json: string) => {
    const next = mappingDraft(json);
    for (const name of MAPPING_FIELDS) drafts[name][1](next[name]);
  };
  const error = Object.keys(errors).length === 0 ? undefined : "The mapping is not valid.";
  /** Reset of a saved mapping is sent at once. */
  const remove = async () => {
    if (resetting || !confirmed(key, NONE)) return;
    setResetting(true);
    try {
      await sent(NONE);
    } finally {
      setResetting(false);
    }
  };
  return (
    <SettingRow
      setting={key}
      shape="parts"
      // As a draft is written, so that the two compare.
      saved={mapped ? JSON.stringify(mappingValue(before)) : NONE}
      fallback={NONE}
      draft={empty ? NONE : value}
      error={error}
      // Accepted, the saved value changes and the fields follow it; until then they keep what they hold.
      onReset={() => (mapped ? void remove() : put(NONE))}
      edit={{ command: configCommand(key, value), onSave: async () => (error !== undefined || !confirmed(key, value) ? undefined : sent(value)), onUndo: put }}
      busy={resetting}
      result={result}
    >
      {(describedBy, busy) => (
        <div className="setting-form" role="group" aria-label={label} aria-describedby={describedBy}>
          {MAPPING_FIELDS.map((name) => (
            <TextField
              key={name}
              label={`${label} ${FIELDS[name].name}`}
              hint={FIELDS[name].hint}
              // An empty field is wrong once a saved one was emptied.
              error={draft[name] === "" && before[name] === "" ? undefined : errors[name]}
              value={draft[name]}
              disabled={busy}
              autoComplete="off"
              onChange={(e) => drafts[name][1](e.target.value)}
            />
          ))}
        </div>
      )}
    </SettingRow>
  );
}
