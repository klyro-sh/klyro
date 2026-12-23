// The Related bar: what a ticket card, Needs-you item, session row or shipped item links to, shared by every view that shows one.
import type { RelatedLink } from "../../src/web/shared";
import { linkTarget, type RelatedTarget, UNSAFE } from "./link-target";
import { useTrackNames } from "./track-names";
import "./related.css";

/** Where an entry opens: a Klyro route in this tab, an https URL in a new tab, or nowhere, with why. Re-checks the server's href. */
export function relatedTarget(link: RelatedLink): RelatedTarget {
  const href = link.href;
  if (href === undefined) return { open: "none", reason: link.missing ?? "no link" };
  if ((link.kind === "worker-session" || link.kind === "manager-session") && !href.startsWith("/sessions?session=")) return { open: "none", reason: UNSAFE };
  return linkTarget(href);
}

/** A row of what an item links to. Klyro routes load in this tab (a session's opens its terminal), https links open in a new tab, and a missing or unsafe link shows as muted text with its reason, on screen and in its title. A linked track shows its short name, with the ref in the title. */
export function RelatedBar({ links, label, className }: { links: readonly RelatedLink[] | undefined; label: string; className?: string | undefined }) {
  const names = useTrackNames();
  if (links === undefined || links.length === 0) return null;
  return (
    <ul className={className === undefined ? "related-bar" : `related-bar ${className}`} aria-label={label}>
      {links.map((link, i) => {
        const t = relatedTarget(link);
        const track = link.kind === "track" ? names.get(link.label) : undefined;
        const text = track?.name ?? link.label;
        const title = track === undefined ? undefined : link.label;
        return (
          <li key={i}>
            {t.open === "none" ? (
              <span className="related-missing" title={t.reason}>
                {link.label} ({t.reason})
              </span>
            ) : t.open === "app" ? (
              <a href={t.href} title={title}>
                {text}
              </a>
            ) : (
              <a href={t.href} title={title} target="_blank" rel="noopener noreferrer">
                {text}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
