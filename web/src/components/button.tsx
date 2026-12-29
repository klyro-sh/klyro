import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { linkTarget } from "../link-target";
import { classes } from "./classes";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement> | undefined;
  variant?: "primary" | "secondary" | "danger" | "text" | "text-danger" | undefined;
  size?: "md" | "sm" | undefined;
  /** Disables the button and sets aria-busy while an action runs; the label stays. */
  busy?: boolean | undefined;
};

/** A native button in one of five variants. */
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

export type LinkButtonProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel"> & {
  /** The address. linkTarget checks it, and an unsafe one shows nothing. */
  to: string;
  size?: "md" | "sm" | undefined;
};

/** A link that looks like a secondary Button: a page of this app in this tab, another https site in a new tab, which an arrow and its name say. */
export function LinkButton({ to, size = "md", className, children, ...rest }: LinkButtonProps) {
  const target = linkTarget(to);
  if (target.open === "none") return null;
  const newTab = target.open === "tab";
  // The caller's attributes come first, so none can replace the checked address or where it opens.
  return (
    <a
      {...rest}
      href={target.href}
      target={newTab ? "_blank" : undefined}
      rel={newTab ? "noopener noreferrer" : undefined}
      className={classes("k-button", "k-button-secondary", "k-link-button", size === "sm" && "k-button-sm", className)}
    >
      {children}
      {newTab && (
        <>
          <svg className="k-link-button-arrow" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d="M2 8 8 2M3.5 2H8v4.5" />
          </svg>
          <span className="k-sr-only"> (opens in a new tab)</span>
        </>
      )}
    </a>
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
      aria-pressed={pressed}
      className={classes("k-icon-button", size === "sm" && "k-icon-button-sm", className)}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}
