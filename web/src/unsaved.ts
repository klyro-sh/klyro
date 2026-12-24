// The changes that wait for Save, and the question before a move that would lose them. App makes one Unsaved and provides it, since it
// asks above the view that holds the changes. Settings is the one place that has any today.
import { createContext } from "react";

export interface Unsaved {
  /** Holds a place's changes until the function it returns is called: an effect returns it as its cleanup, so each caller takes back only its own. */
  hold(place: string, changes: number): () => void;
  /** Whether the page may go to another place: asks first while a change would be lost, and names the place that holds it. */
  mayLeave(): boolean;
}

export function createUnsaved(): Unsaved {
  const held = new Set<{ place: string; changes: number }>();
  return {
    hold(place, changes) {
      if (changes === 0) return () => {};
      const own = { place, changes };
      // The browser's own question before a page load or a closed tab, in its own words. It is on only while a change waits: a listener alone can keep a page out of its back/forward cache.
      // One listener per holder, so that none can turn off another's.
      const ask = (event: BeforeUnloadEvent) => event.preventDefault();
      held.add(own);
      addEventListener("beforeunload", ask);
      return () => {
        held.delete(own);
        removeEventListener("beforeunload", ask);
      };
    },
    mayLeave() {
      if (held.size === 0) return true;
      const places = [...new Set([...held].map(({ place }) => place))].join(" and ");
      const count = [...held].reduce((sum, { changes }) => sum + changes, 0);
      return window.confirm(`Leave ${places}? ${count} unsaved ${count === 1 ? "change" : "changes"} will be lost.`);
    },
  };
}

/** The app's own; undefined where a view is shown without the app around it, and then nothing asks. */
export const UnsavedContext = createContext<Unsaved | undefined>(undefined);
