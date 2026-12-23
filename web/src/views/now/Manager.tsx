import type { SessionRow, TrackBoard } from "../../../../src/web/shared";
import { activityText } from "../../../../src/web/shared";
import { terminalLink } from "../../../../src/web/shared-actions";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Badge, Button } from "../../components";
import { useTrackNames } from "../../track-names";
import "../sessions.css";

const LIVE_STATES: ReadonlySet<string> = new Set(["running", "needs-trust", "needs-attention"]);

/** A track's manager, its state, and the buttons that start or stop it. */
export function Manager({ board, sessions, now }: { board: TrackBoard; sessions: readonly SessionRow[]; now: number }) {
  const { ask, canAct } = useActions();
  const names = useTrackNames();
  const track = names.withRef(board.ref);
  const known = names.get(board.ref);
  const row = sessions.find((s) => s.role === "manager" && s.ref.toLowerCase() === board.ref.toLowerCase() && LIVE_STATES.has(s.state));
  const state = row === undefined ? "no manager running" : row.state === "needs-trust" ? "manager waits for you to trust its folder" : row.activity !== undefined ? `manager ${activityText(row.activity, now)}` : `manager ${row.state}`;
  return (
    <span className="now-manager">
      <Badge tone={row === undefined || row.state !== "running" ? "bad" : "neutral"}>{state}</Badge>
      {row !== undefined && (
        <a className="session-terminal-link" href={terminalLink(row.name)}>
          Open terminal
        </a>
      )}
      {canAct && row === undefined && (
        <Button variant="secondary" size="sm" onClick={() => ask(specs.start("manager", board.ref))}>
          Start manager
        </Button>
      )}
      {canAct && row !== undefined && (
        <Button variant="danger" size="sm" onClick={() => ask(specs.stop(row.name, false))}>
          Stop manager
        </Button>
      )}
      {canAct && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            ask({
              title: `${board.paused ? "Resume" : "Pause"} ${track}?`,
              text: board.paused ? "The runner claims its ready tickets again." : "The runner claims none of its tickets until you resume it; running workers go on.",
              build: () => ({ kind: "track-pause", issue: board.ref, paused: !board.paused }),
              runLabel: board.paused ? "Resume" : "Pause",
            })
          }
        >
          {board.paused ? "Resume" : "Pause"}
        </Button>
      )}
      {canAct && (
        // Without the names, an empty field would clear a set name the page does not know of.
        <Button
          variant="secondary"
          size="sm"
          disabled={known === undefined}
          onClick={() =>
            ask({
              title: `Rename ${track}`,
              text: "The short name shows in place of the track's ref, at most 40 characters. An empty name goes back to the one from the issue title.",
              fields: [{ name: "name", label: "Short name", type: "text", initial: known?.set === true ? known.name : "" }],
              build: (v) => ({ kind: "track-name", issue: board.ref, name: typeof v.name === "string" ? v.name : "" }),
              runLabel: "Rename",
            })
          }
        >
          Rename
        </Button>
      )}
      {canAct && (
        <Button
          variant="danger"
          size="sm"
          onClick={() =>
            ask({
              title: `Remove ${track}?`,
              text: "Stops running this track here and removes its klyro:track label. Its tickets keep their labels; running sessions are not stopped.",
              build: () => ({ kind: "track-remove", issue: board.ref }),
              runLabel: "Remove track",
            })
          }
        >
          Remove track
        </Button>
      )}
    </span>
  );
}
