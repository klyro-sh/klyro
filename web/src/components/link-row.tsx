import type { AnchorHTMLAttributes } from "react";
import { linkTarget } from "../link-target";
import { classes } from "./classes";

export type LinkRowProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel" | "title" | "children"> & {
  label: string;
  value?: string | undefined;
  /** The address. linkTarget checks it, and an unsafe one makes no link. */
  to: string;
  /** Puts the value under the label at every width, for a narrow list. */
  stacked?: boolean | undefined;
};

/** A row that is one link: a page of this app in this tab, another https site in a new tab. An unsafe address shows as text that says so. */
export function LinkRow({ label, value, to, stacked = false, className, ...rest }: LinkRowProps) {
  const target = linkTarget(to);
  if (target.open === "none") {
    return (
      <div className={classes("k-link-unsafe", stacked && "k-link-row-stacked", className)}>
        <span>{label}</span> <span className="k-link-row-value">{target.reason}</span>
      </div>
    );
  }
  const newTab = target.open === "tab";
  // The caller's attributes come first, so none can replace the checked address or where it opens.
  return (
    <a {...rest} href={target.href} target={newTab ? "_blank" : undefined} rel={newTab ? "noopener noreferrer" : undefined} className={classes("k-link-row", stacked && "k-link-row-stacked", className)}>
      <span className="k-link-row-label">{label}</span>
      {value !== undefined && <> <span className="k-link-row-value">{value}</span></>}
      {newTab && <span className="k-sr-only"> (opens in a new tab)</span>}
    </a>
  );
}
