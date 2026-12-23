import { type MouseEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import logoDark from "../../docs/assets/logo-dark.png";
import logo from "../../docs/assets/logo.png";
import type { DecisionsResponse } from "../../src/web/shared";
import type { AwayView } from "../../src/web/shared-actions";
import { ActionHost, useActions } from "./action-dialog";
import { api } from "./api";
import { ErrorState, LoadingState } from "./components";
import { IdentityProvider, needsSignIn, useIdentity } from "./identity";
import { liveState, onLiveState } from "./live";
import { appliedTheme, onThemeChange } from "./theme";
import { usePoll } from "./usePoll";
import { Decisions } from "./views/Decisions";
import { Design } from "./views/Design";
import { Health } from "./views/Health";
import { Improve } from "./views/Improve";
import { Memory } from "./views/Memory";
import { Now } from "./views/Now";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";
import { SignIn } from "./views/SignIn";
import { Updates } from "./views/Updates";
import { SessionsWorkspace } from "./views/terminal/SessionsWorkspace";

export const VIEWS = [
  { path: "/now", label: "Now" },
  { path: "/decisions", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
  { path: "/shipped", label: "Shipped" },
  { path: "/settings", label: "Settings" },
  { path: "/updates", label: "Updates" },
  { path: "/health", label: "Health" },
  { path: "/improve", label: "Improve" },
  { path: "/memory", label: "Memory" },
] as const;

/** What the Tailscale page shows with `remote.full` off: only the inbox and the session list are served. */
export const REMOTE_VIEWS = [
  { path: "/decisions", label: "Decisions" },
  { path: "/sessions", label: "Sessions" },
] as const;
/** A view the address reaches that the header does not link to: the design tokens reference. */
const DESIGN = { path: "/design", label: "Design" } as const;
type ViewPath = (typeof VIEWS)[number]["path"] | (typeof REMOTE_VIEWS)[number]["path"] | typeof DESIGN.path;

/** The page is remote when it is not reached as this machine's loopback. */
export function isRemote(hostname: string): boolean {
  return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]";
}

/**
 * The view a path shows. "/inbox" is the address sessions and older messages give for the decisions view.
 * Over Tailscale every view shows only with `remote.full` on; the fallback matches the server's "/" redirect.
 */
export function viewFor(pathname: string, remote = false, full = false): ViewPath {
  if (pathname === "/inbox") return "/decisions";
  if (pathname === DESIGN.path && (!remote || full)) return DESIGN.path;
  const views: ReadonlyArray<{ path: ViewPath }> = remote && !full ? REMOTE_VIEWS : VIEWS;
  return views.find((v) => v.path === pathname)?.path ?? (remote ? "/decisions" : "/now");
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
  const home = viewFor("/", remote, full);
  // The address is state and the view is derived from it on each render, so a back or forward press that lands
  // before React re-subscribes after `full` changes still opens the right view (a listener never holds a stale `full`).
  const [address, setAddress] = useState(() => location.pathname);
  const path = viewFor(address, remote, full);

  useEffect(() => {
    if (!remote) return;
    let live = true;
    api<DecisionsResponse>("/api/decisions")
      .then((data) => data.full === true, () => false)
      .then((on) => {
        if (!live) return;
        setFull(on);
        setAddress(location.pathname);
        setKnown(true);
      });
    return () => {
      live = false;
    };
  }, [remote]);

  useEffect(() => {
    const onPop = () => setAddress(location.pathname);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const label = path === DESIGN.path ? DESIGN.label : (views.find((v) => v.path === path)?.label ?? "");
    document.title = `${settled && !shows ? "Sign in" : label} · Klyro`;
  }, [path, views, settled, shows]);

  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    // Only /sessions is served with the policy its terminal needs, on a page load: load it, and leave it, as a page.
    // Over Tailscale that holds with remote.full on; with it off, /sessions shows no terminal.
    if ((!remote || full) && (to === "/sessions" || path === "/sessions")) return;
    event.preventDefault();
    if (to !== path) history.pushState(null, "", to);
    setAddress(to);
  };

  const brand = (
    <a className="brand" href={home} onClick={(e) => go(e, home)}>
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
          {known && path === "/now" && <Now />}
          {known && path === "/decisions" && <Decisions />}
          {known && path === "/shipped" && <Shipped />}
          {known && path === "/settings" && <Settings />}
          {known && path === "/updates" && <Updates />}
          {known && path === "/sessions" && <SessionsWorkspace remote={remote && !full} />}
          {known && path === "/health" && <Health />}
          {known && path === "/improve" && <Improve />}
          {known && path === "/memory" && <Memory />}
          {known && path === "/design" && <Design />}
        </main>
      </div>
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
  const { ask } = useActions();
  // Away mode also turns on by the clock, which no stream event reports: keep polling.
  const polled = usePoll(() => api<AwayView>("/api/away"), 60_000, { on: ["away", "config"], always: true });
  const view = polled.data;
  // A server without the away routes shows no chip.
  if (view === undefined) return null;
  const hours = view.hours !== null ? `away hours ${view.hours.start}–${view.hours.end} ${view.timeZone}` : "no away hours";
  const state = !view.away ? "Away off" : view.why === "hours" ? "Away (away hours)" : "Away on";
  const on = !(view.away && view.why === "flag");
  // Away already, by the clock: the owner's flag keeps it on once the hours end.
  const keep = view.away && view.why === "hours";
  const label = keep ? "Keep on" : on ? "Turn on" : "Turn off";
  return (
    <span className={`away-chip${view.away ? " away-on" : ""}`}>
      <span title={hours}>{state}</span>
      <span className="sr-only">{hours}</span>
      <button
        type="button"
        className="secondary small-button"
        onClick={() =>
          ask({
            title: keep ? "Keep away mode on after the away hours?" : on ? "Turn away mode on?" : "Turn away mode off?",
            text: keep
              ? "It is on now because of your away hours. This keeps it on after they end, until you type in a session or turn it off."
              : on
                ? "Sessions are told you are away, decide what they can and leave the rest in the decision inbox, until you type in a session or turn it off."
                : "Inside your away hours it still turns on after 30 minutes without a prompt from you.",
            build: () => ({ kind: "away", on }),
            runLabel: label,
          })
        }
      >
        {label}
      </button>
    </span>
  );
}
