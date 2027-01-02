import { type MouseEvent, type ReactNode, useState } from "react";
import { PUSH_PREFIX } from "../../../../src/secret-store/store";
import { commandText, safeText } from "../../../../src/text";
import { Badge, Button } from "../../components";
import { visibleLine } from "../../visible-text";

export type Act = (event: MouseEvent<HTMLElement>) => void;

export function Warning({ why }: { why: string | undefined }) {
  if (why === undefined) return null;
  return (
    <p className="environments-why">
      <Badge tone="warn">Does not count</Badge> {safeText(why)}
    </p>
  );
}

/** A text button whose name says what it is about: the page has many of each. */
export function RowButton({ label, about, disabled, onClick }: { label: string; about: string; disabled?: boolean; onClick: Act }) {
  return (
    <Button variant="text" aria-label={safeText(`${label}: ${about}`)} disabled={disabled} onClick={onClick}>
      {label}
    </Button>
  );
}

export function Row({ children, actions }: { children: ReactNode; actions: ReactNode }) {
  return (
    <li className="environments-row">
      <div className="environments-body">{children}</div>
      <div className="environments-actions">{actions}</div>
    </li>
  );
}

/** The command that stores a value in a terminal, to copy once it names the secret. */
export function StoreCommand({ name }: { name?: string | undefined }) {
  const [copied, setCopied] = useState(false);
  if (name === undefined) {
    return (
      <p className="small">
        Store a value in a terminal: <code>{"klyro secret set <name>"}</code>
      </p>
    );
  }
  const command = commandText(["klyro", "secret", "set", name]);
  return (
    <p className="small">
      Store it in a terminal: <code>{command}</code>{" "}
      {typeof navigator !== "undefined" && navigator.clipboard !== undefined && (
        <Button
          variant="text"
          aria-label={`${copied ? "Copied" : "Copy"}: ${command}`}
          onClick={() =>
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      )}
    </p>
  );
}

/** What opens the form that stores a secret's value, or replaces it. */
export type OnValue = (event: MouseEvent<HTMLElement>, secret: string) => void;

/** Opens that form for one secret. One of Klyro's own names has no button: its value is not stored here. */
export function ValueButton({ secret, about, stored, off, onValue }: { secret: string; about: string; stored: boolean; off: boolean; onValue: OnValue }) {
  if (secret.startsWith(PUSH_PREFIX)) return null;
  return <RowButton label={stored ? "Replace the value" : "Store a value"} about={about} disabled={off} onClick={(e) => onValue(e, secret)} />;
}

/** The secret store has no value under the name: the button that stores one, and the command while the page cannot. */
export function NoValue({ secret, about, off, onValue }: { secret: string; about: string; off: boolean; onValue: OnValue }) {
  return (
    <>
      <p className="small">
        No value is stored under {visibleLine(secret)}. <ValueButton secret={secret} about={about} stored={false} off={off} onValue={onValue} />
      </p>
      {(off || secret.startsWith(PUSH_PREFIX)) && <StoreCommand name={secret} />}
    </>
  );
}
