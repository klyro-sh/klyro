import { useEffect, useRef, useState } from "react";
import type { WithKeyKind } from "../../../../src/crypto/inventory";
import type { ConfigView, DeviceAction, DeviceRow, DevicesView } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { ago, ApiError, api } from "../../api";
import { Badge, Button, Dialog, ErrorState, LoadingState } from "../../components";
import { isSignedIn, useIdentity } from "../../identity";
import { signChange } from "../../signed-config";
import { usePoll } from "../../usePoll";
import { ActionRow } from "./ActionRow";
import "./devices.css";

const PATH = "/api/admin/devices";
const PAGE = { "local-browser": "The page on Klyro's Mac", "remote-browser": "The page over Tailscale" } as const;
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

/** An error before the request, or Klyro's own refusal, changed nothing; any other end leaves that open. */
function failure(e: unknown, sent: boolean): Failed {
  const text = (e as Error).message;
  const refused = !sent || (e instanceof ApiError && e.fromKlyro && e.status < 500);
  return refused ? { title: "Nothing changed", text } : { title: "This may not have been done", text: `${text}. The list shows what Klyro has now.` };
}

/** The devices signed in to either page, in Settings > Access: revokes one, or signs out everywhere. Shown and read only while the page is signed in; read again when `changes` grows. */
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
  const [asking, setAsking] = useState<{ readonly action: DeviceAction; readonly device?: DeviceRow }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Failed>();
  const [done, setDone] = useState("");
  useEffect(() => {
    if (polled.data !== undefined && polled.data.after === answers.current) setView(polled.data.view);
  }, [polled.data]);

  const open = (action: DeviceAction, device?: DeviceRow) => {
    setFailed(undefined);
    setDone("");
    setAsking({ action, ...(device !== undefined ? { device } : {}) });
  };

  const run = async (action: DeviceAction, device: DeviceRow | undefined) => {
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
      setDone(device === undefined ? "Signed out everywhere." : `Revoked ${device.label}.`);
      // This page's own session ended with it: the answer brings the sign-in screen.
      if (device === undefined || device.current) ask();
    } catch (e) {
      setFailed(failure(e, sent));
      if (sent) void polled.reload();
    } finally {
      setBusy(false);
    }
  };

  const devices = view?.devices;
  return (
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
                  <Button variant="danger" disabled={busy} aria-label={`Revoke ${d.label}`} aria-describedby={describedBy} onClick={() => open({ id: "device-revoke", device: d.id }, d)}>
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
          <Button variant="secondary" disabled={busy} aria-describedby={describedBy} onClick={() => open({ id: "sign-out-everywhere" })}>
            Sign out everywhere
          </Button>
        )}
        more={
          <p>
            No command revokes a device or signs out everywhere. In a terminal, <code>klyro identity reset</code> removes every device and session.
          </p>
        }
      />
      {asking !== undefined && (
        <Dialog
          open
          title={asking.device === undefined ? "Sign out everywhere?" : `Revoke ${asking.device.label}?`}
          onClose={() => setAsking(undefined)}
          className="devices-question"
          actions={
            <>
              <Button variant="secondary" onClick={() => setAsking(undefined)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void run(asking.action, asking.device)}>
                {asking.device === undefined ? "Sign out everywhere" : "Revoke"}
              </Button>
            </>
          }
        >
          {asking.device === undefined ? (
            <p>Every browser is signed out at once, this one too. Each signs in again with its passkey, without a code.</p>
          ) : (
            <>
              <p>
                It is signed out at once and needs a one-time code to sign in again.{asking.device.current && " This is the device you are using: this page signs out."}
              </p>
              <p>Its passkey can still sign answers. If the device is lost, also remove its passkey under {PASSKEY_PART[asking.device.kind]}.</p>
            </>
          )}
          <p>
            Approved MCP clients keep their access. To end it, run <code>klyro identity clients revoke &lt;id&gt;</code> in a terminal for one, remove the passkey that approved them, or run <code>klyro identity reset</code> for all.
          </p>
        </Dialog>
      )}
    </section>
  );
}
