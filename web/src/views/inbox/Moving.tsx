import { useId } from "react";
import { LinkRow } from "../../components";
import { useTrackNames } from "../../track-names";
import { useAllPages } from "./all-pages";
import type { MovingTicket } from "./moving-tickets";

/** The tickets that move by themselves. Nothing here needs the owner, so no row of it is an item of the Inbox. */
export function Moving({ tickets }: { tickets: readonly MovingTicket[] }) {
  const all = useAllPages();
  const { nameOf } = useTrackNames();
  const headingId = useId();
  if (tickets.length === 0) return null;
  return (
    <>
      <h2 id={headingId}>Moving without you</h2>
      <ul className="inbox-moving" aria-labelledby={headingId}>
        {tickets.map(({ ref, title, url, state, track }) => (
          <li key={ref}>
            <LinkRow stacked label={title} value={`${state}, ${nameOf(track)}`} to={all ? `/board?ticket=${encodeURIComponent(ref)}` : url} />
          </li>
        ))}
      </ul>
    </>
  );
}
