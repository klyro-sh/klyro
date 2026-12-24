// How many changes in Settings wait for Save, and the question before a move that would lose them. The count is the page's own, not
// React's, since App asks above the view that holds the changes.

let count = 0;

/** The browser's own question before a page load or a closed tab; its words are the browser's. */
const ask = (event: BeforeUnloadEvent) => event.preventDefault();

function add(changes: number): void {
  count += changes;
  if (count > 0) addEventListener("beforeunload", ask);
  else removeEventListener("beforeunload", ask);
}

/**
 * Counts changes that wait, until the function it returns is called: an effect returns it as its cleanup, so each caller takes back only
 * its own. The browser's question is on only while a change waits: a listener alone can keep a page out of its back/forward cache.
 */
export function holdUnsaved(changes: number): () => void {
  add(changes);
  return () => add(-changes);
}

/** Whether the page may go to another place: asks first while a change would be lost. */
export function mayLeave(): boolean {
  return count === 0 || window.confirm(`Leave Settings? ${count} unsaved ${count === 1 ? "change" : "changes"} will be lost.`);
}
