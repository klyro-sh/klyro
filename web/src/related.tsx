// The Related bar: what a ticket card, Needs-you item, session row or shipped item links to, shared by every view that shows one.
import type { RelatedLink } from "../../src/web/shared";
import "./related.css";

export type RelatedTarget = { readonly open: "app" | "tab"; readonly href: string } | { readonly open: "none"; readonly reason: string };

export const UNSAFE = "link is not safe";

/** Where an entry opens: a Klyro route in this tab, an https URL in a new tab, or nowhere, with why. Re-checks the server's href. */
export function relatedTarget(link: RelatedLink): RelatedTarget {
  const href = link.href;
  if (href === undefined) return { open: "none", reason: link.missing ?? "no link" };
  // Printable ASCII only: browsers drop tabs and newlines, so "/\t/evil" would become "//evil".
  if (!/^[\x21-\x7e]+$/.test(href)) return { open: "none", reason: UNSAFE };
  if ((link.kind === "worker-session" || link.kind === "manager-session") && !href.startsWith("/sessions?session=")) return { open: "none", reason: UNSAFE };
  if (href.startsWith("/")) {
    const second = href.charAt(1);
    // The API is never a page: refuse /api, /api/…, /api?… and /api#… in any case, also after the browser folds . and .. segments.
    if (second !== "/" && second !== "\\" && !isApi(href)) return { open: "app", href };
    return { open: "none", reason: UNSAFE };
  }
  try {
    if (new URL(href).protocol === "https:") return { open: "tab", href };
  } catch {
    // Not a URL at all.
  }
  return { open: "none", reason: UNSAFE };
}

/** Whether a "/" href reaches the API: as written, or once the browser resolves its dot segments (/./api, /%2e/api, /x/../api). */
function isApi(href: string): boolean {
  const api = /^\/api(?:[/?#]|$)/i;
  if (api.test(href)) return true;
  try {
    return api.test(new URL(href, "http://klyro.invalid").pathname);
  } catch {
    return true;
  }
}

/** A row of what an item links to. Klyro routes load in this tab (a session's opens its terminal), https links open in a new tab, and a missing or unsafe link shows as text with its reason. */
export function RelatedBar({ links, label, className }: { links: readonly RelatedLink[] | undefined; label: string; className?: string | undefined }) {
  if (links === undefined || links.length === 0) return null;
  return (
    <ul className={className === undefined ? "related-bar" : `related-bar ${className}`} aria-label={label}>
      {links.map((link, i) => {
        const t = relatedTarget(link);
        return (
          <li key={i}>
            {t.open === "none" ? (
              <span className="related-missing" title={t.reason}>
                {link.label}
                <span className="sr-only"> ({t.reason})</span>
              </span>
            ) : t.open === "app" ? (
              <a href={t.href}>{link.label}</a>
            ) : (
              <a href={t.href} target="_blank" rel="noopener noreferrer">
                {link.label}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
