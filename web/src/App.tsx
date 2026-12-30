import { type MouseEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import logoDark from "../../docs/assets/logo-dark.png";
import logo from "../../docs/assets/logo.png";
import { movedPage } from "../../src/web/pages";
import type { DecisionsResponse } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { ApiError, api } from "./api";
import { AwayProvider } from "./away";
import { ErrorState, LoadingState, ToastHost } from "./components";
import { CountsProvider, useCounts } from "./counts";
import { type Identity, IdentityProvider, isSignedIn, needsSignIn, useIdentity } from "./identity";
import { Navigation } from "./Navigation";
import { AUTHORIZE_PATH, AUTHORIZE_TITLE, CODE_HOST_SIGN_IN_PATH, hasTerminalPolicy, isLocalOnly, PLACES, type PlacePath, REMOTE_PLACES, RUNTIME_SIGN_IN_PATH, tabTitle, TITLES, type ViewPath } from "./places";
import { appliedTheme, onThemeChange } from "./theme";
import { TrackNamesProvider } from "./track-names";
import { createUnsaved, UnsavedContext } from "./unsaved";
import { Authorize } from "./views/Authorize";
import { CodeHostSignIn } from "./views/CodeHostSignIn";
import { Design } from "./views/Design";
import { Environments } from "./views/Environments";
import { Inbox } from "./views/Inbox";
import { Memory } from "./views/Memory";
import { More } from "./views/More";
import { Now } from "./views/Now";
import { RuntimeSignIn } from "./views/RuntimeSignIn";
import { Settings } from "./views/Settings";
import { Shipped } from "./views/Shipped";
import { NO_ANSWER, SignIn } from "./views/SignIn";
import { Approval } from "./views/studio/Approval";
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
 * /system shows the view its `tab` names, or Health, /studio only the approval of a draft, and /runtime-sign-in only the sign-in of the runtime it names; /code-host-sign-in takes no query. Over Tailscale every view shows only with `remote.full` on, but one that `isLocalOnly` names, which never does; REMOTE_PLACES always do.
 */
export function viewFor(address: string, remote = false, full = false): ViewPath {
  const [typedPath, typedQuery] = splitQuery(address);
  const [path, query] = splitQuery(movedPage(typedPath, typedQuery) ?? address);
  const page = path === "/system" ? systemView(query) : path;
  if (!isView(page) || (page === "/studio" && approvalOf(query) === undefined) || (page === RUNTIME_SIGN_IN_PATH && signInOf(query) === undefined)) return HOME;
  if (!remote) return page;
  if (isLocalOnly(page)) return HOME;
  return full || REMOTE_PLACES.some((p) => p.path === page) ? page : HOME;
}

/** An address as its path and its query, the query with its "?" or "". */
function splitQuery(address: string): [path: string, query: string] {
  const at = address.indexOf("?");
  return at === -1 ? [address, ""] : [address.slice(0, at), address.slice(at)];
}

/** The draft whose approval a query of /studio names; undefined for every other address of the Studio, which is not built yet. */
function approvalOf(query: string): string | undefined {
  const params = new URLSearchParams(query);
  const draft = params.get("draft") ?? "";
  return draft !== "" && params.get("step") === "approve" ? draft : undefined;
}

/** The sign-in a query of /runtime-sign-in names; undefined without a runtime. */
function signInOf(query: string): { runtime: string; sessions: boolean } | undefined {
  const params = new URLSearchParams(query);
  const runtime = params.get("runtime") ?? "";
  return runtime === "" ? undefined : { runtime, sessions: params.get("sessions") === "1" };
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
    case "/system?tab=activity":
      return "activity";
    case "/system?tab=sboms":
      return "sboms";
    default:
      return undefined;
  }
}

/** The place a view belongs to, as the navigation links to it: System for each of its tabs, Settings for the sign-ins to a runtime and to GitHub, and none for /design and /studio. */
function placeOf(path: ViewPath): PlacePath | undefined {
  if (path === "/design" || path === "/studio") return undefined;
  if (path === RUNTIME_SIGN_IN_PATH || path === CODE_HOST_SIGN_IN_PATH) return "/settings";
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

/** What the page shows. "authorize" is an OAuth client's request. Only "views" mounts anything of the owner's; without `known`, just the frame and its navigation. */
export type Screen =
  | { readonly kind: "logo" | "signin" | "leaving" | "loading" | "authorize" }
  | { readonly kind: "left" | "error"; readonly message: string }
  | { readonly kind: "views"; readonly known: boolean; readonly full: boolean };

/** The one place that decides what shows, from what `/api/identity` answered, what is known of `remote.full`, and whether the address is AUTHORIZE_PATH, which needs no `remote.full`. */
export function screenOf(remote: boolean, { settled, view, leaving }: Pick<Identity, "settled" | "view" | "leaving">, full: Full, authorize = false): Screen {
  if (leaving !== undefined) return leaving.error === undefined ? { kind: "leaving" } : { kind: "left", message: leaving.error };
  if (!settled) return { kind: "logo" };
  if (needsSignIn(view)) return { kind: "signin" };
  if (authorize) return { kind: "authorize" };
  // The localhost page has every view and never asks.
  if (!remote) return { kind: "views", known: true, full: false };
  if (full === "on" || full === "off") return { kind: "views", known: true, full: full === "on" };
  if (full === "refused") return { kind: "error", message: REFUSED };
  if (full === "asking") return { kind: "loading" };
  // While signed in, no view shows before the answer or after a read that failed.
  if (isSignedIn(view)) return full === "reading" ? { kind: "loading" } : { kind: "error", message: full.error };
  // With sign-in off, or while nothing says that it is on, the frame shows at once and a failed read counts as off.
  return { kind: "views", known: full !== "reading", full: false };
}

/** Reads whether the Tailscale page has every view, each time the views come to show, a sign-in included; never for the `authorize` page. */
function useFull(remote: boolean, { settled, view, leaving, reread }: Identity, authorize: boolean): { full: Full; retry: () => void } {
  const wanted = remote && !authorize && settled && !needsSignIn(view) && leaving === undefined;
  const [full, setFull] = useState<Full>("reading");
  const [was, setWas] = useState(wanted);
  if (was !== wanted) {
    // During the render, so that no view mounts on the answer of an earlier session.
    setWas(wanted);
    setFull("reading");
  }

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const askIdentityFirst = (then: Full) => {
    setFull("asking");
    // Unless the sign-in screen came meanwhile.
    void reread().then(() => mounted.current && setFull((now) => (now === "asking" ? then : now)));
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
          if (e instanceof ApiError && e.status === 401) askIdentityFirst("refused");
          else setFull({ error: e instanceof ApiError && e.fromKlyro ? e.message : NO_ANSWER });
        },
      );
    return () => {
      live = false;
    };
  }, [wanted, full]);

  const retry = () => {
    if (full !== "refused") return setFull("reading");
    askIdentityFirst("reading");
  };
  return { full, retry };
}

function Page({ remote }: { remote: boolean }) {
  const session = useIdentity();
  // The address is state and the view is derived from it on each render, so a back or forward press that lands
  // before React re-subscribes after `full` changes still opens the right view (a listener never holds a stale `full`).
  // `moved`: the owner went somewhere inside the app since the page loaded.
  const [unsaved] = useState(createUnsaved);
  const [{ address, moved }, setAt] = useState(() => ({ address: here(), moved: false }));
  const authorize = splitQuery(address)[0] === AUTHORIZE_PATH;
  const { full: answer, retry } = useFull(remote, session, authorize);
  const screen = screenOf(remote, session, answer, authorize);
  const known = screen.kind === "views" && screen.known;
  const full = screen.kind === "views" && screen.full;
  const all = !remote || full;
  // The sign-in screen takes the focus only when it replaces a view or an error, not on a page load.
  const shown = useRef(false);
  const replaces = known || screen.kind === "error" || screen.kind === "authorize";
  useEffect(() => {
    if (replaces) shown.current = true;
  }, [replaces]);
  // The approval page takes it when it replaces any other screen, the sign-in screen among them.
  const before = useRef<Screen["kind"]>("logo");
  useEffect(() => {
    before.current = screen.kind;
  }, [screen.kind]);
  const path = viewFor(address, remote, full);
  const tab = systemTab(path);
  const draft = path === "/studio" ? approvalOf(splitQuery(address)[1]) : undefined;
  const signIn = path === RUNTIME_SIGN_IN_PATH ? signInOf(splitQuery(address)[1]) : undefined;

  useEffect(() => {
    const onPop = () => setAt({ address: here(), moved: true });
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  // Once the views' frame shows, ViewTitle writes the title.
  useEffect(() => {
    if (screen.kind === "views") return;
    const signedOut = screen.kind === "signin" || screen.kind === "leaving" || screen.kind === "left";
    document.title = signedOut ? "Sign in · Klyro" : authorize ? AUTHORIZE_TITLE : tabTitle(path);
  }, [path, screen.kind, authorize]);

  const openPlace = (to: ViewPath) => {
    history.pushState(null, "", to);
    setAt({ address: to, moved: true });
  };
  const go = (event: MouseEvent<HTMLAnchorElement>, to: ViewPath) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    // Only the pages with a terminal are served with the policy it needs, on a page load: load one, and leave it, as a page.
    // The address counts, not the view, since the policy came with the address. The server sends /runtime-sign-in with no runtime to /inbox.
    // Over Tailscale that holds with remote.full on; with it off, /sessions shows no terminal.
    if (all && (hasTerminalPolicy(to) || hasTerminalPolicy(splitQuery(address)[0]))) return;
    event.preventDefault();
    if (to !== path || authorize) {
      if (unsaved.mayLeave()) openPlace(to);
      return;
    }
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
  if (screen.kind !== "views") {
    return (
      <div className="shell">
        <header className="top">{brand}</header>
        <main>
          {screen.kind === "leaving" && <LoadingState label="Signing out…" />}
          {screen.kind === "left" && <ErrorState title="Signed out, but the page could not be loaded" message={screen.message} onRetry={session.ask} />}
          {screen.kind === "authorize" && <Authorize key={address} remote={remote} takeFocus={before.current !== "logo"} />}
          {screen.kind === "signin" && <SignIn remote={remote} takeFocus={shown.current} />}
          {screen.kind === "error" && <ErrorState title="The page could not be loaded" message={screen.message} onRetry={retry} />}
          {screen.kind === "loading" && <LoadingState />}
        </main>
      </div>
    );
  }

  return (
    <ActionHost remote={remote} full={full}>
      <AwayProvider>
        <CountsProvider known={known} health={all}>
          <TrackNamesProvider>
            <ViewTitle path={path} />
            <ToastHost>
              <div className="app">
                <Navigation brand={brand} place={placeOf(path)} remote={remote} all={all} go={go} />
                <main>
                  {known && path === "/board" && <Now />}
                  {known && path === "/inbox" && <Inbox />}
                  {known && path === "/shipped" && <Shipped />}
                  {known && path === "/settings" && (
                    <UnsavedContext.Provider value={unsaved}>
                      <Settings moved={moved} />
                    </UnsavedContext.Provider>
                  )}
                  {known && path === "/sessions" && <SessionsWorkspace remote={remote && !full} />}
                  {known && tab !== undefined && <System tab={tab} onTab={(next) => openPlace(`/system?tab=${next}`)} />}
                  {known && path === "/memory" && <Memory />}
                  {known && path === "/environments" && <Environments />}
                  {known && path === "/design" && <Design />}
                  {known && draft !== undefined && <Approval key={draft} id={draft} />}
                  {known && signIn !== undefined && <RuntimeSignIn key={address} {...signIn} />}
                  {known && path === CODE_HOST_SIGN_IN_PATH && <CodeHostSignIn />}
                  {known && path === "/more" && <More go={go} />}
                </main>
              </div>
            </ToastHost>
          </TrackNamesProvider>
        </CountsProvider>
      </AwayProvider>
    </ActionHost>
  );
}

/** The logo: the light mark on a dark theme, by the Theme setting or, on System, by the OS. */
function Logo() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  return <img src={theme === "dark" ? logoDark : logo} alt="Klyro" width={94} height={30} />;
}

/** The tab's title: the count of what needs the owner, then the view. */
function ViewTitle({ path }: { path: ViewPath }) {
  const { inbox } = useCounts();
  useEffect(() => {
    document.title = tabTitle(path, inbox);
  }, [path, inbox]);
  return null;
}
