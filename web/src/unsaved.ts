// The changes that wait for Save, and the question before a move that would lose them. They are held here and not in React, since App asks
// above the view that holds them. Settings is the one place that has any today.

interface Held {
  place: string;
  changes: number;
}
const held = new Set<Held>();

/** The browser's own question before a page load or a closed tab; its words are the browser's. */
const ask = (event: BeforeUnloadEvent) => event.preventDefault();

/**
 * Holds a place's changes until the function it returns is called: an effect returns it as its cleanup, so each caller takes back only
 * its own. The browser's question is on only while a change waits: a listener alone can keep a page out of its back/forward cache.
 */
export function holdUnsaved(place: string, changes: number): () => void {
  if (changes === 0) return () => {};
  const own = { place, changes };
  held.add(own);
  addEventListener("beforeunload", ask);
  return () => {
    held.delete(own);
    if (held.size === 0) removeEventListener("beforeunload", ask);
  };
}

/** Whether the page may go to another place: asks first while a change would be lost, and names the place that holds it. */
export function mayLeave(): boolean {
  if (held.size === 0) return true;
  const places = [...new Set([...held].map(({ place }) => place))].join(" and ");
  const count = [...held].reduce((sum, { changes }) => sum + changes, 0);
  return window.confirm(`Leave ${places}? ${count} unsaved ${count === 1 ? "change" : "changes"} will be lost.`);
}
