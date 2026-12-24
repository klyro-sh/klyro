import { useEffect, useRef, useState } from "react";
import type { WithKeyKind } from "../../../../src/crypto/inventory";
import type { ClientRow, ConfigView, DeviceAction, DeviceRow, DevicesView } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { ago, ApiError, api } from "../../api";
import { Badge, Button, Dialog, ErrorState, LoadingState } from "../../components";
import { isSignedIn, useIdentity } from "../../identity";
import { signChange } from "../../signed-config";
import { usePoll } from "../../usePoll";
import { ActionRow } from "./ActionRow";
import { clientName, Clients, shortId } from "./Clients";
import { PAGE_WORDS } from "./page-words";
import "./devices.css";

const PATH = "/api/admin/devices";
const PAGE = { "local-browser": PAGE_WORDS.localhost, "remote-browser": PAGE_WORDS.tailscale } as const;
/** Where the passkey of a lost device is removed, by the page it is for. */
const PASSKEY_PART = { "local-browser": "Passkey", "remote-browser": "Remote access" } as const;

/** The kind of a passkey's key in words: a neutral fact, so no page colours it. */
export function keyKindText({ keyKind }: WithKeyKind): string {
  if (keyKind === undefined) return "algorithm not known";
  return `${keyKind.quantumSafe ? "quantum-safe" : "classical"}, ${keyKind.algorithm}`;
}

/** What was asked and not done, or may not have been. */
interface Failed {
  readonly title: string;
  readonly text: string;
}

/** What the owner is asked about: one device, one client, or every browser. */
type Asked =
  | { readonly action: Extract<DeviceAction, { id: "device-revoke" }>; readonly device: DeviceRow }
  | { readonly action: Extract<DeviceAction, { id: "client-revoke" }>; readonly client: ClientRow }
  | { readonly action: Extract<DeviceAction, { id: "sign-out-everywhere" }> };

const EVERYWHERE: Asked = { action: { id: "sign-out-everywhere" } };

/** The name of what a revoke is about; undefined for signing out everywhere. */
function nameOf(asked: Asked): string | undefined {
  if ("device" in asked) return asked.device.label;
  return "client" in asked ? clientName(asked.client) : undefined;
}

/** An error before the request, or Klyro's own refusal, changed nothing; any other end leaves that open. */
function failure(e: unknown, sent: boolean): Failed {
  const text = (e as Error).message;
  const refused = !sent || (e instanceof ApiError && e.fromKlyro && e.status < 500);
  return refused ? { title: "Nothing changed", text } : { title: "This may not have been done", text: `${text}. The list shows what Klyro has now.` };
}

/** The devices signed in to either page and the clients the owner approved, in Settings > Access: revokes one, or signs out everywhere. Shown and read only while the page is signed in; read again when `changes` grows. */
export function Devices({ shown, passkey, changes }: { shown: boolean; passkey: boolean | undefined; changes: number }) {
  const { view } = useIdentity();
  if (!shown || !isSignedIn(view)) return null;
  return <DevicesSection passkey={passkey} changes={changes} />;
}

function DevicesSection({ passkey, changes }: { passkey: boolean | undefined; changes: number }) {
  const { remote } = useActions();
  const { ask } = useIdentity();
  // How many actions were answered: a read that started before one may still list a device it revoked.
  const answers = useRef(0);
  const polled = usePoll(
    async () => {
      const after = answers.current;
      return { after, view: await api<DevicesView>(PATH) };
    },
    60_000,
    { on: [], always: true, key: String(changes) },
  );
  const [view, setView] = useState<DevicesView>();
  const [asking, setAsking] = useState<Asked>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Failed>();
  const [done, setDone] = useState("");
  useEffect(() => {
    if (polled.data !== undefined && polled.data.after === answers.current) setView(polled.data.view);
  }, [polled.data]);

  const open = (asked: Asked) => {
    setFailed(undefined);
    setDone("");
    setAsking(asked);
  };

  const run = async (asked: Asked) => {
    const { action } = asked;
    setAsking(undefined);
    setBusy(true);
    let sent = false;
    try {
      // The server asks for a signature once the Mac has a passkey, as for removing a device's passkey.
      // Not known while the page still reads it or could not. The config view says it too, and needs no file about the
      // devices' passkeys; without an answer it is signed, and the server says what is wrong.
      const registered =
        passkey ??
        (await api<ConfigView>("/api/admin/config").then(
          (config) => config.passkey,
          () => true,
        ));
      const assertion = !registered ? undefined : await signChange({ kind: "admin", action }, remote);
      sent = true;
      const answer = await api<DevicesView>(PATH, { action, ...(assertion !== undefined ? { assertion } : {}) });
      answers.current++;
      setView(answer);
      const name = nameOf(asked);
      setDone(name === undefined ? "Signed out everywhere." : `Revoked ${name}.`);
      // This page's own session ended with it: the answer brings the sign-in screen.
      if (action.id === "sign-out-everywhere" || ("device" in asked && asked.device.current)) ask();
    } catch (e) {
      setFailed(failure(e, sent));
      if (sent) void polled.reload();
    } finally {
      setBusy(false);
    }
  };

  const devices = view?.devices;
  return (
    <>
      <section aria-labelledby="signed-in-devices">
        <h2 id="signed-in-devices">Signed-in devices</h2>
        <p>Each browser that signed in with a passkey and a one-time code. Browsers that share a synced passkey show as one device.</p>
        <p role="status" aria-live="polite" className="devices-done">
          {done}
        </p>
        {failed !== undefined && <ErrorState title={failed.title} message={failed.text} />}
        {polled.error !== undefined && failed === undefined && <ErrorState title="The devices could not be read" message={polled.error} onRetry={() => void polled.reload()} />}
        {devices === undefined ? (
          polled.error === undefined && <LoadingState />
        ) : devices.length === 0 ? (
          <p>No device is signed in.</p>
        ) : (
          <ul className="devices-list" aria-label="Signed-in devices">
            {devices.map((d) => (
              <li key={d.id}>
                <ActionRow
                  name={
                    <>
                      {d.label} {d.current && <Badge tone="accent">This device</Badge>} <Badge tone={d.sessions > 0 ? "good" : "neutral"}>{d.sessions > 0 ? "Signed in" : "Signed out"}</Badge>
                    </>
                  }
                  about={d.label}
                  sentence={`${PAGE[d.kind]} · added ${ago(d.enrolledAt)} · last seen ${ago(d.lastSeenAt)} · ${keyKindText(d)}`}
                  action={(describedBy) => (
                    <Button variant="danger" disabled={busy} aria-label={`Revoke ${d.label}`} aria-describedby={describedBy} onClick={() => open({ action: { id: "device-revoke", device: d.id }, device: d })}>
                      Revoke
                    </Button>
                  )}
                />
              </li>
            ))}
          </ul>
        )}
        <ActionRow
          name="Every browser"
          about="Every browser"
          sentence="Signs out every browser at once, this one too."
          action={(describedBy) => (
            <Button variant="secondary" disabled={busy} aria-describedby={describedBy} onClick={() => open(EVERYWHERE)}>
              Sign out everywhere
            </Button>
          )}
          more={
            <p>
              No command revokes a device or signs out everywhere. In a terminal, <code>klyro identity reset</code> removes every device and session.
            </p>
          }
        />
      </section>
      {view !== undefined && <Clients clients={view.clients} busy={busy} onRevoke={(client) => open({ action: { id: "client-revoke", client: client.id }, client })} />}
      {asking !== undefined && <Question asked={asking} onNo={() => setAsking(undefined)} onYes={() => void run(asking)} />}
    </>
  );
}

/** Asks before a revoke or signing out everywhere: what it does, and what stays. */
function Question({ asked, onNo, onYes }: { asked: Asked; onNo: () => void; onYes: () => void }) {
  const name = nameOf(asked);
  return (
    <Dialog
      open
      title={name === undefined ? "Sign out everywhere?" : `Revoke ${name}?`}
      onClose={onNo}
      className="devices-question"
      actions={
        <>
          <Button variant="secondary" onClick={onNo}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onYes}>
            {name === undefined ? "Sign out everywhere" : "Revoke"}
          </Button>
        </>
      }
    >
      {"client" in asked ? (
        <>
          <p>
            This is the client whose id starts with <code>{shortId(asked.client)}</code>. Its access and its tokens end at once. To come back it must register and be approved again.
          </p>
          <p>This signs no browser out.</p>
        </>
      ) : (
        <>
          {"device" in asked ? (
            <>
              <p>
                It is signed out at once and needs a one-time code to sign in again.{asked.device.current && " This is the device you are using: this page signs out."}
              </p>
              <p>Its passkey can still sign answers. If the device is lost, also remove its passkey under {PASSKEY_PART[asked.device.kind]}.</p>
            </>
          ) : (
            <p>Every browser is signed out at once, this one too. Each signs in again with its passkey, without a code.</p>
          )}
          <p>
            Approved clients keep their access. To end it, revoke one under Approved clients on this page, remove the passkey that approved them, or run <code>klyro identity reset</code> for all.
          </p>
        </>
      )}
    </Dialog>
  );
}
