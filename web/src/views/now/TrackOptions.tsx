import type { SessionRow, TrackBoard } from "../../../../src/web/shared";
import { activityText } from "../../../../src/web/shared";
import { terminalLink } from "../../../../src/web/shared-actions";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Menu, type MenuItem } from "../../components";
import { useTrackNames } from "../../track-names";
import { sameRef } from "./ticket-state";
import "../sessions.css";

const LIVE_STATES: ReadonlySet<string> = new Set(["running", "needs-trust", "needs-attention"]);

function managerState(row: SessionRow | undefined, now: number): string {
  if (row === undefined) return "no manager running";
  if (row.state === "needs-trust") return "manager waits for you to trust its folder";
  return `manager ${row.activity !== undefined ? activityText(row.activity, now) : row.state}`;
}

export interface TrackOptionsProps {
  readonly board: TrackBoard;
  /** The track's name as the page shows it. */
  readonly name: string;
  /** Undefined while Klyro could not list them. */
  readonly sessions: readonly SessionRow[] | undefined;
  readonly now: number;
}

/** A track's manager, its state and terminal, and the menu of what the owner can do with the track. */
export function TrackOptions({ board, name, sessions, now }: TrackOptionsProps) {
  const { ask, canAct } = useActions();
  const names = useTrackNames();
  const track = names.withRef(board.ref);
  const known = names.get(board.ref);
  const row = sessions?.find((s) => s.role === "manager" && sameRef(s.ref, board.ref) && LIVE_STATES.has(s.state));

  const items: MenuItem[] = [];
  if (row !== undefined) items.push({ label: "Stop manager", tone: "danger", onSelect: () => ask(specs.stop(row.name, false)) });
  else if (sessions !== undefined) items.push({ label: "Start manager", onSelect: () => ask(specs.start("manager", board.ref)) });
  items.push(
    {
      label: board.paused ? "Resume" : "Pause",
      onSelect: () =>
        ask({
          title: `${board.paused ? "Resume" : "Pause"} ${track}?`,
          text: board.paused ? "The runner claims its ready tickets again." : "The runner claims none of its tickets until you resume it; running workers go on.",
          build: () => ({ kind: "track-pause", issue: board.ref, paused: !board.paused }),
          runLabel: board.paused ? "Resume" : "Pause",
        }),
    },
    {
      label: "Rename",
      // Without the names, an empty field would clear a set name the page does not know of.
      disabled: known === undefined,
      onSelect: () =>
        ask({
          title: `Rename ${track}`,
          text: "The short name shows in place of the track's ref, at most 40 characters. An empty name goes back to the one from the issue title.",
          fields: [{ name: "name", label: "Short name", type: "text", initial: known?.set === true ? known.name : "" }],
          build: (v) => ({ kind: "track-name", issue: board.ref, name: typeof v.name === "string" ? v.name : "" }),
          runLabel: "Rename",
        }),
    },
    {
      label: "Remove track",
      tone: "danger",
      onSelect: () =>
        ask({
          title: `Remove ${track}?`,
          text: "Stops running this track here and removes its klyro:track label. Its tickets keep their labels; running sessions are not stopped.",
          build: () => ({ kind: "track-remove", issue: board.ref }),
          runLabel: "Remove track",
        }),
    },
  );

  return (
    <>
      <p className="muted now-manager">{sessions === undefined ? "Klyro cannot tell whether its manager runs" : managerState(row, now)}</p>
      <div className="now-track-tools">
        {row !== undefined && (
          // A page load: only then does the Sessions page get the policy its terminal needs.
          <a className="session-terminal-link" href={terminalLink(row.name)}>
            Open terminal
          </a>
        )}
        {canAct && <Menu label="Options" accessibleName={`Options for ${name}`} items={items} />}
      </div>
    </>
  );
}
