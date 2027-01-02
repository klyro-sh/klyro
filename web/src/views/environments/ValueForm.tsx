import { type RefObject, useEffect, useRef, useState } from "react";
import { checkOwnersSecretName, checkSecretValue } from "../../../../src/secret-store/store";
import { safeText } from "../../../../src/text";
import type { EnvironmentsView } from "../../../../src/web/shared-environments";
import { api } from "../../api";
import { Button, TextField } from "../../components";
import { PromptError } from "../../passkey";
import { digestOf, signChange } from "../../signed-config";
import { Refused } from "./Refused";
import { StoreCommand } from "./rows";
import { canStore, environmentsWith, isRefusal, messageOf, PLAIN, viewOf } from "./words";

export interface ValueFormProps {
  /** The environments as the page showed them when the form opened: the page's own poll never changes the form. */
  readonly base: EnvironmentsView;
  /** The name, when a row or a command opened the form; else the owner types it. */
  readonly secret: string | undefined;
  readonly readAgain: () => Promise<EnvironmentsView>;
  /** The value was stored. `open` is false when the form was closed before the answer. */
  readonly onDone: (view: EnvironmentsView, text: string, open: boolean) => void;
  /** An answer that failed after the form was closed. */
  readonly onLate: (text: string) => void;
  readonly onClose: () => void;
}

/** The rule that `check` refuses `text` by, which repeats nothing of it. */
function brokenRule(check: (text: string) => void, text: string): string | undefined {
  try {
    check(text);
    return undefined;
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * Stores a secret's value, or replaces it, with the Mac's passkey over the name, the value's digest and whether it
 * replaces one. The value is in this component's state alone, and is dropped once it is sent. It is no `<form>`, so
 * that no browser offers to save the value.
 */
export function ValueForm({ base, secret, readAgain, onDone, onLate, onClose }: ValueFormProps) {
  const [seen, setSeen] = useState(base);
  const [typedName, setTypedName] = useState("");
  const [value, setValue] = useState("");
  const [wrong, setWrong] = useState<{ readonly name?: string | undefined; readonly value?: string | undefined }>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const open = useRef(false);
  const box: RefObject<HTMLElement | null> = useRef(null);
  useEffect(() => {
    open.current = true;
    box.current?.querySelector("input")?.focus();
    return () => {
      open.current = false;
    };
  }, []);

  const name = secret ?? typedName.trim();
  const replace = seen.stored?.includes(name) === true;
  const ready = canStore(seen);

  const store = async () => {
    const rules = { name: brokenRule(checkOwnersSecretName, name), value: brokenRule(checkSecretValue, value) };
    setWrong(rules);
    setError(undefined);
    if (rules.name !== undefined || rules.value !== undefined) return;
    setBusy(true);
    let assertion: unknown;
    try {
      assertion = await signChange({ kind: "admin", action: { id: "secret-value-set", name, digest: await digestOf(value), replace } }, false);
    } catch (e) {
      if (!open.current) return;
      setError(e instanceof PromptError && e.dismissed ? "The passkey prompt was closed or timed out. Nothing was stored." : `Nothing was stored: ${messageOf(e)}`);
      return setBusy(false);
    }
    // The form was closed while the prompt was open: that is a no.
    if (!open.current) return;
    try {
      const answer = api<Partial<EnvironmentsView> | null>("/api/environments/value", { secret: name, value, replace, assertion });
      // It is on its way, whatever comes of it.
      setValue("");
      onDone(viewOf(await answer), replace ? "The value is replaced." : "The value is stored.", open.current);
    } catch (e) {
      const text = await failed(e);
      if (!open.current) return onLate(text);
      setError(text);
      setBusy(false);
    }
  };

  /** What to say of a request that was sent and failed. After a 409 the form goes on from the environments as they are now. */
  const failed = async (e: unknown): Promise<string> => {
    const refused = isRefusal(e);
    const text = refused ? `Nothing was stored: ${messageOf(e)}` : `It is not clear whether the value was stored (${messageOf(e)}). Storing it again makes sure.`;
    if (refused && e.status !== 409) return text;
    try {
      const now = await readAgain();
      if (refused) setSeen(now);
      return text;
    } catch {
      return `${text} The page could not read the environments again, so what it shows may be old.`;
    }
  };

  const title = replace ? "Replace a value" : "Store a value";
  const users = environmentsWith(seen, name);
  return (
    <section ref={box} className="environments-form" aria-label={title}>
      <h2>{title}</h2>
      {secret === undefined ? (
        <TextField
          {...PLAIN}
          label="Name"
          value={typedName}
          error={wrong.name}
          readOnly={busy}
          onChange={(e) => {
            setTypedName(e.target.value);
            setWrong((now) => ({ ...now, name: undefined }));
          }}
          hint="The name the value is stored under, as the environments use it"
        />
      ) : (
        <>
          <p>
            The value of the secret <strong>{safeText(secret)}</strong>.
          </p>
          {wrong.name !== undefined && <Refused text={wrong.name} />}
        </>
      )}
      {replace && (
        <p className="notice">
          A value is stored under this name already. The value of today is lost, and Klyro cannot give it back.{" "}
          {users.length === 0 ? "No environment uses this secret." : `These environments use this secret: ${users.map(safeText).join(", ")}.`}
        </p>
      )}
      <TextField
        label="Value"
        type="password"
        autoComplete="new-password"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        error={wrong.value}
        readOnly={busy}
        onChange={(e) => {
          setValue(e.target.value);
          setWrong((now) => ({ ...now, value: undefined }));
        }}
        hint="Kept only in the secret store, and never shown again"
      />
      <Refused text={error} />
      {!ready && <StoreCommand name={secret} />}
      <div className="environments-form-actions">
        <Button busy={busy} disabled={!ready || name === "" || value === ""} onClick={() => void store()}>
          {replace ? "Sign and replace" : "Sign and store"}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
