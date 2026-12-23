import { type MouseEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import logoDark from "../../docs/assets/logo-dark.png";
import logo from "../../docs/assets/logo.png";
import { movedPage } from "../../src/web/pages";
import type { DecisionsResponse } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { ApiError, api } from "./api";
import { AwayProvider } from "./away";
import { ErrorState, LoadingState } from "./components";
import { CountsProvider, useCounts } from "./counts";
import { type Identity, IdentityProvider, isSignedIn, needsSignIn, useIdentity } from "./identity";
import { Navigation } from "./Navigation";
import { PLACES, type PlacePath, REMOTE_PLACES, tabTitle, TITLES, type ViewPath } from "./places";
import { appliedTheme, onThemeChange } from "./theme";
import { Decisions } from "./views/Decisions";
import { Design } from "./views/Design";
import { Memory } from "./views/Memory";
import { More } from "./views/More";
import { Now } from "./views/Now";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";
import { NO_ANSWER, SignIn } from "./views/SignIn";
import { System, type SystemTab } from "./views/System";
import { SessionsWorkspace } from "./views/terminal/SessionsWorkspace";

/** The page an address with no view of its own opens, and the logo's link. */
const HOME = "/inbox";

const isView = (path: string): path is ViewPath => Object.hasOwn(TITLES, path);

/** A 401 for the page's first read, while `/api/identity` asks for no sign-in or cannot be read. */
const REFUSED = "Klyro refused the request, and it is not clear that a sign-in is needed. Check this device's connection, and that klyro inbox serve runs on Klyro's machine, then try again.";

/** The page is remote when it is not reached as this machine's loopback. */
export function isRemote(hostname: string): boolean {
  return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]";
}

/** The page's address as the views are chosen from it: its path and query. */
const here = () => location.pathname + location.search;

/**
 * The view an address (a path and its query) shows. It goes through `movedPage` first: an old address that an earlier
 * version of the app left in the browser's history comes back without a request, so no server redirects it.
 * /system shows the view its `tab` names, or Health. Over Tailscale every view shows only with `remote.full` on; REMOTE_PLACES always do.
 */
export function viewFor(address: string, remote = false, full = false): ViewPath {
  const [typedPath, typedQuery] = splitQuery(address);
  const [path, query] = splitQuery(movedPage(typedPath, typedQuery) ?? address);
  const page = path === "/system" ? systemView(query) : path;
  if (!isView(page)) return HOME;
  return !remote || full || REMOTE_PLACES.some((p) => p.path === page) ? page : HOME;
}

/** An address as its path and its query, the query with its "?" or "". */
function splitQuery(address: string): [path: string, query: string] {
  const at = address.indexOf("?");
  return at === -1 ? [address, ""] : [address.slice(0, at), address.slice(at)];
}

function systemView(query: string): ViewPath {
  const wanted = `/system?tab=${new URLSearchParams(query).get("tab") ?? ""}`;
  return isView(wanted) ? wanted : "/system?tab=health";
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

/** The place a view belongs to, as the navigation links to it: System for each of its tabs, and none for /design. */
function placeOf(path: ViewPath): PlacePath | undefined {
  if (path === "/design") return undefined;
  return systemTab(path) === undefined ? PLACES.find((p) => p.path === path)?.path : "/system?tab=health";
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
    <IdentityProvider>
      <Page remote={remote} />
    </IdentityProvider>
  );
}

/** What the page knows of `remote.full`. "refused" is a 401 that `/api/identity` does not explain; "asking", one after which `/api/identity` is read. */
type Full = "reading" | "on" | "off" | "asking" | "refused" | { readonly error: string };

/**
 * Whether the Tailscale page has every view, read from the server each time the views come to show, a sign-in included
 * (`shows`): before the answer, and after a read that failed while signed in, no view may show. The localhost page has
 * them all and never asks.
 */
function useFull(remote: boolean, shows: boolean, { view, ask, idle }: Identity): { full: Full; retry: () => void } {
  const wanted = remote && shows;
  const [full, setFull] = useState<Full>("reading");
  const [was, setWas] = useState(wanted);
  if (was !== wanted) {
    // During the render, so that no view mounts on the answer of an earlier session.
    setWas(wanted);
    setFull("reading");
  }

  const askIdentityFirst = (then: Full) => {
    setFull("asking");
    // Unless the sign-in screen came meanwhile.
    void idle().then(() => setFull((now) => (now === "asking" ? then : now)));
  };
  useEffect(() => {
    if (!wanted || full !== "reading") return;
    let live = true;
    api<Partial<DecisionsResponse> | null>("/api/decisions")
      .then((data) => {
        if (!Array.isArray(data?.decisions)) throw new Error("The answer was not Klyro's.");
        return data.full === true;
      })
      .then(
        (on) => {
          if (live) setFull(on ? "on" : "off");
        },
        (e: unknown) => {
          if (!live) return;
          // The refused request has asked for `/api/identity` already.
          if (e instanceof ApiError && e.status === 401) askIdentityFirst("refused");
          else setFull({ error: e instanceof ApiError && e.fromKlyro ? e.message : NO_ANSWER });
        },
      );
    return () => {
      live = false;
    };
  }, [wanted, full]);

  if (!remote) return { full: "on", retry: () => {} };
  const retry = () => {
    if (full !== "refused") return setFull("reading");
    ask();
    askIdentityFirst("reading");
  };
  // With sign-in off, or while nothing says that it is on, a failed read counts as off.
  return { full: typeof full === "object" && !isSignedIn(view) ? "off" : full, retry };
}

function Page({ remote }: { remote: boolean }) {
  const session = useIdentity();
  const { settled, view: identity, leaving, ask } = session;
  const signIn = needsSignIn(identity);
  const shows = settled && !signIn && leaving === undefined;
  const { full: answer, retry } = useFull(remote, shows, session);
  const full = remote && answer === "on";
  const known = answer === "on" || answer === "off";
  const all = !remote || full;
  const failed = shows && (answer === "refused" || typeof answer === "object");
  // The views' frame: with no sign-in, the navigation shows while `remote.full` is read.
  const frame = shows && (known || (answer === "reading" && !isSignedIn(identity)));
  // The sign-in screen takes the focus only when it replaces a view or an error, not on a page load.
  const shown = useRef(false);
  const replaces = (shows && known) || failed;
  useEffect(() => {
    if (replaces) shown.current = true;
  }, [replaces]);
  // The address is state and the view is derived from it on each render, so a back or forward press that lands
  // before React re-subscribes after `full` changes still opens the right view (a listener never holds a stale `full`).
  const [address, setAddress] = useState(here);
  const path = viewFor(address, remote, full);
  const tab = systemTab(path);

  useEffect(() => {
    const onPop = () => setAddress(here());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  // Once the views' frame shows, ViewTitle writes the title.
  useEffect(() => {
    if (!frame) document.title = settled && !shows ? "Sign in · Klyro" : tabTitle(path);
  }, [path, settled, shows, frame]);

  const openPlace = (to: ViewPath) => {
    history.pushState(null, "", to);
    setAddress(to);
  };
  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    // Only /sessions is served with the policy its terminal needs, on a page load: load it, and leave it, as a page.
    // Over Tailscale that holds with remote.full on; with it off, /sessions shows no terminal.
    if (all && (to === "/sessions" || path === "/sessions")) return;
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
  // Nothing of the owner's is mounted here: no view, navigation, away mode, count, dialog, event stream or terminal.
  if (!frame) {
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
          ) : signIn ? (
            <SignIn remote={remote} takeFocus={shown.current} />
          ) : failed ? (
            <ErrorState title="The page could not be loaded" message={typeof answer === "object" ? answer.error : REFUSED} onRetry={retry} />
          ) : (
            shows && <LoadingState />
          )}
        </main>
      </div>
    );
  }

  return (
    <ActionHost remote={remote} full={full}>
      <AwayProvider>
        <CountsProvider known={known} health={all}>
          <ViewTitle path={path} written={known && path === "/board"} />
          <div className="app">
            <Navigation brand={brand} place={placeOf(path)} all={all} go={go} />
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
        </CountsProvider>
      </AwayProvider>
    </ActionHost>
  );
}

/** The logo: the light mark on a dark theme, by the Appearance setting or, on System, by the OS. */
function Logo() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  return <img src={theme === "dark" ? logoDark : logo} alt="Klyro" width={94} height={30} />;
}

/** The tab's title: the count of what waits in the Inbox, then the view. `written` is for the Board, which writes its own count. */
function ViewTitle({ path, written }: { path: ViewPath; written: boolean }) {
  const { inbox } = useCounts();
  useEffect(() => {
    if (!written) document.title = tabTitle(path, inbox);
  }, [path, written, inbox]);
  return null;
}
