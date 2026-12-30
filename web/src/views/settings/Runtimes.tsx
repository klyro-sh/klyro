import { type ComponentType, type MouseEvent, useContext, useRef, useState } from "react";
import { DEFAULT_RUNTIME_ID, RUNTIME_KINDS, type RuntimeKind } from "../../../../src/runtimes/choices";
import { type ConfigField, configChangeSigned, configCommand } from "../../../../src/web/shared-admin";
import { RUNTIME_SETTINGS, type RuntimeSetting } from "../../../../src/web/shared-settings-help";
import { Badge, Button, Select, TextField } from "../../components";
import type { ConfigSource } from "../Admin";
import { namesRuntime, settingHref } from "./areas";
import { ConfigFieldRow, type RowProps } from "./ConfigSection";
import type { SettingResult } from "./bar-state";
import { useResult } from "./drafts";
import { useStaysOnMac } from "./on-mac";
import { NamesContext, NamesStatus, NEW_PROVIDER, ProviderFields, ProviderRow, useStoredNames } from "./RuntimeProvider";
import { type RuntimeCheckState, RuntimesHead, RuntimeStatusLines, useRuntimeChecks } from "./RuntimeStatus";
import { confirmed, SettingLinks, SettingRow, settingLabel, ShownSettingRow, useDraft } from "./SettingRow";
import { invalid, invalidLocal, invalidProvider, invalidRuntimeId, LOCAL_SERVERS, type LocalDraft, type LocalServer, localValue, type ProviderDraft, providerValue, REC_MODEL, RUNTIME_PROGRAMS } from "./validate";

interface Runtime {
  readonly id: string;
  readonly kind: RuntimeKind;
}

type Save = ConfigSource["save"];

const NO_RESULT: SettingResult = { text: "", error: false };
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The configured runtimes with their kinds, from the config view's `runtimes`: the built-in one first, which needs no entry, then the config's order. */
function runtimesOf(fields: readonly ConfigField[]): readonly Runtime[] {
  const value: unknown = JSON.parse(fields.find((f) => f.key === "runtimes")?.value ?? "{}");
  const others = Object.entries(isRecord(value) ? value : {}).flatMap(([id, entry]): Runtime[] => {
    const kind = isRecord(entry) ? RUNTIME_KINDS.find((known) => known === entry.kind) : undefined;
    return kind === undefined || id === DEFAULT_RUNTIME_ID ? [] : [{ id, kind }];
  });
  return [{ id: DEFAULT_RUNTIME_ID, kind: "claude-code" }, ...others];
}

/** What a check of the runtimes depends on, as one text: each id with its kind and its program or server. */
const configuredText = (runtimes: readonly Runtime[], fields: readonly ConfigField[]): string =>
  JSON.stringify(runtimes.map(({ id, kind }) => [id, kind, ...["command", "local", "localModel", "provider"].map((setting) => fields.find((f) => f.key === `runtimes.${id}.${setting}`)?.value ?? null)]));

/** The Runtimes group of Safety: every configured runtime with its status and its own settings, then the form that adds one. The Tailscale page only shows them. */
export function Runtimes({ fields, save, shown }: { fields: readonly ConfigField[]; save: Save; shown: boolean }) {
  const runtimes = runtimesOf(fields);
  const onMac = useStaysOnMac()("runtimes");
  const checks = useRuntimeChecks(shown, configuredText(runtimes, fields));
  const [newKind, setNewKind] = useState<RuntimeKind>("claude-code");
  const names = useStoredNames(shown, !onMac && (newKind === "opencode" || runtimes.some(({ kind }) => kind === "opencode")));
  const [removed, setRemoved] = useState(NO_RESULT);
  const status = useRef<HTMLParagraphElement>(null);
  return (
    <NamesContext value={names}>
      <RuntimesHead checks={checks} />
      {runtimes.map((runtime) => (
        <RuntimeCard
          key={runtime.id}
          runtime={runtime}
          checks={checks}
          fields={fields}
          save={save}
          onMac={onMac}
          onRemoved={(result) => {
            setRemoved(result);
            // The button that had the focus is gone with its runtime.
            status.current?.focus();
          }}
        />
      ))}
      {!onMac && (
        <>
          <p ref={status} className="status" role="status" tabIndex={-1}>
            {removed.text}
          </p>
          <NamesStatus />
          <AddRuntime taken={runtimes.map(({ id }) => id)} kind={newKind} setKind={setNewKind} save={save} onAdd={() => setRemoved(NO_RESULT)} />
        </>
      )}
    </NamesContext>
  );
}

function RuntimeCard({ runtime: { id, kind }, checks, fields, save, onMac, onRemoved }: { runtime: Runtime; checks: RuntimeCheckState; fields: readonly ConfigField[]; save: Save; onMac: boolean; onRemoved: (result: SettingResult) => void }) {
  const heading = `runtime-${id}`;
  return (
    <section className="setting-runtime" aria-labelledby={heading}>
      <h4 id={heading}>
        {id} <Badge>{kind}</Badge>
      </h4>
      <RuntimeStatusLines id={id} checks={checks} />
      {RUNTIME_SETTINGS.map((setting) => {
        const field = fields.find((f) => f.key === `runtimes.${id}.${setting}`);
        return field !== undefined && <ConfigFieldRow key={setting} field={field} fields={fields} save={save} {...(OWN_ROWS[setting] !== undefined ? { as: OWN_ROWS[setting] } : {})} />;
      })}
      {id === DEFAULT_RUNTIME_ID ? (
        <p className="muted small setting-note">{id} always exists, so it cannot be removed.</p>
      ) : (
        !onMac && <RemoveRuntime id={id} kind={kind} fields={fields} save={save} onRemoved={onRemoved} />
      )}
    </section>
  );
}

/** A setting the page only shows, a codex runtime's model server: its value as text, with the command that changes it. */
function TerminalOnlyRow({ field: { key, value, set }, saved }: RowProps) {
  return (
    <ShownSettingRow
      setting={key}
      value={saved}
      changed={set}
      how={
        <>
          Change it in a terminal: <code>{configCommand(key, value)}</code>
        </>
      }
    />
  );
}

/** The settings whose row is not the one of their type. */
const OWN_ROWS: Readonly<Partial<Record<RuntimeSetting, ComponentType<RowProps>>>> = { local: LocalRow, localModel: TerminalOnlyRow, provider: ProviderRow };

/** Removes a runtime, once nothing names it: until then it links to each row that does. */
function RemoveRuntime({ id, kind, fields, save, onRemoved }: Runtime & { fields: readonly ConfigField[]; save: Save; onRemoved: (result: SettingResult) => void }) {
  const go = useContext(SettingLinks);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(NO_RESULT);
  const key = `runtimes.${id}`;
  const users = fields.filter((f) => namesRuntime(f.key) && f.value === JSON.stringify(id)).map((f) => f.key);
  const remove = async () => {
    const asks = kind === "local-pi" ? " klyro local-ask can no longer call it." : "";
    if (busy || users.length > 0 || !window.confirm(`Remove the runtime ${id}? Its settings are gone.${asks}`)) return;
    setBusy(true);
    setResult(NO_RESULT);
    const done = await save({ key, signed: configChangeSigned(key) }, "null");
    setBusy(false);
    if (done.error) setResult(done);
    else onRemoved(done);
  };
  return (
    <div className="setting-remove">
      {users.length > 0 && (
        <>
          <p className="muted small setting-note">In use, so it cannot be removed. Pick another runtime first in:</p>
          <ul className="setting-value">
            {users.map((user) => (
              <li key={user}>
                <a href={settingHref(user)} onClick={(e: MouseEvent<HTMLAnchorElement>) => go?.(e, settingHref(user))}>
                  {settingLabel(user)}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="pending">
        <code>{configCommand(key, "null")}</code>
        <Button variant="secondary" aria-label={`Remove the runtime ${id}`} disabled={users.length > 0} busy={busy} onClick={() => void remove()}>
          Remove
        </Button>
      </div>
      <p className={result.error ? "status error" : "status"} role="status">
        {result.text}
      </p>
    </div>
  );
}

const NEW_LOCAL: LocalDraft = { server: "rec", model: "", baseUrl: "" };

/** The fields of a local server, in the form that adds one and in the row that changes it. An error shows once there is text to be wrong. */
function LocalFields({ of, draft, onChange, disabled }: { of: string; draft: LocalDraft; onChange: (draft: LocalDraft) => void; disabled: boolean }) {
  const errors = invalidLocal(draft);
  return (
    <>
      <Select
        label={`${of} server`}
        options={LOCAL_SERVERS.map((value) => ({ value, label: value }))}
        value={draft.server}
        disabled={disabled}
        onChange={(server) => onChange({ ...draft, server: server as LocalServer })}
      />
      {draft.server === "rec" ? (
        <TextField label={`${of} model`} hint={`${REC_MODEL} is the only model of rec.`} value={REC_MODEL} readOnly />
      ) : (
        <>
          <TextField label={`${of} model`} error={draft.model === "" ? undefined : errors.model} value={draft.model} disabled={disabled} onChange={(e) => onChange({ ...draft, model: e.target.value })} />
          <TextField
            label={`${of} address`}
            hint="On this machine, such as http://127.0.0.1:8080/v1"
            error={draft.baseUrl === "" ? undefined : errors.baseUrl}
            value={draft.baseUrl}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, baseUrl: e.target.value })}
          />
        </>
      )}
    </>
  );
}

const isValid = (draft: LocalDraft): boolean => Object.keys(invalidLocal(draft)).length === 0;

/** A saved `local` value as its fields hold it. */
function localDraft(json: string): LocalDraft {
  const value: unknown = JSON.parse(json);
  const saved = isRecord(value) ? value : {};
  const text = (name: string) => (typeof saved[name] === "string" ? saved[name] : "");
  const server = LOCAL_SERVERS.find((known) => known === saved.server) ?? "rec";
  return { server, model: server === "rec" ? "" : text("model"), baseUrl: text("baseUrl") };
}

/** The server a `local-pi` runtime asks. It has no default, so no Reset. */
function LocalRow({ field: { key }, saved, save }: RowProps) {
  const [result, send] = useResult(save);
  const [json, setJson] = useDraft(JSON.stringify(localDraft(saved)));
  const draft = JSON.parse(json) as LocalDraft;
  const before = JSON.stringify(localValue(localDraft(saved)));
  const value = JSON.stringify(localValue(draft));
  const error = isValid(draft) ? undefined : "The model or the address is not valid.";
  return (
    <SettingRow
      setting={key}
      shape="parts"
      saved={before}
      fallback={undefined}
      draft={value}
      error={error}
      onReset={() => undefined}
      edit={{
        command: configCommand(key, value),
        onSave: async () => (error !== undefined || !confirmed(key, value) ? undefined : send(value)),
        onUndo: (of) => setJson(JSON.stringify(localDraft(of))),
      }}
      result={result}
    >
      {(describedBy, busy) => (
        <div className="setting-form" role="group" aria-label={settingLabel(key)} aria-describedby={describedBy}>
          <LocalFields of={settingLabel(key)} draft={draft} onChange={(next) => setJson(JSON.stringify(next))} disabled={busy} />
        </div>
      )}
    </SettingRow>
  );
}

/** What adding a runtime means, asked once before it is sent. */
function addQuestion(id: string, kind: RuntimeKind, program: string, { api, model, secret }: ProviderDraft): string {
  const until = "Nothing uses it until a role, a helper agent, the default runtime or the blind pick names it";
  const local = kind === "local-pi" ? ", but klyro local-ask can call it at once" : "";
  const provider = kind === "opencode" ? ` Once something uses it, what it sends goes to ${api}'s API as the model ${model}, is billed to the key stored as ${secret}, and no real OpenCode has run it.` : "";
  return `Klyro may then run the program ${program} as you, for the runtime ${id}, and runs it at once to check it. ${until}${local}.${provider} Add it?`;
}

/** The form that adds a runtime: an id, a kind and what that kind needs. The server decides; a refusal keeps what was typed. */
function AddRuntime({ taken, kind, setKind, save, onAdd }: { taken: readonly string[]; kind: RuntimeKind; setKind: (kind: RuntimeKind) => void; save: Save; onAdd: () => void }) {
  const [idText, setId] = useState("");
  const [commandText, setCommand] = useState("");
  const [local, setLocal] = useState(NEW_LOCAL);
  const [provider, setProvider] = useState(NEW_PROVIDER);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(NO_RESULT);
  const id = idText.trim();
  const command = commandText.trim();
  const key = `runtimes.${id}`;
  const idError = invalidRuntimeId(id, taken);
  // The check of a command's own row; empty leaves the kind's own program.
  const commandError = command === "" ? undefined : invalid(`runtimes.${DEFAULT_RUNTIME_ID}.command`, command);
  const ready = idError === undefined && (kind === "local-pi" ? isValid(local) : commandError === undefined && (kind !== "opencode" || Object.keys(invalidProvider(provider)).length === 0));
  const value = JSON.stringify(
    kind === "local-pi" ? { kind, local: localValue(local) } : { kind, ...(command !== "" ? { command } : {}), ...(kind === "opencode" ? { provider: providerValue(provider) } : {}) },
  );
  const program = kind === "local-pi" ? RUNTIME_PROGRAMS[local.server] : command !== "" ? command : RUNTIME_PROGRAMS[kind];
  const add = async () => {
    if (busy || !ready || !window.confirm(addQuestion(id, kind, program, providerValue(provider)))) return;
    setBusy(true);
    setResult(NO_RESULT);
    onAdd();
    const done = await save({ key, signed: configChangeSigned(key) }, value);
    setBusy(false);
    setResult(done);
    if (done.error) return;
    setId("");
    setKind("claude-code");
    setCommand("");
    setLocal(NEW_LOCAL);
    setProvider(NEW_PROVIDER);
  };
  return (
    <form
      className="setting-form"
      aria-labelledby="add-runtime"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <h4 id="add-runtime">Add a runtime</h4>
      <TextField label="New runtime id" hint="Such as second or codex" error={id === "" ? undefined : idError} value={idText} disabled={busy} autoComplete="off" onChange={(e) => setId(e.target.value)} />
      <Select label="New runtime kind" options={RUNTIME_KINDS.map((known) => ({ value: known, label: known }))} value={kind} disabled={busy} onChange={(next) => setKind(next as RuntimeKind)} />
      {kind === "local-pi" ? (
        <LocalFields of="New runtime" draft={local} onChange={setLocal} disabled={busy} />
      ) : (
        <TextField
          label="New runtime command"
          hint={`A name on PATH or an absolute path. Empty runs ${RUNTIME_PROGRAMS[kind]}.${kind === "opencode" ? " It must be OpenCode's own program file, not a script around it." : ""}`}
          error={commandError}
          value={commandText}
          disabled={busy}
          autoComplete="off"
          onChange={(e) => setCommand(e.target.value)}
        />
      )}
      {kind === "opencode" && <ProviderFields of="New runtime" draft={provider} onChange={setProvider} disabled={busy} />}
      <div className="pending">
        {ready && <code>{configCommand(key, value)}</code>}
        <Button type="submit" disabled={!ready} busy={busy}>
          Add runtime
        </Button>
      </div>
      <p className={result.error ? "status error" : "status"} role="status">
        {result.text}
      </p>
    </form>
  );
}
