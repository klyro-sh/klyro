import type { TrackBoard } from "../../../../src/web/shared";
import { ago } from "../../api";

/** What Klyro could not read of a track, and how old what it shows is. `name` says which track, where the place does not. */
export function Unread({ board: { error, fresh, fetchedAt }, name }: { board: TrackBoard; name?: string | undefined }) {
  if (error === undefined && fresh) return null;
  return (
    <div className="now-unread">
      <p>
        {name !== undefined && `${name}: `}
        {error === undefined ? "GitHub's limit is reached." : `Could not read this track: ${error}`}
      </p>
      {fetchedAt !== undefined && <p>This is from {ago(fetchedAt)}.</p>}
    </div>
  );
}
