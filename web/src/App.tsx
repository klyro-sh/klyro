import { type MouseEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import logoDark from "../../docs/assets/logo-dark.png";
import logo from "../../docs/assets/logo.png";
import { movedPage } from "../../src/web/pages";
import type { DecisionsResponse } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { api } from "./api";
import { type Away, AwayProvider, useAway } from "./away";
import { ErrorState, LoadingState } from "./components";
import { IdentityProvider, needsSignIn, useIdentity } from "./identity";
import { liveState, onLiveState } from "./live";
import { appliedTheme, onThemeChange } from "./theme";
import { Decisions } from "./views/Decisions";
import { Design } from "./views/Design";
import { Memory } from "./views/Memory";
import { More } from "./views/More";
import { Now } from "./views/Now";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";
import { SignIn } from "./views/SignIn";
import { System, type SystemTab } from "./views/System";
import { SessionsWorkspace } from "./views/terminal/SessionsWorkspace";

export const VIEWS = [
  { path: "/board", label: "Now" },
  { path: "/inbox", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
  { path: "/shipped", label: "Shipped" },
  { path: "/settings", label: "Settings" },
  { path: "/system?tab=updates", label: "Updates" },
  { path: "/system?tab=health", label: "Health" },
  { path: "/system?tab=improve", label: "Improve" },
  { path: "/memory", label: "Memory" },
] as const;
/** The page an address with no view of its own opens, and the logo's link. */
const HOME = "/inbox";

/** What the Tailscale page's header links to with `remote.full` off. MORE is served there too, with no link in the header. */
export const REMOTE_VIEWS = [
  { path: "/inbox", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
] as const;
/** A view the address reaches that the header does not link to: the design tokens reference. */
const DESIGN = { path: "/design", label: "Design" } as const;
/** The page for what a phone's bar has no room for, served everywhere; the header does not link to it. */
const MORE = { path: "/more", label: "More" } as const;
type ViewPath = (typeof VIEWS)[number]["path"] | (typeof REMOTE_VIEWS)[number]["path"] | typeof DESIGN.path | typeof MORE.path;

/** The page is remote when it is not reached as this machine's loopback. */
export function isRemote(hostname: string): boolean {
  return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]";
}

/** The page's address as the views are chosen from it: its path and query. */
const here = () => location.pathname + location.search;

/**
 * The view an address (a path and its query) shows. It goes through `movedPage` first: an old address that an earlier
 * version of the app left in the browser's history comes back without a request, so no server redirects it.
 * /system shows the view its `tab` names, or Health. Over Tailscale every view shows only with `remote.full` on; REMOTE_VIEWS and MORE always do.
 */
export function viewFor(address: string, remote = false, full = false): ViewPath {
  const [typedPath, typedQuery] = splitQuery(address);
  const [path, query] = splitQuery(movedPage(typedPath, typedQuery) ?? address);
  const page = path === "/system" ? systemView(query) : path;
  if (page === MORE.path) return MORE.path;
  if (page === DESIGN.path && (!remote || full)) return DESIGN.path;
  const views: ReadonlyArray<{ path: ViewPath }> = remote && !full ? REMOTE_VIEWS : VIEWS;
  return views.find((v) => v.path === page)?.path ?? HOME;
}

/** An address as its path and its query, the query with its "?" or "". */
function splitQuery(address: string): [path: string, query: string] {
  const at = address.indexOf("?");
  return at === -1 ? [address, ""] : [address.slice(0, at), address.slice(at)];
}

function systemView(query: string): ViewPath {
  const wanted = `/system?tab=${new URLSearchParams(query).get("tab") ?? ""}`;
  return VIEWS.find((v) => v.path === wanted)?.path ?? "/system?tab=health";
}

/** The tab of the System page a view is, or undefined for a view of another page. */
function systemTab(path: ViewPath): SystemTab | undefined {
  switch (path) {
    case "/system?tab=health":
      return "health";
    case "/system?tab=updates":
      return "updates";
    case "/system?tab=improve":
      return "improve";
    default:
      return undefined;
  }
}

/** The whole address, to compare with a link's: /system with no `tab`, or an unknown one, reads as its Health tab. */
function fullAddress(): string {
  let query = location.search;
  if (location.pathname === "/system") {
    const params = new URLSearchParams(query);
    if (systemView(query) !== `/system?tab=${params.get("tab")}`) params.set("tab", "health");
    query = `?${params}`;
  }
  return location.pathname + query + location.hash;
}

export function App({ remote = isRemote(location.hostname) }: { remote?: boolean }) {
  return (
    <IdentityProvider remote={remote}>
      <Page remote={remote} />
    </IdentityProvider>
  );
}

function Page({ remote }: { remote: boolean }) {
  const { settled, view: identity, leaving, ask } = useIdentity();
  const signIn = needsSignIn(identity);
  const shows = settled && !signIn && leaving === undefined;
  // The sign-in screen takes the focus only when it replaces a view, not on a page load.
  const shown = useRef(false);
  useEffect(() => {
    if (shows) shown.current = true;
  }, [shows]);
  // Over Tailscale, whether `remote.full` is on comes from the server, read once; the localhost page never asks.
  const [full, setFull] = useState(false);
  const [known, setKnown] = useState(!remote);
  const views: ReadonlyArray<{ path: ViewPath; label: string }> = remote && !full ? REMOTE_VIEWS : VIEWS;
  // The address is state and the view is derived from it on each render, so a back or forward press that lands
  // before React re-subscribes after `full` changes still opens the right view (a listener never holds a stale `full`).
  const [address, setAddress] = useState(here);
  const path = viewFor(address, remote, full);
  const tab = systemTab(path);

  useEffect(() => {
    if (!remote) return;
    let live = true;
    api<DecisionsResponse>("/api/decisions")
      .then((data) => data.full === true, () => false)
      .then((on) => {
        if (!live) return;
        setFull(on);
        setAddress(here());
        setKnown(true);
      });
    return () => {
      live = false;
    };
  }, [remote]);

  useEffect(() => {
    const onPop = () => setAddress(here());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const label = [...views, DESIGN, MORE].find((v) => v.path === path)?.label ?? "";
    document.title = `${settled && !shows ? "Sign in" : label} · Klyro`;
  }, [path, views, settled, shows]);

  const openPlace = (to: ViewPath) => {
    history.pushState(null, "", to);
    setAddress(to);
  };
  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    // Only /sessions is served with the policy its terminal needs, on a page load: load it, and leave it, as a page.
    // Over Tailscale that holds with remote.full on; with it off, /sessions shows no terminal.
    if ((!remote || full) && (to === "/sessions" || path === "/sessions")) return;
    event.preventDefault();
    if (to !== path) return openPlace(to);
    // The place that is open: back to its own address, which a view that follows the address hears as a popstate, or to its top.
    if (fullAddress() !== to) {
      history.pushState(null, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    } else scrollTo(0, 0);
  };

  const brand = (
    <a className="brand" href={HOME} onClick={(e) => go(e, HOME)}>
      <Logo />
    </a>
  );
  // Nothing of the owner's is mounted here: no view, chip, dialog, event stream or terminal.
  if (!shows) {
    return (
      <div className="shell">
        <header className="top">{brand}</header>
        <main>
          {leaving !== undefined ? (
            leaving.error === undefined ? (
              <LoadingState label="Signing out…" />
            ) : (
              <ErrorState title="Signed out, but the page could not be loaded" message={leaving.error} onRetry={ask} />
            )
          ) : (
            signIn && <SignIn takeFocus={shown.current} />
          )}
        </main>
      </div>
    );
  }

  return (
    <ActionHost remote={remote} full={full}>
      <AwayProvider>
        <div className="shell">
          <header className="top">
            {brand}
            <nav aria-label="Views">
              {views.map((v) => (
                <a key={v.path} href={v.path} aria-current={v.path === path ? "page" : undefined} onClick={(e) => go(e, v.path)}>
                  {v.label}
                </a>
              ))}
            </nav>
            <AwayChip />
            <LiveIndicator />
          </header>
          <main>
            {known && path === "/board" && <Now />}
            {known && path === "/inbox" && <Decisions />}
            {known && path === "/shipped" && <Shipped />}
            {known && path === "/settings" && <Settings />}
            {known && path === "/sessions" && <SessionsWorkspace remote={remote && !full} />}
            {known && tab !== undefined && <System tab={tab} onTab={(next) => openPlace(`/system?tab=${next}`)} />}
            {known && path === "/memory" && <Memory />}
            {known && path === "/design" && <Design />}
            {known && path === "/more" && <More go={go} />}
          </main>
        </div>
      </AwayProvider>
    </ActionHost>
  );
}

/** The header logo: the light mark on a dark theme, by the Appearance setting or, on System, by the OS. */
function Logo() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  return <img src={theme === "dark" ? logoDark : logo} alt="Klyro" width={94} height={30} />;
}

/** Whether the page is following the server's event stream; while it is not, every view polls. */
function LiveIndicator() {
  const state = useSyncExternalStore(onLiveState, liveState);
  const label = state === "live" ? "Live" : state === "reconnecting" ? "Reconnecting…" : "Connecting…";
  const title =
    state === "live" ? "Every view updates as things change." : "The live stream is not open; every view reads again on a timer until it is back.";
  return (
    <span className={`live live-${state}`} role="status" title={title}>
      <span className="live-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** Away mode in the header: on or off, why, the away hours, and a button to switch the owner's flag. */
function AwayChip() {
  const away = useAway();
  if (away === undefined) return null;
  return (
    <span className={`away-chip${away.state === "off" ? "" : " away-on"}`}>
      <span title={away.hours}>{AWAY_CHIP[away.state]}</span>
      <span className="sr-only">{away.hours}</span>
      <button type="button" className="secondary small-button" onClick={away.press}>
        {away.label}
      </button>
    </span>
  );
}
const AWAY_CHIP: Record<Away["state"], string> = { off: "Away off", on: "Away on", hours: "Away (away hours)" };
