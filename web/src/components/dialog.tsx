import { type ReactNode, useEffect, useId, useRef } from "react";
import { classes } from "./classes";

export type DialogProps = {
  open: boolean;
  /** The dialog's heading and accessible name. */
  title: string;
  /** Called on Escape and on the browser's cancel; the caller sets `open` to false. */
  onClose(): void;
  children: ReactNode;
  /** The buttons at the bottom; they close the dialog, as it has no close button of its own. */
  actions?: ReactNode;
  className?: string | undefined;
};

/** A modal native dialog, open while `open` is true. */
export function Dialog({ open, ...rest }: DialogProps) {
  if (!open) return null;
  return <OpenDialog {...rest} />;
}

function OpenDialog({ title, onClose, children, actions, className }: Omit<DialogProps, "open">) {
  const id = useId();
  // A modal <dialog>: the browser keeps focus inside it, and Escape cancels it.
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if (dialog !== null) {
      if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
      else dialog.setAttribute("open", "");
      // A field before a button: a NumberField starts with its minus button.
      const first = dialog.querySelector<HTMLElement>("input, textarea, .k-select") ?? dialog.querySelector<HTMLElement>("button");
      first?.focus();
    }
    return () => before?.focus();
  }, []);

  return (
    <dialog
      ref={ref}
      className={classes("k-dialog", className)}
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <h2 id={`${id}-title`} className="k-dialog-title">
        {title}
      </h2>
      <div className="k-dialog-body">{children}</div>
      {actions !== undefined && <div className="k-dialog-actions">{actions}</div>}
    </dialog>
  );
}
