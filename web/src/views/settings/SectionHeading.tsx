import { useNarrow } from "../../narrow";

/** The heading that names a section. Its tab says the same, so only a screen reader gets it; on a phone the page's own heading says it, so nobody does. */
export function SectionHeading({ id, children }: { id: string; children: string }) {
  return (
    <h2 id={id} className="k-sr-only" hidden={useNarrow()}>
      {children}
    </h2>
  );
}
