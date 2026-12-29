import { type MouseEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNarrow } from "../../narrow";
import { areaOf, CONFIG_FILE_ADDRESS, CONFIG_FILE_PART, CONFIG_FILE_SECTION, SECTIONS, type SectionId } from "./areas";
import { firstControl } from "./drafts";

/** The field of history.state that marks an entry the list opened: the entry before it is the list. */
const MARK = "klyroSettingsSection";

/** The list's address on a phone; above it, General's. */
const LIST = "/settings";

/** The id of a section that is gone, and the one that holds its rows now: an old link still opens them. */
const FORMER_SECTIONS: ReadonlyMap<string, SectionId> = new Map([["feedback", "housekeeping"]]);

/** How long Back waits for the browser to go back, in milliseconds. It sends no event when there is no entry to go to. */
const BACK_WAIT = 1000;

/** How the page came to a place: "load" is a page load, "pop" the browser's Back or Forward, "move" anything the owner pressed here. */
type Arrival = "load" | "pop" | "move";

/** Where the page is. Each read of the address makes a new object, so opening the same address again shows its row again. */
export interface Place {
  /** The section the address names, itself or by a setting; undefined when it names none, which is the list on a phone and General above it. */
  readonly section: SectionId | undefined;
  /** The setting the address names, when a section here has a row for it, and the track or helper agent it is for. */
  readonly setting?: string | undefined;
  readonly scope?: string | undefined;
  /** The closed part of the section that the address names, which is no setting. */
  readonly part?: typeof CONFIG_FILE_PART | undefined;
  readonly arrival: Arrival;
  /** The section that was open before. */
  readonly from?: SectionId | undefined;
  /** The owner came here from a search result, which is gone now: the focus must land somewhere. */
  readonly followed: boolean;
}

function readPlace(how: Pick<Place, "arrival" | "from" | "followed">): Place {
  const params = new URLSearchParams(location.search);
  const setting = params.get("setting") ?? undefined;
  const area = setting === undefined ? undefined : areaOf(setting);
  if (area !== undefined) return { section: area, setting, scope: params.get("in") ?? undefined, ...how };
  const named = params.get("section") ?? "";
  if (named === CONFIG_FILE_ADDRESS) return { section: CONFIG_FILE_SECTION, part: CONFIG_FILE_PART, ...how };
  return { section: FORMER_SECTIONS.get(named) ?? SECTIONS.find((s) => s.id === named)?.id, ...how };
}

/** Whether the list opened this entry. Another page of this origin may have stored anything in it. */
function isMarked(): boolean {
  const state: unknown = history.state;
  return typeof state === "object" && state !== null && (state as Record<string, unknown>)[MARK] === true;
}

/**
 * The page's place, from its address, and the search, which going anywhere clears. On a phone the list opens a section
 * with a marked entry and a link inside a section replaces it, so that one Back leads to the list; above it each move
 * adds an entry. `moved` says that this view came with a move inside the app, not with a page load.
 */
export function usePlace(moved: boolean) {
  const narrow = useNarrow();
  const [place, setPlace] = useState(() => readPlace({ arrival: moved ? "pop" : "load", followed: false }));
  const [query, setQuery] = useState("");
  /** On a phone, the list shows and no section. */
  const listed = narrow && place.section === undefined;
  /** On a phone, a section shows and no search. */
  const alone = narrow && !listed;
  const searching = !alone && query.trim() !== "";
  /** The timer that runs from history.back() until its popstate. */
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  const left = () => {
    clearTimeout(leaving.current);
    leaving.current = undefined;
  };

  const arrive = (arrival: Arrival, followed = false) => {
    setPlace((was) => readPlace({ arrival, from: was.section, followed }));
    setQuery("");
  };
  useEffect(() => {
    const onPop = () => {
      left();
      arrive("pop");
    };
    addEventListener("popstate", onPop);
    return () => {
      removeEventListener("popstate", onPop);
      left();
    };
  }, []);

  const open = (href: string) => {
    if (leaving.current !== undefined) return;
    if (alone) history.replaceState(history.state, "", href);
    else if (location.pathname + location.search !== href) history.pushState(narrow ? { [MARK]: true } : null, "", href);
    arrive("move", searching);
  };
  const go = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    open(href);
  };
  const putList = () => {
    left();
    history.replaceState(null, "", LIST);
    arrive("move");
  };
  const back = () => {
    if (leaving.current !== undefined) return;
    // A tab that was duplicated may hold a marked entry and nothing before it. The length also counts the entries after
    // this one, so the timer covers a marked entry that is the first of several.
    if (isMarked() && history.length > 1) {
      leaving.current = setTimeout(putList, BACK_WAIT);
      history.back();
      return;
    }
    putList();
  };
  return { place, narrow, listed, alone, query, setQuery, searching, open, go, back };
}

/** Opens a part of a section, and scrolls to and focuses its summary; undefined while the page has no such part. */
function showPart(page: HTMLElement, part: string): HTMLElement | undefined {
  const details = page.querySelector<HTMLDetailsElement>(`details[data-part="${part}"]`);
  const summary = details?.querySelector<HTMLElement>(":scope > summary");
  if (!details || !summary) return undefined;
  details.open = true;
  toMiddle(summary);
  summary.focus({ preventScroll: true });
  return summary;
}

/** Opens, scrolls to and focuses the row or the part a place names; undefined while the page has none. It never changes the setting. */
function showNamed(page: HTMLElement, { setting, scope, part }: Place): HTMLElement | undefined {
  if (part !== undefined) return showPart(page, part);
  if (setting === undefined) return undefined;
  // Compared, never put in a selector: the address may hold anything. A scope with no row must not fall back on another track's switch.
  const row = [...page.querySelectorAll<HTMLElement>("[data-setting]")].find((r) => r.dataset.setting === setting && (scope === undefined || r.dataset.scope === scope));
  if (row === undefined) return undefined;
  const card = row.closest("details");
  if (card !== null) card.open = true;
  toMiddle(row);
  // A row the Tailscale page only shows has no control: it takes the focus itself.
  (firstControl(row) ?? row).focus({ preventScroll: true });
  markFound(row);
  return row;
}

/** Outlines the row a link or the search led to, until the owner presses or types in it, or the focus leaves its control. */
function markFound(row: HTMLElement): void {
  row.dataset.found = "";
  const done = new AbortController();
  const clear = () => {
    delete row.dataset.found;
    done.abort();
  };
  for (const act of ["pointerdown", "keydown", "focusout"] as const) row.addEventListener(act, clear, { signal: done.signal });
}

const toMiddle = (row: HTMLElement) => row.scrollIntoView({ block: "center" });

const chosenTab = (page: HTMLElement) => page.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');

const OWNER_ACTS = ["pointerdown", "keydown", "wheel"] as const;

/**
 * Puts the focus where each new place asks for it, once: on the row or the part its address names, waiting for one that loads late
 * until the owner does something; on a phone else on Back, and in the list on the section that was open.
 */
export function useArrival(page: RefObject<HTMLElement | null>, heading: RefObject<HTMLElement | null>, place: Place, narrow: boolean): void {
  useEffect(() => {
    const root = page.current;
    if (root === null) return;
    const { section, setting, part, arrival, from, followed } = place;
    let frame = 0;
    /** Scrolls, on a phone once more after the browser has restored the entry's own scroll, which it does after popstate. */
    const scroll = (run: () => void) => {
      run();
      if (narrow && arrival === "pop") frame = requestAnimationFrame(run);
    };
    const cancel = () => cancelAnimationFrame(frame);

    if (narrow && section === undefined) {
      if (from === undefined) return;
      const opened = [...root.querySelectorAll<HTMLElement>("[data-section]")].find((r) => r.dataset.section === from);
      (opened ?? heading.current)?.focus({ preventScroll: true });
      scroll(() => (opened === undefined ? scrollTo(0, 0) : toMiddle(opened)));
      return cancel;
    }

    const row = showNamed(root, place);
    if (row !== undefined) {
      if (narrow && arrival === "pop") frame = requestAnimationFrame(() => toMiddle(row));
      return cancel;
    }
    if (narrow && arrival !== "load") {
      root.querySelector<HTMLElement>(".setting-back")?.focus({ preventScroll: true });
      scroll(() => scrollTo(0, 0));
    } else if (followed) chosenTab(root)?.focus();
    if (setting === undefined && part === undefined) return cancel;
    const observer = new MutationObserver(() => {
      if (showNamed(root, place) !== undefined) stop();
    });
    const stop = () => {
      cancel();
      observer.disconnect();
      for (const type of OWNER_ACTS) removeEventListener(type, stop, true);
    };
    observer.observe(root, { childList: true, subtree: true });
    for (const type of OWNER_ACTS) addEventListener(type, stop, { capture: true, passive: true });
    return stop;
    // Only a new place moves the focus: a change of width is useWidthFocus's.
  }, [page, heading, place]);
}

/** Keeps the focus on the page when a change of width takes away or hides what had it: on the chosen tab, or on the heading on a phone and where no tab shows. */
export function useWidthFocus(page: RefObject<HTMLElement | null>, heading: RefObject<HTMLElement | null>, narrow: boolean): void {
  // Read during the render, before React changes the page.
  const [seen, setSeen] = useState<{ narrow: boolean; focused: Element | null }>({ narrow, focused: null });
  if (seen.narrow !== narrow) setSeen({ narrow, focused: document.activeElement });
  useLayoutEffect(() => {
    const { focused } = seen;
    if (focused === null || (focused.isConnected && focused.closest("[hidden]") === null)) return;
    const tab = seen.narrow || page.current === null ? null : chosenTab(page.current);
    // No tab shows before the first answer, nor beside the results of a search that is applied again.
    (tab === null || tab.closest("[hidden]") !== null ? heading.current : tab)?.focus();
  }, [page, heading, seen]);
}
