import { useEffect, useRef, useState } from "react";
import type { AdminAction, ConfigField, ConfigView, PasskeyStatus, RemoteView } from "../../../src/web/shared-admin";
import { adminCommand } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { Button, FactList, TextField } from "../components";
import { ago, api, apiOrNoAnswer, NoAnswerError } from "../api";
import { useIdentity } from "../identity";
import { createPasskey, registerPasskey } from "../passkey";
import { saveConfig, signChange } from "../signed-config";
import { usePoll } from "../usePoll";
import { PasskeyNotice } from "./PasskeyNotice";
import { ActionRow } from "./settings/ActionRow";
import { ACCESS_GROUPS, type SectionId } from "./settings/areas";
import { ConfigSection } from "./settings/ConfigSection";
import { Devices } from "./settings/Devices";
import { keyKindText } from "./settings/key-kind";
import type { SettingResult as Result } from "./settings/bar-state";
import { OnMac } from "./settings/on-mac";
import { SignOut } from "./settings/SignOut";
import { type Line, PressRuns } from "./settings/SettingRow";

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
 * The Settings page's Access section: the passkey, the signed-in devices and
 * remote access. Each change shows the `klyro` command it runs; a change
 * that weakens a safety check is signed with the passkey once one exists.
 */
export function AccessSection({
  section,
  config,
  remote,
  setRemote,
  reload,
}: {
  /** The one that shows; undefined while none does. */
  section: SectionId | undefined;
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
  // Remote access shows what a remote.* row changes, and reads it again without waiting for the event stream.
  const accessConfig: ConfigSource = {
    ...config,
    save: async (field, value) => {
      const result = await config.save(field, value);
      if (!result.error && field.key.startsWith("remote.")) void reload();
      return result;
    },
  };
  return (
    <div className="setting-access" hidden={section !== "access"}>
      <SignOut className="setting-block" />
      <Devices shown={section === "access"} passkey={remote?.passkey.registered} changes={passkeyChanges} />
      <PasskeySection remote={remote} reload={passkeyChanged} />
      <RemoteSection remote={remote} setRemote={setRemote} reload={reload} config={config} />
      <ConfigSection id="access-settings" title="Access settings" groups={ACCESS_GROUPS} config={accessConfig} />
    </div>
  );
}

/** Shown under More where a part has a classical key, once: nothing is wrong, and how to replace it one day. */
const CLASSICAL = "A classical key works as before. Most devices cannot make another kind yet, and nothing needs to be done now.";
const MAY_BE_CLASSICAL = "Klyro asks for a quantum-safe key first, but the browser and the authenticator choose, so the new key may be classical again. This page then shows what it is.";

const PASSKEY_ROW = { name: "Passkey of Klyro's Mac", about: "Passkey of Klyro's Mac" } as const;

/** The line of a row that the Tailscale page shows with no control. */
const ON_MAC_LINE: Line = { key: "how", text: <OnMac /> };
/** The line of a row whose button is off until the Mac has a passkey. */
const PASSKEY_FIRST: Line = { key: "passkey", text: "Register your passkey under Passkey first." };

type RemoteKey = RemoteView["keys"][number];

/** The start of a device passkey's id, which its row shows and its command takes. */
const shortId = (k: RemoteKey) => k.id.slice(0, 12);

/** A device passkey's label with the start of its id: two may have one label. */
const named = (k: RemoteKey) => `${k.label} (${shortId(k)})`;

/** Whether the Mac has a passkey and since when, and on the Mac what it signs. */
function passkeyText({ registered, registeredAt }: PasskeyStatus, onTailscale: boolean): string {
  const since = registeredAt === undefined ? "" : `, since ${new Date(registeredAt).toLocaleString()}`;
  if (onTailscale) return registered ? `Klyro's Mac has a passkey${since}.` : "Klyro's Mac has no passkey.";
  if (!registered) return "No passkey yet. Answers to risky decisions, and changes that weaken a safety check, need one.";
  return `A passkey is registered${since}. It signs risky answers and the changes on this page that weaken a safety check.`;
}

function PasskeySection({ remote, reload }: { remote: RemoteView | undefined; reload: () => Promise<void> }) {
  const [result, setResult] = useState<Result>();
  const status = remote?.passkey;
  const signIn = useIdentity().view?.signIn === true;
  const onTailscale = useActions().remote;
  const explanation = status?.keyKind?.quantumSafe === false && (
    <p>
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
    <section aria-labelledby="passkey" className="setting-block">
      <h2 id="passkey">Passkey</h2>
      <p className="muted small">What proves that a risky answer or change is yours.</p>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {status === undefined ? (
        <p className="muted">Loading…</p>
      ) : !onTailscale && !status.registered && signIn ? (
        <ActionRow {...PASSKEY_ROW} under={() => <PasskeyNotice />} />
      ) : (
        <ActionRow
          {...PASSKEY_ROW}
          sentence={passkeyText(status, onTailscale)}
          lines={[...(status.registered ? [{ key: "key", text: `Its key: ${keyKindText(status)}.` }] : []), ...(onTailscale ? [ON_MAC_LINE] : [])]}
          action={
            onTailscale
              ? undefined
              : (describedBy) => (
                  <Button aria-describedby={describedBy} onClick={() => void (status.registered ? replace() : register())}>
                    {status.registered ? "Replace" : "Register a passkey"}
                  </Button>
                )
          }
          more={
            onTailscale || !status.registered ? (
              explanation || undefined
            ) : (
              <>
                {explanation}
                <p>
                  Lost the passkey? Remove it in a terminal with <code>klyro passkey remove</code>, then register a new one here.
                </p>
              </>
            )
          }
        />
      )}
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
 * Explains classical keys in the More of "Add a device": that they work as before, how to replace one later, and what that costs.
 * The order it gives matters: while a device's passkey is still registered, the browser is told not to make another, so
 * the owner removes it before they register the device again.
 */
function ClassicalDevices({ onTailscale }: { onTailscale: boolean }) {
  return (
    <>
      <p>
        {CLASSICAL} To replace one later, for a device that can make a quantum-safe key, have Klyro's Mac at hand. First remove the passkey under Device passkeys, then register the device again with a new code from {onTailscale ? "Access on Klyro's Mac" : "here"}. {MAY_BE_CLASSICAL}
      </p>
      <p>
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
  // What the Tailscale page has no control for, and what the Mac's own page has off until it has a passkey.
  const macOnly = onTailscale ? [ON_MAC_LINE] : passkey ? [] : [PASSKEY_FIRST];
  const classical = remote?.keys.some((k) => k.keyKind?.quantumSafe === false) === true;
  return (
    <section aria-labelledby="remote" className="setting-block">
      <h2 id="remote">Remote access</h2>
      <p className="muted small">Reach Klyro from your phone and other devices on your tailnet.</p>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {result?.lines !== undefined && result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
      {remote === undefined ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="setting-list">
          <ActionRow
            name="Status"
            about="Status"
            sentence={remote.enabled ? `On for ${remote.login ?? ""}` : "Off"}
            lines={[
              ...(remote.route !== undefined ? [{ key: "route", text: remote.route.detail, error: !remote.route.ok }] : []),
              ...(remote.enabled ? [] : [{ key: "does", text: "Your phone and other devices on your tailnet reach Klyro over HTTPS through tailscale serve. Klyro adds one route and leaves the rest of your serve config alone." }]),
            ]}
            action={
              remote.enabled
                ? (describedBy) => (
                    <Button
                      variant="secondary"
                      aria-describedby={describedBy}
                      onClick={() => void act({ id: "remote-off" }, onTailscale ? `${REMOTE_OFF_QUESTION} This device stops reaching Klyro too, and only Klyro's Mac can turn remote access on again.` : REMOTE_OFF_QUESTION)}
                    >
                      Turn off
                    </Button>
                  )
                : undefined
            }
            more={remote.enabled ? <PressRuns command={adminCommand({ id: "remote-off" })} /> : undefined}
          />
          <FactList
            className="setting-facts"
            facts={[
              { label: "This page", value: <a href={remote.localUrl}>{remote.localUrl}</a> },
              ...(remote.remoteUrl !== undefined ? [{ label: "Over Tailscale", value: <a href={remote.remoteUrl}>{remote.remoteUrl}</a> }] : []),
            ]}
          />
          <ActionRow
            name="Set up"
            about="Set up"
            lines={macOnly}
            under={
              onTailscale
                ? undefined
                : (describedBy) => (
                    <>
                      <TextField label="HTTPS port" type="number" min={1} max={65535} placeholder={`443 or ${remote.httpsPort}`} value={port} onChange={(e) => setPort(e.target.value)} />
                      <Button disabled={!passkey} aria-describedby={describedBy} onClick={() => void act(setup, remote.enabled ? undefined : setUpQuestion(full))}>
                        {remote.enabled ? "Set up again" : "Set up"}
                      </Button>
                    </>
                  )
            }
            more={onTailscale ? undefined : <PressRuns command={adminCommand(setup)} />}
          />
          {remote.enabled && (
            <>
              <h3>Device passkeys</h3>
              <ActionRow
                name="Add a device"
                about="Add a device"
                sentence={`A device registers its own passkey on the Tailscale page with a one-time code from ${onTailscale ? "Access on Klyro's Mac" : "here"}. The code works once, for ten minutes, and needs ${onTailscale ? "the Mac's" : "your"} passkey.`}
                lines={macOnly}
                action={
                  onTailscale
                    ? undefined
                    : (describedBy) => (
                        <Button disabled={!passkey} aria-describedby={describedBy} onClick={() => void enroll()}>
                          Generate a code
                        </Button>
                      )
                }
                more={
                  onTailscale && !classical ? undefined : (
                    <>
                      {!onTailscale && <PressRuns command={adminCommand({ id: "remote-enroll" })} />}
                      {classical && <ClassicalDevices onTailscale={onTailscale} />}
                    </>
                  )
                }
              />
              {code !== undefined && (
                <p className="notice">
                  Code <strong>{code.code}</strong>: open <a href={code.url}>{code.url}</a> on your device before {new Date(code.expires).toLocaleTimeString()} and enter it there. It is shown only now.
                </p>
              )}
              {remote.keys.length === 0 ? (
                <p className="empty">No remote passkeys.</p>
              ) : (
                <ul className="devices-list" aria-label="Registered devices">
                  {remote.keys.map((k) => (
                    <li key={k.id}>
                      <ActionRow
                        name={
                          <>
                            {k.label} <code className="command">{shortId(k)}</code>
                          </>
                        }
                        about={named(k)}
                        sentence={`Its key: ${keyKindText(k)}`}
                        lines={[
                          { key: "page", text: k.origin },
                          { key: "registered", text: `registered ${ago(k.registeredAt)}` },
                        ]}
                        action={(describedBy) => (
                          <Button
                            variant="secondary"
                            aria-label={`Remove ${named(k)}`}
                            aria-describedby={describedBy}
                            onClick={() => void act({ id: "remote-key-remove", key: k.id }, `Remove ${k.label}? Answers it signed stop counting as signed, and owner rulings it signed become ordinary facts. The device is signed out, and the MCP clients its passkey approved lose their access.`)}
                          >
                            Remove
                          </Button>
                        )}
                        more={<PressRuns command={adminCommand({ id: "remote-key-remove", key: shortId(k) })} />}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
