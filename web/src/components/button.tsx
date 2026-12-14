import type { ButtonHTMLAttributes, ReactNode } from "react";

/** Joins class names, skipping the empty ones; a caller's className comes last. */
export function classes(...names: ReadonlyArray<string | false | undefined>): string {
  return names.filter((n): n is string => typeof n === "string" && n !== "").join(" ");
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | undefined;
  size?: "md" | "sm" | undefined;
  /** Disables the button and sets aria-busy while an action runs; the label stays. */
  busy?: boolean | undefined;
};

/** A native button in one of three variants. */
export function Button({ variant = "primary", size = "md", busy = false, type = "button", disabled, className, children, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={busy || disabled === true}
      aria-busy={busy ? "true" : undefined}
      className={classes("k-button", `k-button-${variant}`, size === "sm" && "k-button-sm", className)}
    >
      {children}
    </button>
  );
}

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "aria-pressed" | "children"> & {
  /** The button's accessible name: the icon alone says nothing to a screen reader. */
  label: string;
  /** The icon, hidden from assistive technology. */
  children: ReactNode;
  size?: "md" | "sm" | undefined;
  /** Makes it a toggle button with aria-pressed. */
  pressed?: boolean | undefined;
};

/** A native button that shows only an icon, named by `label`. */
export function IconButton({ label, children, size = "md", pressed, type = "button", className, ...rest }: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      aria-label={label}
      aria-pressed={pressed === undefined ? undefined : pressed}
      className={classes("k-icon-button", size === "sm" && "k-icon-button-sm", className)}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}
