import { useSyncExternalStore } from "react";

/** The width up to which an open item takes the list's place, as in components.css. */
const NARROW = "(max-width: 720px)";

const narrowNow = () => typeof matchMedia !== "function" || matchMedia(NARROW).matches;

function onNarrow(changed: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia(NARROW);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

/** Whether the window is as narrow as a phone's; where `matchMedia` does not exist it counts as narrow. */
export function useNarrow(): boolean {
  return useSyncExternalStore(onNarrow, narrowNow);
}
