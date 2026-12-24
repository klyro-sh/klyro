import mascot from "../../../../docs/assets/mascot.png";
import { useActions } from "../../action-dialog";
import { LinkRow } from "../../components";
import { useTrackNames } from "../../track-names";
import type { MovingTicket } from "./moving-tickets";

/** Whether this listener serves the Board and Shipped: over Tailscale only with `remote.full` on. */
function useAllPages(): boolean {
  const { remote, full } = useActions();
  return !remote || full;
}

/** The tickets that move by themselves. Nothing here needs the owner, so no row of it is an item of the Inbox. */
export function Moving({ tickets }: { tickets: readonly MovingTicket[] }) {
  const all = useAllPages();
  const { nameOf } = useTrackNames();
  if (tickets.length === 0) return null;
  return (
    <>
      <h2>Moving without you</h2>
      <ul className="inbox-moving">
        {tickets.map(({ ref, title, url, state, track }) => (
          <li key={ref}>
            <LinkRow label={title} value={`${state}, ${nameOf(track)}`} to={all ? `/board?ticket=${encodeURIComponent(ref)}` : url} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** What stands under the heading "Nothing needs you". */
export function NothingWaits() {
  const all = useAllPages();
  return (
    <div className="inbox-nothing">
      <img src={mascot} alt="" width={86} height={120} />
      <p>Klyro asks here when it needs you.</p>
      {all && (
        <a className="inbox-shipped" href="/shipped">
          See what shipped
        </a>
      )}
    </div>
  );
}
