import { useCallback, useEffect, useRef, useState } from "react";
import { type AdminAction, adminCommand } from "../../../../src/web/shared-admin";
import { linearKeyRemovalStops, type LinearKeyStatus, type LinearKeyView, readLinearKey } from "../../../../src/web/shared-linear-key";
import { useActions } from "../../action-dialog";
import { api, ApiError } from "../../api";
import { Button, TextField } from "../../components";
import { signChange } from "../../signed-config";
import { ActionRow } from "./ActionRow";
import type { SettingResult } from "./bar-state";
import { CHANGE_ON_MAC } from "./on-mac";
import type { Line } from "./SettingRow";

const PATH = "/api/admin/linear-key";
const ROW = { name: "Linear API key", about: "Linear API key", sentence: "Klyro reads and changes Linear tickets with it. It is never shown again." } as const;
const SET = <code>klyro linear key set</code>;
const REMOVE = <code>klyro linear key remove</code>;

interface LinearKeyAnswer {
  readonly command: string;
  readonly status: LinearKeyStatus;
  readonly warning?: string;
}

/** The digest the passkey signs in the key's place, in lowercase hex. */
async function digestOf(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function stateLine(status: LinearKeyStatus): Line {
  if (status.state === "set") return { key: "state", text: "A Linear API key is set." };
  if (status.state === "none") return { key: "state", text: "No Linear API key is set." };
  return { key: "state", text: status.message, error: true };
}

export interface LinearKeyRowProps {
  /** Whether General shows. Settings hides a section and keeps it mounted, so the row cannot tell by itself. */
  readonly shown: boolean;
  /** Whether the Mac has a passkey: without one the server refuses every change of the key. */
  readonly passkey: boolean;
}

/** The owner's Linear API key: whether a usable one is set, and on the Mac a field that sets it. It is no setting of the config and never in the draft bar. */
export function LinearKeyRow(props: LinearKeyRowProps) {
  // The Tailscale page asks the server nothing: the key's routes are not served there.
  if (useActions().remote) return <ActionRow {...ROW} lines={[{ key: "mac", text: CHANGE_ON_MAC }]} />;
  return <LocalKeyRow {...props} />;
}

function LocalKeyRow({ shown, passkey }: LinearKeyRowProps) {
  const [view, setView] = useState<LinearKeyView>();
  const [unread, setUnread] = useState<string>();
  const [typed, setTyped] = useState("");
  const [refusal, setRefusal] = useState<string>();
  const [result, setResult] = useState<SettingResult>();
  const [busy, setBusy] = useState(false);
  const showing = useRef(shown);
  const reads = useRef(0);

  // During the render, so that no hidden section holds a typed key for even one commit.
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    setTyped("");
    setRefusal(undefined);
  }

  /** Reads the status; an answer that a later read overtook changes nothing on the page. */
  const read = useCallback(async (): Promise<LinearKeyView> => {
    const turn = ++reads.current;
    try {
      const next = await api<LinearKeyView>(PATH);
      if (turn === reads.current) {
        setView(next);
        setUnread(undefined);
      }
      return next;
    } catch (e) {
      if (turn === reads.current) {
        setView(undefined);
        setUnread((e as Error).message);
      }
      throw e;
    }
  }, []);
  /** The same for a page that only shows it: the row says why a read failed. */
  const refresh = useCallback(() => read().then(() => {}, () => {}), [read]);

  useEffect(() => {
    showing.current = shown;
    if (shown) void refresh();
  }, [shown, refresh]);

  /** Signs and sends one change. Says whether it was made. */
  const send = async (action: AdminAction & { id: "linear-key-set" | "linear-key-remove" }, value: { value?: string }): Promise<boolean> => {
    let sent = false;
    try {
      const assertion = await signChange({ kind: "admin", action }, false);
      sent = true;
      const answer = await api<LinearKeyAnswer>(PATH, { action: action.id, ...value, assertion });
      setResult({ text: `Ran: ${answer.command}${answer.warning === undefined ? "" : `. ${answer.warning}`}`, error: false });
      return true;
    } catch (e) {
      // A refusal changed nothing. A lost answer or a server error may have come after the file was written.
      const nothing = !sent || (e instanceof ApiError && e.status < 500);
      setResult({ text: `${nothing ? "Not changed" : "It is not clear whether the key was changed"}: ${(e as Error).message}`, error: true });
      return false;
    } finally {
      // General reads it when it shows again.
      if (showing.current) await refresh();
    }
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setResult(undefined);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const given = readLinearKey(typed);
    if ("refusal" in given) return setRefusal(given.refusal);
    setRefusal(undefined);
    void run(async () => {
      if (await send({ id: "linear-key-set", digest: await digestOf(given.key) }, { value: given.key })) setTyped("");
    });
  };

  const remove = () =>
    void run(async () => {
      let now: LinearKeyView;
      try {
        now = await read();
      } catch (e) {
        return setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
      }
      if (now.status.state === "none") return;
      const stops = linearKeyRemovalStops(now);
      if (stops !== undefined && !window.confirm(`${stops}\nRemove the key?`)) return;
      await send({ id: "linear-key-remove" }, {});
    });

  const canDigest = globalThis.crypto?.subtle !== undefined;
  const lines: Line[] = [
    ...(view !== undefined ? [stateLine(view.status)] : []),
    ...(unread !== undefined ? [{ key: "unread", text: `Could not read whether a key is set: ${unread}`, error: true }] : []),
    ...(!passkey ? [{ key: "how", text: <>A change here needs your passkey; register one under Access first. Or run {SET} or {REMOVE}.</> }] : []),
    ...(passkey && !canDigest ? [{ key: "how", text: <>This browser cannot sign a key on this page. Run {SET} instead.</> }] : []),
  ];
  const canRemove = passkey && view !== undefined && view.status.state !== "none";
  return (
    <ActionRow
      {...ROW}
      lines={lines}
      under={(describedBy) => (
        <>
          {passkey && canDigest && (
            <>
              <TextField
                label="New Linear API key"
                type="password"
                autoComplete="new-password"
                autoCapitalize="none"
                spellCheck={false}
                describedBy={describedBy}
                value={typed}
                error={refusal}
                disabled={busy}
                onChange={(e) => {
                  setTyped(e.target.value);
                  setRefusal(undefined);
                }}
              />
              <Button aria-label="Save the Linear API key" disabled={busy || typed === ""} onClick={save}>
                Save
              </Button>
            </>
          )}
          {canRemove && (
            <Button variant="secondary" aria-label="Remove the Linear API key" disabled={busy} onClick={remove}>
              Remove
            </Button>
          )}
          <p className={result?.error === true ? "status error" : "status"} role="status">
            {result?.text ?? ""}
          </p>
        </>
      )}
      more={
        <>
          <p>
            Save does what {SET} does{canRemove && <>, and Remove what <code>{adminCommand({ id: "linear-key-remove" })}</code> does</>}.
          </p>
          <p>The key is kept only in linear.key, in Klyro's config folder. Klyro does not ask Linear whether it works. A new key counts within seconds.</p>
        </>
      }
    />
  );
}
