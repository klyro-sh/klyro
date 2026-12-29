import { type MouseEvent, type ReactNode, useState } from "react";
import { commandText, safeText } from "../../../../src/text";
import { Badge, Button } from "../../components";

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

/** The secret store has no value under the name: the command that stores one, to copy. */
export function NoValue({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  const command = commandText(["klyro", "secret", "set", secret]);
  return (
    <p className="small">
      No value is stored under this name. Store it in a terminal: <code>{command}</code>{" "}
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
