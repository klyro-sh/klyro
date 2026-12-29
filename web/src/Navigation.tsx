import { type MouseEvent, type ReactNode, useSyncExternalStore } from "react";
import { AwayLine } from "./away";
import { type Counts, useCounts } from "./counts";
import { isSignedIn, useIdentity } from "./identity";
import { liveState, onLiveState } from "./live";
import { FULL_PLACES, MORE_PATHS, PLACES, type PlacePath, REMOTE_PLACES } from "./places";

type Go = (event: MouseEvent<HTMLAnchorElement>, to: PlacePath) => void;

/**
 * The page's header: a sidebar on a wide screen, a bar at the bottom on a phone (styles.css). Each link is in it once;
 * CSS hides what a width does not show. Signed in where Settings is not served, More holds Sign out, so its link shows at
 * every width. `place` is the place that is open, or undefined for a page that is none of them; `remote`, whether
 * this is the Tailscale page.
 */
export function Navigation({ brand, place, remote, all, go }: { brand: ReactNode; place: PlacePath | undefined; remote: boolean; all: boolean; go: Go }) {
  const counts = useCounts();
  const { view } = useIdentity();
  const moreEverywhere = !all && isSignedIn(view);
  const places = !remote ? PLACES : all ? FULL_PLACES : REMOTE_PLACES;
  return (
    <header className="side">
      {brand}
      <nav aria-label="Views">
        {places.map(({ path, label, ...where }) => (
          <a key={path} href={path} className={linkClass(moreEverywhere && path === "/more" ? { on: "both" } : where)} aria-current={currentMark(path, place)} onClick={(e) => go(e, path)}>
            <span>{label}</span>
            <Count path={path} counts={counts} />
          </a>
        ))}
      </nav>
      <ConnectionLine />
      <AwayLine />
    </header>
  );
}

/** The classes styles.css shows and places a link by. */
function linkClass({ on, foot = false }: { on: "wide" | "phone" | "both"; foot?: boolean }): string | undefined {
  if (on === "both") return undefined;
  return foot ? `side-${on} side-foot` : `side-${on}`;
}

/** "page" on the link of the open place; "true" on More while a place is open that a phone reaches through it. */
function currentMark(path: PlacePath, place: PlacePath | undefined): "page" | "true" | undefined {
  if (path === place) return "page";
  return path === "/more" && place !== undefined && MORE_PATHS.has(place) ? "true" : undefined;
}

function Count({ path, counts }: { path: PlacePath; counts: Counts }) {
  if (path === "/inbox" && counts.inbox !== undefined) return <Counted count={counts.inbox} words="need you" />;
  if (path === "/sessions" && counts.sessions !== undefined) return <Counted count={counts.sessions} words="workers running" />;
  if (path === "/system?tab=health" && counts.toFix !== undefined) return <span className="side-count">{` ${counts.toFix} to fix`}</span>;
  return null;
}

function Counted({ count, words }: { count: number; words: string }) {
  return (
    <span className="side-count">
      {` ${count}`}
      <span className="sr-only">{` ${words}`}</span>
    </span>
  );
}

/** Says when the server's event stream is lost; every view reads on a timer until it is back. Always on the page, so a screen reader hears it change. */
function ConnectionLine() {
  const lost = useSyncExternalStore(onLiveState, liveState) === "reconnecting";
  return (
    <div className={lost ? "live live-lost" : "live"} role="status" aria-label="Connection">
      {lost ? "Reconnecting…" : null}
    </div>
  );
}
