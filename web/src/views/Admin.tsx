import { useEffect, useRef, useState } from "react";
import type { AdminAction, ConfigField, ConfigView, RemoteView } from "../../../src/web/shared-admin";
import { adminCommand, configCommand } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { Badge, Table } from "../components";
import { ago, api, apiOrNoAnswer, NoAnswerError } from "../api";
import { useIdentity } from "../identity";
import { createPasskey, registerPasskey } from "../passkey";
import { saveConfig, signChange } from "../signed-config";
import { usePoll } from "../usePoll";
import { PasskeyNotice } from "./PasskeyNotice";
import { type SectionId, useDraft } from "./Settings";
import { ACCESS_GROUPS, inConfigSection } from "./settings/areas";
import { ConfigSection } from "./settings/ConfigSection";
import { Devices, keyKindText } from "./settings/Devices";
import { OnMac, useStaysOnMac } from "./settings/on-mac";
import { SignOut } from "./settings/SignOut";
import { confirmed, type SettingResult as Result } from "./settings/SettingRow";

/** Loads the remote access view, which also says whether a passkey is registered; again when the passkeys or remote access change. */
export function useRemote(): [RemoteView | undefined, (view: RemoteView) => void, () => Promise<void>] {
  // A failed read leaves the last view: the sections say so when they have nothing to show.
  const polled = usePoll(() => api<RemoteView>("/api/admin/remote"), 60_000, { on: ["config"] });
  const [view, setView] = useState<RemoteView>();
  useEffect(() => {
    if (polled.data !== undefined) setView(polled.data);
  }, [polled.data]);
  return [view, setView, polled.reload];
}

/** The config keys as the server last answered them, shared by the sections that change them. */
export interface ConfigSource {
  readonly view: ConfigView | undefined;
  /** Why the last read failed; the view then stays as it was. */
  readonly error: string | undefined;
  readonly reload: () => Promise<void>;
  /** Changes one key and says what came of it; the view changes only once the server has accepted the change. */
  readonly save: (field: Pick<ConfigField, "key" | "signed">, value: string) => Promise<Result>;
}

/** Loads the config view, and again when the config or the passkey changes. */
export function useConfig(): ConfigSource {
  const { remote } = useActions();
  // How many saves were answered: a read that started before one may hold the value from before it.
  const answers = useRef(0);
  const polled = usePoll(
    async () => {
      const after = answers.current;
      return { after, view: await api<ConfigView>("/api/admin/config") };
    },
    60_000,
    { on: ["config"] },
  );
  const [saved, setSaved] = useState<{ after: number; view: ConfigView }>();
  const read = polled.data;
  const view = saved !== undefined && (read === undefined || read.after < saved.after) ? saved.view : read?.view;
  const save: ConfigSource["save"] = async (field, value) => {
    try {
      const answer = await saveConfig(field, value, view?.passkey === true, remote);
      setSaved({ after: ++answers.current, view: answer.config });
      return { text: `Ran: ${answer.command}`, error: false };
    } catch (e) {
      return { text: `Not changed: ${(e as Error).message}`, error: true };
    }
  };
  return { view, error: polled.error, reload: polled.reload, save };
}

/**
 * The Settings page's admin sections: every config key, the passkey, and
 * remote access. Each change shows the `klyro` command it runs; a change
 * that weakens a safety check is signed with the passkey once one exists.
 */
export function AdminSections({
  section,
  config,
  remote,
  setRemote,
  reload,
}: {
  section: SectionId;
  config: ConfigSource;
  remote: RemoteView | undefined;
  setRemote: (view: RemoteView) => void;
  reload: () => Promise<void>;
}) {
  // How often the Mac's passkey changed on this page: the signed-in devices follow a new one.
  const [passkeyChanges, setPasskeyChanges] = useState(0);
  // Both views say whether a passkey is registered, and the event stream may be down.
  const passkeyChanged = async () => {
    setPasskeyChanges((n) => n + 1);
    await Promise.all([reload(), config.reload()]);
  };
  // The Remote access card shows what a remote.* row changes, and reads it again without waiting for the event stream.
  const accessConfig: ConfigSource = {
    ...config,
    save: async (field, value) => {
      const result = await config.save(field, value);
      if (!result.error && field.key.startsWith("remote.")) void reload();
      return result;
    },
  };
  return (
    <>
      <div hidden={section !== "advanced"}>
        <AllSettings config={config} />
      </div>
      <div hidden={section !== "access"}>
        <SignOut />
        <Devices shown={section === "access"} passkey={remote?.passkey.registered} changes={passkeyChanges} />
        <PasskeySection remote={remote} reload={passkeyChanged} />
        <RemoteSection remote={remote} setRemote={setRemote} reload={reload} config={config} />
        <ConfigSection id="access-settings" title="Access settings" groups={ACCESS_GROUPS} config={accessConfig} />
      </div>
    </>
  );
}

function AllSettings({ config }: { config: ConfigSource }) {
  const { view, error } = config;
  const [result, setResult] = useState<Result>();
  const save = async (field: ConfigField, value: string) => {
    if (confirmed(field.key, value)) setResult(await config.save(field, value));
  };

  const groups = new Map<string, ConfigField[]>();
  for (const f of view?.fields ?? []) if (!inConfigSection(f.key)) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
  return (
    <section aria-labelledby="all-settings">
      <h2 id="all-settings">All settings</h2>
      <p className="muted small">
        Every key in the config file but those under Safety, Housekeeping, Feedback and Access, and under Runner and Providers in General, as <code>klyro config set</code> changes it. Keys marked "passkey" weaken a safety check, so they need your passkey once one is registered.
      </p>
      {view !== undefined && (
        <div className="card">
          <div className="row">
            <span>Config file</span>
            <code>{view.configFile}</code>
          </div>
          <div className="row">
            <span>State folder</span>
            <code>{view.stateDir}</code>
          </div>
          <p className="muted small">
            The same as <code>klyro config path</code>.
          </p>
        </div>
      )}
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {error !== undefined && <p className="status error">Could not load the settings: {error}</p>}
      {[...groups].map(([group, fields]) => (
        <details className="card" key={group}>
          <summary>{group}</summary>
          <div className="form">
            {fields.map((f) => (
              <Field key={f.key} field={f} save={save} />
            ))}
          </div>
        </details>
      ))}
    </section>
  );
}

/** The text a field's input holds for a value, given as JSON. */
function draftOf(field: ConfigField, json: string): string {
  const value = JSON.parse(json) as unknown;
  if (field.type === "list") return Array.isArray(value) ? value.map(String).join("\n") : "";
  if (field.type === "object") return json;
  if (value === null) return field.type === "enum" ? "null" : "";
  return String(value);
}

/** The value `klyro config set` gets for a draft: JSON for every type but plain text. */
function submitted(field: ConfigField, draft: string): string {
  const text = draft.trim();
  if (field.type === "list") return JSON.stringify(text.split("\n").map((l) => l.trim()).filter((l) => l !== ""));
  if ((field.type === "string" || field.type === "integer" || field.type === "number") && field.nullable && text === "") return "null";
  if (field.type === "string") {
    // A text that reads as JSON (a number, true, null) is sent quoted, so it stays text.
    try {
      if (typeof JSON.parse(text) !== "string") return JSON.stringify(text);
    } catch {
      // plain text
    }
  }
  return text;
}

/** A submitted value as JSON, to compare with the one in use. */
function asJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return JSON.stringify(value);
  }
}

function Field({ field, save }: { field: ConfigField; save: (field: ConfigField, value: string) => Promise<void> }) {
  const [draft, setDraft] = useDraft(draftOf(field, field.value));
  const staysOnMac = useStaysOnMac();
  const id = `config-${field.key}`;
  const value = submitted(field, draft);
  const changed = asJson(value) !== field.value;
  const label = (
    <>
      {field.key}
      {field.signed && <span className="badge ask">passkey</span>}
      {field.looser === true && <> <Badge tone="warn">looser than default</Badge></>}
      {!field.set && <span className="muted small"> default</span>}
    </>
  );
  const hints = [
    field.type === "list" ? `one per line${field.choices !== undefined ? `; any of ${field.choices.join(", ")}` : ""}` : "",
    field.type === "object" ? "JSON" : "",
    field.key === "runtimes" ? "each runtime's own settings are under Safety, which also adds and removes a runtime, and shows the values an old key sets for claude-code" : "",
    field.min !== undefined || field.max !== undefined ? `${field.min ?? ""}–${field.max ?? ""}` : "",
    field.default !== undefined ? `default ${field.default}` : "",
  ].filter((h) => h !== "");
  if (staysOnMac(field.key)) {
    return (
      <div className="row">
        <span>{label}</span>
        <div className="control">
          <code>{field.value}</code> <OnMac />
          {hints.length > 0 && <p className="muted small">{hints.join("; ")}</p>}
        </div>
      </div>
    );
  }
  if (field.readOnly !== undefined) {
    return (
      <div className="row">
        <span>{label}</span>
        <div className="control">
          <code>{field.value}</code>
          <span className="muted small">{field.readOnly}</span>
        </div>
      </div>
    );
  }
  let input;
  if (field.type === "boolean") {
    input = <input id={id} type="checkbox" checked={draft === "true"} onChange={(e) => setDraft(String(e.target.checked))} />;
  } else if (field.type === "enum") {
    input = (
      <select id={id} value={draft} onChange={(e) => setDraft(e.target.value)}>
        {field.nullable && <option value="null">unset</option>}
        {(field.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  } else if (field.type === "integer" || field.type === "number") {
    input = (
      <input
        id={id}
        type="number"
        className="narrow"
        step={field.type === "integer" ? 1 : "any"}
        {...(field.min !== undefined ? { min: field.min } : {})}
        {...(field.max !== undefined ? { max: field.max } : {})}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
    );
  } else if (field.type === "list") {
    input = <textarea id={id} rows={Math.min(8, Math.max(2, draft.split("\n").length))} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  } else {
    input = <input id={id} type="text" placeholder={field.nullable ? "unset" : ""} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  }
  return (
    <div className="row">
      <label htmlFor={id}>{label}</label>
      <div className="control">
        {input}
        {hints.length > 0 && <span className="muted small">{hints.join("; ")}</span>}
        {changed && (
          <div className="pending">
            <code>{configCommand(field.key, value)}</code>
            <button type="button" onClick={() => void save(field, value)}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Shown where a card has a classical key, once: nothing is wrong, and how to replace it one day. */
const CLASSICAL = "A classical key works as before. Most devices cannot make another kind yet, and nothing needs to be done now.";
const MAY_BE_CLASSICAL = "Klyro asks for a quantum-safe key first, but the browser and the authenticator choose, so the new key may be classical again. This card then shows what it is.";

function PasskeySection({ remote, reload }: { remote: RemoteView | undefined; reload: () => Promise<void> }) {
  const [result, setResult] = useState<Result>();
  const status = remote?.passkey;
  const signIn = useIdentity().view?.signIn === true;
  const onTailscale = useActions().remote;
  const explanation = status?.keyKind?.quantumSafe === false && (
    <p className="muted small">
      {CLASSICAL} To replace it later with a device that can make a quantum-safe key, {onTailscale ? "do it on Klyro's Mac, under Access" : "use Replace"}. {MAY_BE_CLASSICAL} Answers the old key signed then stop counting as signed, and owner rulings it signed become ordinary facts. The MCP clients it approved keep their access.
    </p>
  );

  const register = async () => {
    try {
      await registerPasskey();
      setResult({ text: "Passkey registered.", error: false });
    } catch (e) {
      setResult({ text: `The passkey was not registered: ${(e as Error).message}`, error: true });
    }
    await reload();
  };

  const replace = async () => {
    if (!confirm("Replace your passkey? You sign once with the current one, then register the new one. The new key may be classical again. Answers signed with the old one stop counting as signed, and owner rulings it signed become ordinary facts.")) return;
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "passkey-replace" } }, onTailscale);
      const answer = await api<{ options: unknown }>("/api/admin/passkey/replace", { assertion });
      await api("/api/passkey/register", { response: await createPasskey(answer.options) });
      setResult({ text: "Replaced the passkey.", error: false });
    } catch (e) {
      setResult({ text: `Not replaced: ${(e as Error).message}`, error: true });
    }
    await reload();
  };

  return (
    <section aria-labelledby="passkey">
      <h2 id="passkey">Passkey</h2>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      <div className="card">
        {status === undefined ? (
          <p className="muted">Loading…</p>
        ) : onTailscale ? (
          <>
            <p>
              {status.registered ? `Klyro's Mac has a passkey${status.registeredAt !== undefined ? `, since ${new Date(status.registeredAt).toLocaleString()}` : ""}.` : "Klyro's Mac has no passkey."} <OnMac />
            </p>
            {status.registered && <p>Its key: {keyKindText(status)}.</p>}
            {explanation}
          </>
        ) : status.registered ? (
          <>
            <p>A passkey is registered{status.registeredAt !== undefined ? `, since ${new Date(status.registeredAt).toLocaleString()}` : ""}. It signs risky answers and the changes on this page that weaken a safety check.</p>
            <p>Its key: {keyKindText(status)}.</p>
            {explanation}
            <p className="inline">
              <button type="button" onClick={() => void replace()}>
                Replace
              </button>
            </p>
            <p className="muted">
              Lost the passkey? Remove it in a terminal with <code>klyro passkey remove</code>, then register a new one here.
            </p>
          </>
        ) : signIn ? (
          <PasskeyNotice />
        ) : (
          <>
            <p>No passkey yet. Answers to risky decisions, and changes that weaken a safety check, need one.</p>
            <p>
              <button type="button" onClick={() => void register()}>
                Register a passkey
              </button>
            </p>
          </>
        )}
      </div>
    </section>
  );
}

const REMOTE_OFF_QUESTION = "Turn remote access off? Your devices stop reaching Klyro over Tailscale; Klyro removes only the route it added.";

/** The question before Set up, by whether remote.full is on: set up then opens the whole portal at once. */
function setUpQuestion(full: boolean): string {
  if (!full) return "Turn remote access on? Devices signed in to your Tailscale login can then read Klyro and answer decisions.";
  return "Turn remote access on? Full portal over Tailscale is on, so the whole portal opens: devices signed in to your Tailscale login can then use every owner action and the web terminal, which runs commands on this Mac as you. While passkey sign-in is on, a device also needs a passkey sign-in; while it is off, it needs none.";
}

/**
 * Explains classical keys under Device passkeys: that they work as before, how to replace one later, and what that costs.
 * The order it gives matters: while a device's passkey is still registered, the browser is told not to make another, so
 * the owner removes it before they register the device again.
 */
function ClassicalDevices({ onTailscale }: { onTailscale: boolean }) {
  return (
    <>
      <p className="muted small">
        {CLASSICAL} To replace one later, for a device that can make a quantum-safe key, have Klyro's Mac at hand. First remove the passkey under Device passkeys, then register the device again with a new code from {onTailscale ? "Access on Klyro's Mac" : "here"}. {MAY_BE_CLASSICAL}
      </p>
      <p className="muted small">
        Removing has a cost: answers the passkey signed stop counting as signed, owner rulings it signed become ordinary facts, and the MCP clients it approved lose their access. The device is signed out at once and gets back in only with a new code. Revoking a device under Signed-in devices does not replace its passkey.
      </p>
    </>
  );
}

function RemoteSection({ remote, setRemote, reload, config }: { remote: RemoteView | undefined; setRemote: (view: RemoteView) => void; reload: () => Promise<void>; config: ConfigSource }) {
  const [result, setResult] = useState<Result & { lines?: readonly string[] }>();
  const [port, setPort] = useState("");
  const [code, setCode] = useState<{ code: string; expires: string; url: string }>();
  const passkey = remote?.passkey.registered === true;
  const onTailscale = useActions().remote;

  // Either read may be older than a change just made, so one that says the full portal is on is enough to warn.
  const full = remote?.full === true || config.view?.fields.some((f) => f.key === "remote.full" && f.value === "true") === true;

  const act = async (action: AdminAction, ask?: string) => {
    if (ask !== undefined && !confirm(ask)) return;
    // Set up and Turn off write config keys that the rows below show.
    const writesConfig = action.id === "remote-setup" || action.id === "remote-off";
    try {
      const assertion = passkey ? await signChange({ kind: "admin", action }, onTailscale) : undefined;
      const answer = await apiOrNoAnswer<{ command: string; lines: string[]; remote: RemoteView }>(
        "/api/admin/action",
        { action, ...(assertion !== undefined ? { assertion } : {}) },
        (data) => data.command !== undefined && data.remote !== undefined,
      );
      setRemote(answer.remote);
      setResult({ text: `Ran: ${answer.command}`, error: false, lines: answer.lines });
      if (writesConfig) void config.reload();
    } catch (e) {
      // Over Tailscale the answer comes back on the route this very change removes, so it may never arrive.
      if (onTailscale && action.id === "remote-off" && e instanceof NoAnswerError) {
        setResult({ text: `Klyro's answer did not arrive (${e.message}), so remote access is probably off now, and only Klyro's Mac can turn it on again. If this page still loads, it is still on.`, error: false });
        return;
      }
      setResult({ text: `Not done: ${(e as Error).message}`, error: true });
      // It may have failed after it wrote a key, such as when tailscale serve refuses to remove the route.
      if (writesConfig) void Promise.all([reload(), config.reload()]);
    }
  };

  const enroll = async () => {
    try {
      const assertion = await signChange({ kind: "admin", action: { id: "remote-enroll" } }, onTailscale);
      const answer = await api<{ command: string; code: string; expires: string; url: string; remote: RemoteView }>("/api/admin/remote/enroll", { assertion });
      setRemote(answer.remote);
      setCode({ code: answer.code, expires: answer.expires, url: answer.url });
      setResult({ text: `Ran: ${answer.command}`, error: false });
    } catch (e) {
      setResult({ text: `No code: ${(e as Error).message}`, error: true });
    }
  };

  const setupPort = port.trim() === "" ? undefined : Number(port);
  const setup: AdminAction = { id: "remote-setup", ...(setupPort !== undefined ? { httpsPort: setupPort } : {}) };
  return (
    <section aria-labelledby="remote">
      <h2 id="remote">Remote access</h2>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {result?.lines !== undefined && result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
      {remote === undefined ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <div className="card">
            <div className="row">
              <span>This page</span>
              <a href={remote.localUrl}>{remote.localUrl}</a>
            </div>
            {remote.remoteUrl !== undefined && (
              <div className="row">
                <span>Over Tailscale</span>
                <a href={remote.remoteUrl}>{remote.remoteUrl}</a>
              </div>
            )}
            <div className="row">
              <span>Status</span>
              <span>
                {remote.enabled ? `On for ${remote.login ?? ""}` : "Off"}
                {remote.route !== undefined && <span className={remote.route.ok ? "muted small" : "status error"}> · {remote.route.detail}</span>}
              </span>
            </div>
          </div>
          <div className="card">
            {remote.enabled ? (
              <p className="inline">
                <button type="button" className="secondary" onClick={() => void act({ id: "remote-off" }, onTailscale ? `${REMOTE_OFF_QUESTION} This device stops reaching Klyro too, and only Klyro's Mac can turn remote access on again.` : REMOTE_OFF_QUESTION)}>
                  Turn off
                </button>
                <code className="command">{adminCommand({ id: "remote-off" })}</code>
              </p>
            ) : (
              <p className="muted small">Your phone and other devices on your tailnet reach Klyro over HTTPS through tailscale serve. Klyro adds one route and leaves the rest of your serve config alone.</p>
            )}
            {onTailscale ? (
              <p>
                Set up, and its HTTPS port: <OnMac />
              </p>
            ) : (
              <p className="inline">
                <label htmlFor="remote-port">HTTPS port</label>
                <input id="remote-port" type="number" className="narrow" min={1} max={65535} placeholder={`443 or ${remote.httpsPort}`} value={port} onChange={(e) => setPort(e.target.value)} />
                <button
                  type="button"
                  disabled={!passkey}
                  title={passkey ? undefined : "Register your passkey under Passkey in Settings first"}
                  onClick={() => void act(setup, remote.enabled ? undefined : setUpQuestion(full))}
                >
                  {remote.enabled ? "Set up again" : "Set up"}
                </button>
                <code className="command">{adminCommand(setup)}</code>
              </p>
            )}
          </div>
          {remote.enabled && (
            <div className="card">
              <h3>Device passkeys</h3>
              <p className="muted small">
                A device registers its own passkey on the Tailscale page with a one-time code from {onTailscale ? "Access on Klyro's Mac" : "here"}. The code works once, for ten minutes, and needs {onTailscale ? "the Mac's" : "your"} passkey.
              </p>
              {onTailscale ? (
                <p>
                  Generate a code: <OnMac />
                </p>
              ) : (
                <p className="inline">
                  <button type="button" disabled={!passkey} onClick={() => void enroll()}>
                    Generate a code
                  </button>
                  <code className="command">{adminCommand({ id: "remote-enroll" })}</code>
                  {!passkey && <span className="muted small">Register this page's passkey first.</span>}
                </p>
              )}
              {code !== undefined && (
                <p className="notice">
                  Code <strong>{code.code}</strong>: open <a href={code.url}>{code.url}</a> on your device before {new Date(code.expires).toLocaleTimeString()} and enter it there. It is shown only now.
                </p>
              )}
              {remote.keys.some((k) => k.keyKind?.quantumSafe === false) && <ClassicalDevices onTailscale={onTailscale} />}
              {remote.keys.length === 0 ? (
                <p className="empty">No remote passkeys.</p>
              ) : (
                <Table
                  caption="Registered devices"
                  captionHidden
                  rows={remote.keys}
                  rowKey={(k) => k.id}
                  columns={[
                    {
                      key: "device",
                      header: "Device",
                      render: (k) => (
                        <>
                          {k.label} <code className="command">{k.id.slice(0, 12)}</code>
                        </>
                      ),
                    },
                    { key: "key", header: "Key", render: (k) => keyKindText(k) },
                    { key: "page", header: "Page", render: (k) => k.origin },
                    { key: "registered", header: "Registered", render: (k) => ago(k.registeredAt) },
                    {
                      key: "remove",
                      header: "Remove",
                      render: (k) => (
                        <button
                          type="button"
                          className="secondary"
                          title={adminCommand({ id: "remote-key-remove", key: k.id.slice(0, 12) })}
                          onClick={() => void act({ id: "remote-key-remove", key: k.id }, `Remove ${k.label}? Answers it signed stop counting as signed, and owner rulings it signed become ordinary facts. The device is signed out, and the MCP clients its passkey approved lose their access.`)}
                        >
                          Remove
                        </button>
                      ),
                    },
                  ]}
                />
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
