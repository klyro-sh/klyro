// The tracks a page lets the owner choose from, and the name each has there. Without React.
import type { TrackNames } from "./track-names";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A track's short name among `refs`, with its ref where another of them has the same name. */
export function nameAmong(ref: string, refs: readonly string[], { nameOf, withRef }: TrackNames): string {
  return refs.some((other) => !same(other, ref) && same(nameOf(other), nameOf(ref))) ? withRef(ref) : nameOf(ref);
}

/** A choice per track of `refs`, sorted by name. A ref in two cases is one track, and the first one is its value. */
export function trackOptions(refs: readonly string[], names: TrackNames): Array<{ value: string; label: string }> {
  const all = refs.filter((ref, i) => refs.findIndex((other) => same(other, ref)) === i);
  return all.map((ref) => ({ value: ref, label: nameAmong(ref, all, names) })).sort((a, b) => a.label.localeCompare(b.label));
}
