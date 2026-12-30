import { type ReactNode, useEffect, useState } from "react";
import type { RoleChange, RoleView, RolesView, WebSettings } from "../../../src/web/shared";
import { DEFAULT_RUNTIME_ID, rolesText, SESSION_ROLES, type SessionRole, STARTED_ROLES } from "../../../src/runtimes/choices";
import { BLIND_PICK, roleHelp, roleHelpParts } from "../../../src/web/shared-role-help";
import { effectivePrompt, roleCommand, sentValue, unsetModel } from "../../../src/web/shared";
import { configChangeSigned, configCommand } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, ErrorState, FactList, TextField } from "../components";
import { saveConfig, signChange } from "../signed-config";
import { usePoll } from "../usePoll";
import { type Apply, type Defaults, RoleSettings } from "./Settings";
import type { ConfigSource } from "./Admin";
import { ConfigFieldRow } from "./settings/ConfigSection";
import type { SettingResult as Result } from "./settings/bar-state";
import { useStaysOnMac } from "./settings/on-mac";
import { SectionHeading } from "./settings/SectionHeading";
import { CountedChanges, SettingBlock } from "./settings/SettingBlock";
import { DraftRow, MacSettingRow, useDraft } from "./settings/SettingRow";

/**
 * The Roles section: one line per role that opens to its parameters, its effective
 * prompt (read-only) and the owner's additions. The shipped prompts live in
 * the repo and never change here; only the additions do. `changed` reads again
 * what a role's runtime decides elsewhere on the page.
 */
export function Roles({ settings, defaults, apply, config, changed }: { settings: WebSettings; defaults: Defaults; apply: Apply; config: ConfigSource; changed: () => Promise<void> }) {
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

  const setModel = async (change: Extract<RoleChange, { kind: "set" }>): Promise<Result> => {
    try {
      const response = await api<{ command: string; roles: RolesView }>("/api/roles", change);
      setView(response.roles);
      return { text: `Ran: ${response.command}`, error: false };
    } catch (e) {
      return { text: `Not changed: ${(e as Error).message}`, error: true };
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

  const changeRuntime = async (key: string, value: string, passkey: boolean): Promise<Result> => {
    try {
      const answer = await saveConfig({ key, signed: configChangeSigned(key) }, value, passkey, remote);
      void changed();
      void polled.reload();
      return { text: `Ran: ${answer.command}`, error: false };
    } catch (e) {
      return { text: `Not changed: ${(e as Error).message}`, error: true };
    }
  };

  const sessionValues = { manager: settings.manager, worker: settings.worker, triage: settings.triage, "track-author": settings["track-author"] } as const;
  const { runtimes } = settings;
  const blindPickModel = config.view?.fields?.find((f) => f.key === "inbox.blindPickModel");
  const helpers = (view?.roles ?? []).filter((r) => r.kind === "agent");
  const byName = new Map((view?.roles ?? []).map((r) => [r.name, r]));
  return (
    <section aria-labelledby="roles">
      <SectionHeading id="roles">Roles</SectionHeading>
      <p className="muted small">
        Changes apply to sessions started after them; running sessions keep what they started with. Your additions never override Klyro's rules or its guard.
        {view?.passkey === true && " Changing a prompt needs your passkey."}
      </p>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {error !== undefined && <ErrorState title="Could not load the prompts" message={error} />}
      <SettingBlock title="Sessions" about="The roles Klyro starts sessions for, and the blind pick.">
        {view !== undefined && <DefaultRuntimeRow saved={runtimes.default} ids={runtimes.sessionIds} roleIds={runtimes.roleIds} save={(key, value) => changeRuntime(key, value, view.passkey)} />}
        {SESSION_ROLES.map((name) => {
          const role = byName.get(name);
          return (
            <RoleDetails
              key={name}
              name={name}
              role={name}
              says={[sessionValues[name].choices.runtime, sessionValues[name].model ?? "default model", ...(sessionValues[name].effort !== null ? [`${sessionValues[name].effort} effort`] : [])]}
              edited={role !== undefined && role.additions !== ""}
              prompt={role !== undefined && view !== undefined && <Prompt role={role} max={view.maxAdditions} save={savePrompt} />}
            >
              {view !== undefined && (
                <RuntimeRow
                  setting={`sessions.${name}.runtime`}
                  configured={sessionValues[name].runtime}
                  fallbackText={name === "triage" ? `The manager's (${settings.manager.choices.runtime})` : `Default (${runtimes.default})`}
                  ids={runtimes.roleIds[name]}
                  role={name}
                  save={(key, value) => changeRuntime(key, value, view.passkey)}
                />
              )}
              {name === "worker" && view !== undefined && <PreviewRow saved={settings.worker.allowPreviewRuntime} save={(key, value) => changeRuntime(key, value, view.passkey)} />}
              <RoleSettings role={name} values={sessionValues[name]} defaults={defaults} apply={apply} />
            </RoleDetails>
          );
        })}
        {view !== undefined && (
          <RoleDetails name="Blind pick" role={BLIND_PICK} says={[runtimes.blindPick ?? runtimes.default]} edited={false}>
            <RuntimeRow
              setting="inbox.blindPickRuntime"
              configured={runtimes.blindPick}
              fallbackText={`Default (${runtimes.default})`}
              ids={runtimes.ids}
              save={(key, value) => changeRuntime(key, value, view.passkey)}
            />
            {blindPickModel !== undefined && <ConfigFieldRow field={blindPickModel} fields={config.view?.fields ?? []} save={config.save} />}
          </RoleDetails>
        )}
      </SettingBlock>
      {view !== undefined && helpers.length > 0 && (
        <SettingBlock title="Helper agents" about="The agents a session calls for one task.">
          {helpers.map((role) => (
            <RoleDetails
              key={role.name}
              name={role.name}
              role={role.name}
              says={[...(typeof role.runtime === "string" ? [role.runtime] : []), role.model ?? unsetModel(role) ?? "runtime's default"]}
              edited={role.additions !== ""}
              prompt={<Prompt role={role} max={view.maxAdditions} save={savePrompt} />}
            >
              {role.runtime !== undefined && (
                <RuntimeRow
                  setting={`sessions.agentRuntimes.${role.name}`}
                  name="Runtime"
                  configured={role.runtime}
                  fallbackText="In the session that calls it"
                  ids={runtimes.helperIds}
                  save={(key, value) => changeRuntime(key, value, view.passkey)}
                />
              )}
              <AgentModel role={role} save={setModel} />
              <p className="setting-tools">
                <span>Tools</span> <code>{role.tools ?? "all"}</code>
              </p>
            </RoleDetails>
          ))}
        </SettingBlock>
      )}
    </section>
  );
}

interface RoleDetailsProps {
  name: string;
  /** The role's key in the texts of what each does. */
  role: string;
  /** What it runs on. */
  says: readonly string[];
  /** Whether its prompt has the owner's additions. */
  edited: boolean;
  /** Its rows. */
  children: ReactNode;
  prompt?: ReactNode;
}

/** One role: a line that stays while it is open, with its name, what it runs on, what is changed and what it does, and under it the role's rows and its prompt. */
function RoleDetails({ name, role, says, edited, children, prompt }: RoleDetailsProps) {
  const help = roleHelp(role);
  return (
    <CountedChanges>
      {(changed) => (
        <details className="setting-role">
          <summary>
            <strong>{name}</strong>
            <span className="muted small">{says.join(", ")}</span>
            {edited && <Badge>prompt additions</Badge>}
            {changed}
            {help !== undefined && <span className="muted small setting-does">{help.does}</span>}
          </summary>
          <RoleAbout role={role} />
          <div className="setting-list">{children}</div>
          {prompt}
        </details>
      )}
    </CountedChanges>
  );
}

/** What an open role begins with: who starts it, what it may do, and when to change its model or add to its prompt. */
function RoleAbout({ role }: { role: string }) {
  const help = roleHelp(role);
  if (help === undefined) return null;
  return (
    <FactList
      className="small"
      facts={roleHelpParts(help).map(({ label, text, example }) => ({
        label,
        value: example === undefined ? text : (
          <>
            {text} Example: <q>{example}</q>
          </>
        ),
      }))}
    />
  );
}

/**
 * A session role's or a read-only helper's runtime, or the blind pick's: the empty option is the fallback and
 * sends "null". The key is signed, so the save goes through saveConfig, which signs
 * with the passkey and refuses before one exists; DraftRow asks the catalogue's
 * confirm first. The Tailscale page only shows it. The config also takes a runtime that cannot run the session role
 * `role`: such a saved value stays an option, with what is wrong with it, until the owner picks another.
 */
function RuntimeRow({ setting, name, configured, fallbackText, ids, role, save }: { setting: string; role?: SessionRole; name?: string; configured: string | null; fallbackText: string; ids: readonly string[]; save: (key: string, value: string) => Promise<Result> }) {
  const staysOnMac = useStaysOnMac();
  if (staysOnMac(setting)) return <MacSettingRow setting={setting} name={name} value={configured ?? fallbackText} changed={configured !== null} />;
  const refused = role !== undefined && configured !== null && !ids.includes(configured) ? [{ value: configured, label: `${configured} (cannot run ${role} sessions)` }] : [];
  return (
    <DraftRow
      setting={setting}
      name={name}
      saved={sentValue(configured)}
      fallback="null"
      nullable
      field={{ kind: "select", options: [{ value: "", label: fallbackText }, ...refused, ...ids.map((id) => ({ value: id, label: id }))] }}
      command={(value) => configCommand(setting, value)}
      save={(value) => save(setting, value)}
    />
  );
}

/** Whether a worker may run on a runtime that is only a preview for it. Signed, and only shown on the Tailscale page, as the runtime above it. */
function PreviewRow({ saved, save }: { saved: boolean; save: (key: string, value: string) => Promise<Result> }) {
  const setting = "sessions.worker.allowPreviewRuntime";
  const staysOnMac = useStaysOnMac();
  if (staysOnMac(setting)) return <MacSettingRow setting={setting} value={saved ? "On" : "Off"} choice={String(saved)} changed={saved} />;
  return (
    <DraftRow
      setting={setting}
      saved={String(saved)}
      fallback="false"
      field={{ kind: "switch" }}
      command={(value) => configCommand(setting, value)}
      save={(value) => save(setting, value)}
    />
  );
}

/**
 * The runtime of every role that names none. It offers only runtimes that run every session role Klyro can start. The config also
 * takes one that runs some or none: such a saved value is shown with what is wrong with it, and stays until the owner picks another.
 */
function DefaultRuntimeRow({ saved, ids, roleIds, save }: { saved: string; ids: readonly string[]; roleIds: WebSettings["runtimes"]["roleIds"]; save: (key: string, value: string) => Promise<Result> }) {
  const setting = "defaultRuntime";
  const staysOnMac = useStaysOnMac();
  const runs = ids.includes(saved);
  const some = rolesText(STARTED_ROLES.filter((role) => roleIds[role].includes(saved)));
  const [what, blocked] = some === "" ? ["runs no sessions", "no session can"] : [`runs only ${some} sessions`, "the other roles cannot"];
  const note = runs ? undefined : `${saved} ${what}, so ${blocked} start on it. Pick another runtime.`;
  if (staysOnMac(setting)) return <MacSettingRow setting={setting} value={saved} changed={saved !== DEFAULT_RUNTIME_ID} note={note} />;
  return (
    <DraftRow
      setting={setting}
      saved={saved}
      fallback={DEFAULT_RUNTIME_ID}
      field={{ kind: "select", options: [...(runs ? [] : [{ value: saved, label: `${saved} (${what})` }]), ...ids.map((id) => ({ value: id, label: id }))] }}
      command={(value) => configCommand(setting, value)}
      note={note}
      save={(value) => save(setting, value)}
      keepsLine
    />
  );
}

/**
 * A helper agent's model: "default" keeps the one its file ships with, or its
 * runtime's own default (unsetModel). A runtime that takes a model outside its
 * list gets a text field, whose empty value, "null" in the row, is "default".
 */
function AgentModel({ role, save }: { role: RoleView; save: (change: Extract<RoleChange, { kind: "set" }>) => Promise<Result> }) {
  const change = (value: string): Extract<RoleChange, { kind: "set" }> => ({ kind: "set", role: role.name, key: "model", value: value === "null" ? "default" : value });
  const unset = unsetModel(role);
  const fallbackText = unset === null ? "Runtime's default" : `As shipped (${unset})`;
  const row = { setting: "sessions.agents", name: "Model", scope: role.name, command: (value: string) => roleCommand(change(value)), save: (value: string) => save(change(value)) };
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
