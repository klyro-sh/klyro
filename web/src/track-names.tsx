import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { TrackNamesView } from "../../src/web/shared";
import { api } from "./api";
import { usePoll } from "./usePoll";

type TrackName = TrackNamesView["names"][number];

/** The registered tracks' short names. A ref is matched ignoring case; one with no name here shows as the ref. */
export interface TrackNames {
  /** The ref of every registered track, as the server gives them; empty before the first answer. */
  readonly refs: readonly string[];
  /** What the server says of the track; undefined before the first answer, after a failed first read and for a ref it does not hold. */
  readonly get: (ref: string) => TrackName | undefined;
  /** The track's short name, else the ref. */
  readonly nameOf: (ref: string) => string;
  /** "<short name> (<ref>)" where the ref must show too; the ref alone when there is no name, or the name is the ref. */
  readonly withRef: (ref: string) => string;
}

function trackNames(view: TrackNamesView | undefined): TrackNames {
  // `api` checks no answer, and gives {} for a success that is not Klyro's JSON: the names must not take the page down with them.
  const list = Array.isArray(view?.names) ? view.names.filter((n) => typeof n?.ref === "string" && typeof n.name === "string") : [];
  const known = new Map(list.map((n) => [n.ref.toLowerCase(), n]));
  const get = (ref: string) => known.get(ref.toLowerCase());
  const nameOf = (ref: string) => get(ref)?.name ?? ref;
  return {
    refs: list.map((n) => n.ref),
    get,
    nameOf,
    withRef: (ref) => {
      const name = nameOf(ref);
      return name.toLowerCase() === ref.toLowerCase() ? ref : `${name} (${ref})`;
    },
  };
}

const NamesContext = createContext<TrackNames>(trackNames(undefined));

/** The tracks' short names, for every view that shows a track. */
export function useTrackNames(): TrackNames {
  return useContext(NamesContext);
}

/** Reads the names once for the whole page. A failed read shows no error: the views show the refs, or the names read last. */
export function TrackNamesProvider({ children }: { children: ReactNode }) {
  const { data } = usePoll(() => api<TrackNamesView>("/api/tracks/names"), 60_000, { on: ["switches", "tracks"] });
  const names = useMemo(() => trackNames(data), [data]);
  return <NamesContext.Provider value={names}>{children}</NamesContext.Provider>;
}
