// The one check of an address the page is about to link to, some of them from GitHub text.

export type RelatedTarget = { readonly open: "app" | "tab"; readonly href: string } | { readonly open: "none"; readonly reason: string };

export const UNSAFE = "link is not safe";

/** Where an address opens: a page of this app in this tab, an https:// one on another origin in a new tab, or nowhere, with why. */
export function linkTarget(href: string): RelatedTarget {
  // Printable ASCII only: browsers drop tabs and newlines, so "/\t/evil" would become "//evil".
  if (!/^[\x21-\x7e]+$/.test(href)) return { open: "none", reason: UNSAFE };
  if (href.startsWith("/")) {
    const second = href.charAt(1);
    // The API is never a page: refuse /api, /api/…, /api?… and /api#… in any case, also after the browser folds . and .. segments.
    if (second !== "/" && second !== "\\" && !isApi(href)) return { open: "app", href };
    return { open: "none", reason: UNSAFE };
  }
  return isOtherSite(href) ? { open: "tab", href } : { open: "none", reason: UNSAFE };
}

/**
 * Whether an address is a full https:// one that leaves this app. Without the slashes, a browser on an https page
 * reads "https:api/x" as a path on the page's own host; a user name can pose as another host ("https://github.com@evil.example/").
 */
function isOtherSite(href: string): boolean {
  if (!/^https:\/\//i.test(href)) return false;
  try {
    const url = new URL(href);
    return url.username === "" && url.password === "" && url.origin !== location.origin;
  } catch {
    return false;
  }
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
