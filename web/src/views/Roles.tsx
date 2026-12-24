import { useEffect, useState } from "react";
import type { RoleChange, RoleView, RolesView, WebSettings } from "../../../src/web/shared";
import { effectivePrompt, roleCommand, sentValue, unsetModel } from "../../../src/web/shared";
import { configChangeSigned, configCommand } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, Card, ErrorState, TextField } from "../components";
import { saveConfig, signChange } from "../signed-config";
import { usePoll } from "../usePoll";
import { type Apply, type Defaults, RoleSettings } from "./Settings";
import { useStaysOnMac } from "./settings/on-mac";
import { DraftRow, MacSettingRow, useDraft } from "./settings/SettingRow";

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/**
 * The Roles section: one card per role with its parameters, its effective
 * prompt (read-only) and the owner's additions. The shipped prompts live in
 * the repo and never change here; only the additions do.
 */
export function Roles({ settings, defaults, apply }: { settings: WebSettings; defaults: Defaults; apply: Apply }) {
  // Read again when the config or a prompt file changes.
  const polled = usePoll(() => api<RolesView>("/api/roles"), 60_000, { on: ["config"] });
  const [view, setView] = useState<RolesView>();
  const error = polled.error;
  const [result, setResult] = useState<Result>();
  const { remote } = useActions();
  // A failed reload keeps the last view, as the other Settings sections do.
  useEffect(() => {
    if (polled.data !== undefined) setView(polled.data);
  }, [polled.data]);

  const setModel = async (change: Extract<RoleChange, { kind: "set" }>) => {
    try {
      const response = await api<{ command: string; roles: RolesView }>("/api/roles", change);
      setView(response.roles);
      setResult({ text: `Ran: ${response.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const savePrompt = async (role: string, text: string) => {
    const what = text.trim() === "" ? `Remove your additions to the ${role} prompt?` : `Every ${role} started from now on will read these instructions. Save them?`;
    if (!confirm(what)) return;
    try {
      const assertion = view?.passkey === true ? await signChange({ kind: "prompt", role, text }, remote) : undefined;
      const response = await api<{ command: string; added: number; removed: number; roles: RolesView }>("/api/roles/prompt", {
        role,
        text,
        ...(assertion !== undefined ? { assertion } : {}),
      });
      setView(response.roles);
      setResult({ text: `Ran: ${response.command} (+${response.added}/-${response.removed} characters)`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const saveRuntime = async (key: string, value: string, passkey: boolean) => {
    try {
      const answer = await saveConfig({ key, signed: configChangeSigned(key) }, value, passkey, remote);
      setResult({ text: `Ran: ${answer.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  const sessionValues = { manager: settings.manager, worker: settings.worker, triage: settings.triage } as const;
  const { runtimes } = settings;
  const byName = new Map((view?.roles ?? []).map((r) => [r.name, r]));
  return (
    <section aria-labelledby="roles">
      <h2 id="roles">Sessions &amp; roles</h2>
      <p className="muted small">
        Changes apply to sessions started after them; running sessions keep what they started with. Your additions never override Klyro's rules or its guard.
        {view?.passkey === true && " Changing a prompt needs your passkey."}
      </p>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {error !== undefined && <ErrorState title="Could not load the prompts" message={error} />}
      <h3>Sessions</h3>
      {(["manager", "worker", "triage"] as const).map((name) => {
        const role = byName.get(name);
        return (
          <Card className="setting-role" key={name}>
            <details>
              <RoleSummary
                name={name}
                says={[sessionValues[name].choices.runtime, sessionValues[name].model ?? "default model", ...(sessionValues[name].effort !== null ? [`${sessionValues[name].effort} effort`] : [])]}
                edited={role !== undefined && role.additions !== ""}
              />
              <div className="setting-list">
                {view !== undefined && (
                  <RuntimeRow
                    setting={`sessions.${name}.runtime`}
                    configured={sessionValues[name].runtime}
                    fallbackText={name === "triage" ? `The manager's (${settings.manager.choices.runtime})` : `Default (${runtimes.default})`}
                    ids={runtimes.sessionIds}
                    save={(key, value) => saveRuntime(key, value, view.passkey)}
                  />
                )}
                <RoleSettings role={name} values={sessionValues[name]} defaults={defaults} apply={apply} />
              </div>
              {role !== undefined && view !== undefined && <Prompt role={role} max={view.maxAdditions} save={savePrompt} />}
            </details>
          </Card>
        );
      })}
      {view !== undefined && (
        <Card className="setting-role">
          <details>
            <RoleSummary name="Blind pick" says={[runtimes.blindPick ?? runtimes.default]} edited={false} />
            <div className="setting-list">
              <RuntimeRow
                setting="inbox.blindPickRuntime"
                configured={runtimes.blindPick}
                fallbackText={`Default (${runtimes.default})`}
                ids={runtimes.ids}
                save={(key, value) => saveRuntime(key, value, view.passkey)}
              />
            </div>
          </details>
        </Card>
      )}
      {view?.roles.some((r) => r.kind === "agent") && <h3>Helper agents</h3>}
      {(view?.roles ?? [])
        .filter((r) => r.kind === "agent")
        .map((role) => (
          <Card className="setting-role" key={role.name}>
            <details>
              <RoleSummary name={role.name} says={[...(typeof role.runtime === "string" ? [role.runtime] : []), role.model ?? unsetModel(role) ?? "runtime's default"]} edited={role.additions !== ""} />
              <div className="setting-list">
                {role.runtime !== undefined && (
                  <RuntimeRow
                    setting={`sessions.agentRuntimes.${role.name}`}
                    configured={role.runtime}
                    fallbackText="In the session that calls it"
                    ids={runtimes.helperIds}
                    save={(key, value) => saveRuntime(key, value, view?.passkey === true)}
                  />
                )}
                <AgentModel role={role} save={setModel} />
                <p className="setting-tools">
                  <span>Tools</span> <code>{role.tools ?? "all"}</code>
                </p>
              </div>
              <Prompt role={role} max={view?.maxAdditions ?? 0} save={savePrompt} />
            </details>
          </Card>
        ))}
    </section>
  );
}

/** A role's card while closed: its name, what it runs on, and whether its prompt has the owner's additions. */
function RoleSummary({ name, says, edited }: { name: string; says: readonly string[]; edited: boolean }) {
  return (
    <summary>
      <strong>{name}</strong>
      <span className="muted small">{says.join(", ")}</span>
      {edited && <Badge>prompt additions</Badge>}
    </summary>
  );
}

/**
 * A session role's or a read-only helper's runtime, or the blind pick's: the empty option is the fallback and
 * sends "null". The key is signed, so Save goes through saveConfig, which signs
 * with the passkey and refuses before one exists; DraftRow asks the catalogue's
 * confirm first. The Tailscale page only shows it.
 */
function RuntimeRow({ setting, configured, fallbackText, ids, save }: { setting: string; configured: string | null; fallbackText: string; ids: readonly string[]; save: (key: string, value: string) => Promise<void> }) {
  const staysOnMac = useStaysOnMac();
  if (staysOnMac(setting)) return <MacSettingRow setting={setting} value={configured ?? fallbackText} changed={configured !== null} />;
  return (
    <DraftRow
      setting={setting}
      saved={sentValue(configured)}
      fallback="null"
      nullable
      field={{ kind: "select", options: [{ value: "", label: fallbackText }, ...ids.map((id) => ({ value: id, label: id }))] }}
      command={(value) => configCommand(setting, value)}
      save={(value) => save(setting, value)}
    />
  );
}

/**
 * A helper agent's model: "default" keeps the one its file ships with, or its
 * runtime's own default (unsetModel). A runtime that takes a model outside its
 * list gets a text field, whose empty value, "null" in the row, is "default".
 */
function AgentModel({ role, save }: { role: RoleView; save: (change: Extract<RoleChange, { kind: "set" }>) => Promise<void> }) {
  const change = (value: string): Extract<RoleChange, { kind: "set" }> => ({ kind: "set", role: role.name, key: "model", value: value === "null" ? "default" : value });
  const unset = unsetModel(role);
  const fallbackText = unset === null ? "Runtime's default" : `As shipped (${unset})`;
  const row = { setting: "sessions.agents", scope: role.name, command: (value: string) => roleCommand(change(value)), save: (value: string) => save(change(value)) };
  if (role.choices.acceptsOtherModels) {
    return <DraftRow {...row} saved={sentValue(role.model)} fallback="null" nullable field={{ kind: "text", placeholder: fallbackText }} />;
  }
  return (
    <DraftRow
      {...row}
      saved={role.model ?? "default"}
      fallback="default"
      field={{ kind: "select", options: [{ value: "default", label: fallbackText }, ...role.choices.models.map((m) => ({ value: m, label: m }))] }}
    />
  );
}

function Prompt({ role, max, save }: { role: RoleView; max: number; save: (role: string, text: string) => Promise<void> }) {
  const [draft, setDraft] = useDraft(role.additions);
  const changed = draft.trim() !== role.additions;
  const change: RoleChange = { kind: "prompt", role: role.name, clear: draft.trim() === "" };
  return (
    <>
      <details>
        <summary>Effective prompt</summary>
        <pre className="prompt">{effectivePrompt(role.shipped, role.name, role.additions)}</pre>
      </details>
      <div className="setting-prompt">
        <TextField multiline label={`${role.name} additions`} hint={`${draft.trim().length} / ${max} characters`} value={draft} maxLength={max} onChange={(e) => setDraft(e.target.value)} />
        <div className="pending">
          {changed && <code>{roleCommand(change)}</code>}
          <Button disabled={!changed} onClick={() => void save(role.name, draft)}>
            Save additions
          </Button>
          <Button variant="secondary" disabled={role.additions === ""} onClick={() => void save(role.name, "")}>
            Clear
          </Button>
        </div>
      </div>
    </>
  );
}
