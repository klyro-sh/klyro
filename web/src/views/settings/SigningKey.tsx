import { type FormEvent, useEffect, useRef, useState } from "react";
import { type ClientRow, type DeviceAction, keyFingerprint, type SigningKeyRow } from "../../../../src/web/shared-admin";
import { keyLabelProblem } from "../../../../src/web/shared-key-label";
import { ago, ApiError } from "../../api";
import { Badge, Button, Dialog, ErrorState, TextField } from "../../components";
import { ActionRow } from "./ActionRow";
import { keyKindText } from "./key-kind";

export type KeyAction = Extract<DeviceAction, { id: "device-key-add" }>;

/** What starts the line the app shows: its format, and the version of it. */
const LINE_START = "klyro-key-1";
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The bytes of base64url text without padding; undefined unless it is their one spelling, as the server has it. */
function decoded(text: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const again = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return again === text ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : undefined;
  } catch {
    return undefined;
  }
}

/** The key and proof of the line the app shows, or what is wrong with it for this client. */
export function readKeyLine(line: string, client: string): { readonly publicKey: string; readonly proof: string } | { readonly problem: string } {
  const [start, id, publicKey = "", proof = "", ...more] = line.trim().split(".");
  if (start !== LINE_START || id === undefined || more.length > 0 || !BASE64URL.test(publicKey) || !BASE64URL.test(proof)) return { problem: "This is not the line the app shows. Copy the whole line again." };
  if (id !== client) return { problem: "This line is for another client. Copy the line from the app that signed in as this one." };
  if (decoded(publicKey) === undefined) return { problem: "The key in this line cannot be read. Copy the whole line again." };
  return { publicKey, proof };
}

/** The fingerprint of a public key, worked out from the text the action sends; undefined where the browser cannot. */
async function fingerprintOf(publicKey: string): Promise<string | undefined> {
  const bytes = decoded(publicKey);
  if (bytes === undefined || globalThis.crypto?.subtle === undefined) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return keyFingerprint([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

/** Klyro's own refusal and its 500 both say that nothing was registered, and so does an error before the request; a lost answer leaves it open. */
export function registerFailure(e: unknown, sent: boolean): { readonly title: string; readonly text: string } {
  const text = (e as Error).message;
  if (!sent || (e instanceof ApiError && e.fromKlyro)) return { title: "Nothing was registered", text };
  return { title: "This may not have been done", text: `${text}. The list on this page shows what Klyro has now.` };
}

/** What a client's row says of its key. */
export function KeyOfClient({ signingKey }: { signingKey: SigningKeyRow }) {
  return (
    <>
      Signing key: <bdi>{signingKey.label}</bdi> · <code>{keyFingerprint(signingKey.id)}</code> · {keyKindText(signingKey)} · registered {ago(signingKey.registeredAt)}
    </>
  );
}

/** A key whose client is gone: it signs nothing, and only a terminal removes it. */
export function LoneKey({ signingKey }: { signingKey: SigningKeyRow }) {
  const command = `klyro remote keys remove ${signingKey.id}`;
  const about = `${signingKey.label} (${signingKey.id.slice(0, 8)})`;
  return (
    <ActionRow
      name={
        <>
          <bdi>{signingKey.label}</bdi> <Badge>Signing key</Badge>
        </>
      }
      about={about}
      sentence={
        <>
          Its client is not approved any more, so it signs nothing · <code>{keyFingerprint(signingKey.id)}</code> · {keyKindText(signingKey)} · registered {ago(signingKey.registeredAt)}
        </>
      }
      under={(describedBy) => (
        <span className="pending signing-key-command">
          <span>To remove it, run in a terminal on Klyro's machine:</span>
          <code>{command}</code>
          <Button variant="secondary" aria-label={`Copy the command that removes ${about}`} aria-describedby={describedBy} onClick={() => void navigator.clipboard?.writeText(command)}>
            Copy
          </Button>
        </span>
      )}
    />
  );
}

/** The fingerprint while the browser works it out, then it, or that it cannot be shown. */
type Fingerprint = { readonly state: "working" } | { readonly state: "shown"; readonly text: string } | { readonly state: "none" };

export interface RegisterKeyProps {
  readonly client: ClientRow;
  /** The client's name as the page shows it. */
  readonly name: string;
  readonly onClose: () => void;
  /** Signs and sends exactly this action. It answers what went wrong, or undefined once the key is registered. */
  readonly onRegister: (action: KeyAction) => Promise<{ readonly title: string; readonly text: string } | undefined>;
}

/**
 * The dialog that registers the app's signing key: first the line the app
 * shows and a label, then the comparison of the fingerprint with the phone's
 * own screen. The action is made once, on the way to the comparison, so what
 * the owner compared is what is signed and sent.
 */
export function RegisterKey({ client, name, onClose, onRegister }: RegisterKeyProps) {
  const [line, setLine] = useState("");
  const [label, setLabel] = useState("");
  const [problems, setProblems] = useState<{ readonly line?: string; readonly label?: string }>({});
  const [action, setAction] = useState<KeyAction>();
  const [fingerprint, setFingerprint] = useState<Fingerprint>({ state: "working" });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ readonly title: string; readonly text: string }>();
  const comparison = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (action === undefined) return;
    // The fields are gone, and the focus with them.
    comparison.current?.focus();
    let current = true;
    const show = (next: Fingerprint) => {
      if (current) setFingerprint(next);
    };
    void fingerprintOf(action.publicKey).then(
      (text) => show(text === undefined ? { state: "none" } : { state: "shown", text }),
      () => show({ state: "none" }),
    );
    return () => {
      current = false;
    };
  }, [action]);

  const compare = (e: FormEvent) => {
    e.preventDefault();
    const read = readKeyLine(line, client.id);
    const trimmed = label.trim();
    const wrong = keyLabelProblem(trimmed);
    if ("problem" in read || wrong !== undefined) {
      setProblems({ ...("problem" in read ? { line: read.problem } : {}), ...(wrong !== undefined ? { label: `Give the phone another label: ${wrong}.` } : {}) });
      return;
    }
    setProblems({});
    setFailed(undefined);
    setFingerprint({ state: "working" });
    setAction({ id: "device-key-add", client: client.id, publicKey: read.publicKey, proof: read.proof, label: trimmed });
  };

  const back = () => {
    setAction(undefined);
    setFingerprint({ state: "working" });
    setFailed(undefined);
  };

  const register = async () => {
    if (action === undefined) return;
    setBusy(true);
    setFailed(undefined);
    const failure = await onRegister(action);
    // Registered, the page has closed the dialog.
    if (failure === undefined) return;
    setFailed(failure);
    setBusy(false);
  };

  // While the prompt or the request runs, a close could not stop it any more.
  const close = () => {
    if (!busy) onClose();
  };

  const form = "signing-key-form";
  return (
    <Dialog
      open
      title={`Register a signing key for ${name}?`}
      onClose={close}
      className="devices-question"
      actions={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          {action === undefined ? (
            <Button key="continue" variant="primary" type="submit" form={form}>
              Continue
            </Button>
          ) : (
            <>
              <Button variant="secondary" disabled={busy} onClick={back}>
                Back
              </Button>
              <Button key="register" variant="primary" disabled={busy || fingerprint.state !== "shown"} onClick={() => void register()}>
                The same: register it
              </Button>
            </>
          )}
        </>
      }
    >
      {action === undefined ? (
        <form id={form} onSubmit={compare} noValidate>
          <p>The app shows one line to copy. Paste it here, only from your own phone.</p>
          <TextField multiline rows={4} label="The line the app shows" value={line} error={problems.line} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(e) => setLine(e.target.value)} />
          <TextField label="What you call this phone" value={label} error={problems.label} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
        </form>
      ) : (
        <>
          <p ref={comparison} tabIndex={-1}>
            Compare every group with the fingerprint the app shows on the phone's own screen, not with the text you copied. Go on only if all of them are the same and the line is from your own phone.
          </p>
          <p role="status">
            {fingerprint.state === "shown" ? (
              <>
                Fingerprint: <code>{fingerprint.text}</code>
              </>
            ) : fingerprint.state === "working" ? (
              "Working out the fingerprint…"
            ) : (
              "This browser cannot show the fingerprint, so the key cannot be registered here. Open this page at its localhost address in a current browser."
            )}
          </p>
          <p>
            Label: <bdi>{action.label}</bdi>
          </p>
          <p>
            Client: <bdi>{name}</bdi>. The client chose this name. Klyro did not check it.
          </p>
          <p>Your passkey signs this. The key signs your answers in the app, and it ends when you revoke the client.</p>
        </>
      )}
      {failed !== undefined && <ErrorState title={failed.title} message={failed.text} />}
    </Dialog>
  );
}
