import { type ReactNode, useId } from "react";
import { Button } from "./button";
import { classes } from "./classes";

export interface FactListProps {
  facts: readonly { label: string; value: ReactNode }[];
  className?: string | undefined;
}

/** Short facts, each a label beside its value. No facts renders nothing. */
export function FactList({ facts, className }: FactListProps) {
  if (facts.length === 0) return null;
  return (
    <dl className={classes("k-facts", className)}>
      {facts.map(({ label, value }, i) => (
        <div key={i} className="k-fact">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface BannerProps {
  title: string;
  /** One sentence. */
  children: string;
  /** One Button. */
  action?: ReactNode;
  level?: 2 | 3 | undefined;
  className?: string | undefined;
}

/** Something broken that a page shows on load. Not a live region: ErrorState is the one for an action that failed. */
export function Banner({ title, children, action, level = 2, className }: BannerProps) {
  const headingId = useId();
  const Heading = level === 3 ? "h3" : "h2";
  return (
    <section className={classes("k-banner", className)} aria-labelledby={headingId}>
      <div className="k-banner-text">
        <Heading id={headingId}>{title}</Heading>
        <p>{children}</p>
      </div>
      {action}
    </section>
  );
}

export interface SaveBarProps {
  /** What changes, such as "Workers at once: 8 to 9". */
  change: string;
  /** The CLI command that makes the same change. */
  command: string;
  onUndo: () => void;
  onSave: () => void;
  /** While the save runs: Save is busy and Undo disabled. */
  busy?: boolean | undefined;
  className?: string | undefined;
}

/** An unsaved change with its command, Undo and Save. It asks and signs nothing, and the page places it. */
export function SaveBar({ change, command, onUndo, onSave, busy = false, className }: SaveBarProps) {
  return (
    <div className={classes("k-save-bar", className)}>
      <div className="k-save-text" role="status">
        <p>{change}</p>
        <p>
          <code>{command}</code>
        </p>
      </div>
      <div className="k-save-actions">
        <Button variant="secondary" disabled={busy} onClick={() => onUndo()}>
          Undo
        </Button>
        <Button busy={busy} onClick={() => onSave()}>
          Save
        </Button>
      </div>
    </div>
  );
}
