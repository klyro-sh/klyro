import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { configCommand } from "../../../../src/web/shared-admin";
import { Button, Select, TextField } from "../../components";
import { PLAIN, readEnvironments } from "../environments/words";
import type { RowProps } from "./ConfigSection";
import { useResult } from "./drafts";
import { helpOf, SettingRow, settingLabel, useDraft } from "./SettingRow";
import { invalidProvider, isOwnSecret, PROVIDER_APIS, type ProviderDraft, providerValue } from "./validate";

/** What the page knows of the stored secrets' names, which alone it reads: never a value. */
type NamesState =
  | { readonly kind: "unread" | "reading" | "failed" | "unlisted" }
  /** The names an API key may have. */
  | { readonly kind: "read"; readonly names: readonly string[] };

interface StoredNames {
  readonly state: NamesState;
  /** Reads the names again. */
  readonly again: () => void;
}

/** The one read of the names, for every card and the form. */
export const NamesContext = createContext<StoredNames>({ state: { kind: "unread" }, again: () => undefined });

async function readNames(): Promise<NamesState> {
  try {
    const { stored }: { readonly stored?: unknown } = await readEnvironments();
    if (stored === undefined) return { kind: "unlisted" };
    if (!Array.isArray(stored) || !stored.every((name) => typeof name === "string")) return { kind: "failed" };
    return { kind: "read", names: stored.filter((name) => !isOwnSecret(name)) };
  } catch {
    return { kind: "failed" };
  }
}

/** The names of the stored secrets: read once each time Safety comes to show, when something there first needs them, and on a press. Never on a timer. */
export function useStoredNames(shown: boolean, needed: boolean): StoredNames {
  const [state, setState] = useState<NamesState>({ kind: "unread" });
  const asked = useRef(false);
  // Only the newest read sets what the fields show.
  const newest = useRef(0);
  const again = useCallback(() => {
    const request = ++newest.current;
    setState({ kind: "reading" });
    void readNames().then((next) => {
      if (request === newest.current) setState(next);
    });
  }, []);
  useEffect(() => {
    if (!shown) asked.current = false;
    else if (needed && !asked.current) {
      asked.current = true;
      again();
    }
  }, [again, shown, needed]);
  // An answer that comes after the page is gone sets nothing.
  useEffect(
    () => () => {
      newest.current++;
      asked.current = false;
    },
    [],
  );
  return { state, again };
}

/** What came of the read, in words. */
function namesLine(state: NamesState): ReactNode {
  switch (state.kind) {
    case "unread":
      return "";
    case "reading":
      return "Klyro is reading the names of the stored secrets.";
    case "failed":
      return (
        <>
          Klyro could not read the names of the stored secrets. Type the name; <code>klyro secret list</code> in a terminal shows them.
        </>
      );
    case "unlisted":
      return (
        <>
          Klyro could not list the stored secrets; <code>klyro secret list</code> says why.
        </>
      );
    case "read":
      return state.names.length === 0 ? "There is no stored secret to choose." : `Stored secrets to choose from: ${state.names.length}.`;
  }
}

/** Says once what came of a read, however many cards show it. */
export function NamesStatus() {
  return (
    <p className="k-sr-only" role="status" data-names-status="">
      {namesLine(useContext(NamesContext).state)}
    </p>
  );
}

export const NEW_PROVIDER: ProviderDraft = { api: "anthropic", model: "", secret: "" };

/** The three parts of a `provider`, in the form that adds a runtime and in the row that changes it. An error shows once there is text to be wrong. */
export function ProviderFields({ of, draft, onChange, disabled }: { of: string; draft: ProviderDraft; onChange: (draft: ProviderDraft) => void; disabled: boolean }) {
  const id = useId();
  const { state, again } = useContext(NamesContext);
  const errors = invalidProvider(draft);
  const secret = draft.secret.trim();
  const shared = { label: `${of} key`, error: secret === "" ? undefined : errors.secret, describedBy: `${id}-never ${id}-names` };
  const setApi = (next: string) => {
    const api = PROVIDER_APIS.find((known) => known === next);
    if (api !== undefined) onChange({ ...draft, api });
  };
  const setSecret = (next: string) => onChange({ ...draft, secret: next });
  const names = state.kind === "read" ? state.names : [];
  // A value the list does not have stays: a saved name, or one typed while the names could not be read.
  const kept = secret === "" || names.includes(secret) ? [] : [{ value: secret, label: state.kind === "read" ? `${secret} (not stored)` : secret }];
  return (
    <>
      <Select
        label={`${of} provider`}
        options={PROVIDER_APIS.map((value) => ({ value, label: value }))}
        value={draft.api}
        disabled={disabled}
        onChange={setApi}
      />
      <TextField
        {...PLAIN}
        label={`${of} model`}
        hint="The model's id at that provider"
        error={draft.model.trim() === "" ? undefined : errors.model}
        value={draft.model}
        disabled={disabled}
        onChange={(e) => onChange({ ...draft, model: e.target.value })}
      />
      {state.kind === "failed" || state.kind === "unlisted" ? (
        <TextField {...PLAIN} {...shared} value={draft.secret} disabled={disabled} onChange={(e) => setSecret(e.target.value)} />
      ) : (
        <Select
          {...shared}
          options={[{ value: "", label: "Choose…" }, ...kept, ...names.map((value) => ({ value, label: value }))]}
          value={secret}
          disabled={disabled || state.kind !== "read"}
          onChange={setSecret}
        />
      )}
      <p id={`${id}-never`} className="muted small setting-note">
        Never put the key itself here. Store it in a terminal with <code>{"klyro secret set <name>"}</code>.
      </p>
      <p id={`${id}-names`} className="muted small setting-note">
        {namesLine(state)}
      </p>
      <div>
        <Button variant="secondary" aria-label={`Read the names again for ${of} key`} disabled={disabled} busy={state.kind === "reading"} onClick={again}>
          Read the names again
        </Button>
      </div>
    </>
  );
}

/** A saved `provider` value as its fields hold it. */
function providerDraft(json: string): ProviderDraft {
  const saved = (JSON.parse(json) ?? {}) as Readonly<Record<string, unknown>>;
  const text = (name: string) => (typeof saved[name] === "string" ? saved[name] : "");
  return { api: PROVIDER_APIS.find((known) => known === saved.api) ?? NEW_PROVIDER.api, model: text("model"), secret: text("secret") };
}

/** Who answers for an `opencode` runtime. It has no default, so no Reset. */
export function ProviderRow({ field: { key }, saved, save }: RowProps) {
  const [result, send] = useResult(save);
  const [json, setJson] = useDraft(JSON.stringify(providerDraft(saved)));
  const draft = JSON.parse(json) as ProviderDraft;
  const { api, model, secret } = providerValue(draft);
  const value = JSON.stringify({ api, model, secret });
  const error = Object.keys(invalidProvider(draft)).length === 0 ? undefined : "The model or the key's name is not valid.";
  const label = settingLabel(key);
  const question = `${helpOf(key).confirm?.text ?? ""} It goes to ${api}'s API as the model ${model}, with the key stored as ${secret}.`;
  return (
    <SettingRow
      setting={key}
      shape="parts"
      saved={JSON.stringify(providerValue(providerDraft(saved)))}
      fallback={undefined}
      draft={value}
      error={error}
      onReset={() => undefined}
      edit={{
        command: configCommand(key, value),
        onSave: async () => (error !== undefined || !window.confirm(question) ? undefined : send(value)),
        onUndo: (of) => setJson(JSON.stringify(providerDraft(of))),
      }}
      result={result}
    >
      {(describedBy, busy) => (
        <div className="setting-form" role="group" aria-label={label} aria-describedby={describedBy}>
          <ProviderFields of={label} draft={draft} onChange={(next) => setJson(JSON.stringify(next))} disabled={busy} />
        </div>
      )}
    </SettingRow>
  );
}
