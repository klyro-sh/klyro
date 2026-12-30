import { useId } from "react";
import type { SessionRow, TrackBoard } from "../../../../src/web/shared";
import { activityState } from "../../../../src/web/shared";
import { terminalLink } from "../../../../src/web/shared-actions";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Button, Menu, type MenuItem } from "../../components";
import { useTrackNames } from "../../track-names";
import { sameRef } from "./ticket-state";
import "../sessions.css";

const LIVE_STATES: ReadonlySet<string> = new Set(["running", "needs-trust", "needs-attention"]);

function managerState(row: SessionRow | undefined, now: number): string {
  if (row === undefined) return "no manager running";
  if (row.state === "needs-trust") return "manager waits for you to trust its folder";
  return `manager ${row.activity !== undefined ? activityState(row.activity, now) : row.state}`;
}

const managerOf = (board: TrackBoard, sessions: readonly SessionRow[] | undefined) =>
  sessions?.find((s) => s.role === "manager" && sameRef(s.ref, board.ref) && LIVE_STATES.has(s.state));

export interface TrackOptionsProps {
  readonly board: TrackBoard;
  /** The track's name as the page shows it. */
  readonly name: string;
  /** Undefined while Klyro could not list them. */
  readonly sessions: readonly SessionRow[] | undefined;
  readonly now: number;
}

/** What keeps a track from plain work, in a few words: that it is paused, and its manager unless that is plainly at work. */
export function standstill({ board, sessions, now }: Omit<TrackOptionsProps, "name">): string | undefined {
  const row = managerOf(board, sessions);
  const plain = sessions === undefined || (row?.state === "running" && (row.activity === undefined || row.activity.state === "working" || row.activity.state === "idle"));
  const parts = [...(board.paused ? ["paused"] : []), ...(plain ? [] : [managerState(row, now)])];
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** One thing the owner can do with a track. Its id stays while its label changes, as from Pause to Resume. */
type TrackOption = MenuItem & { readonly id: string };

/** What the owner can do with a track, in the order it is shown. */
function useOptions({ board, sessions }: Pick<TrackOptionsProps, "board" | "sessions">): readonly TrackOption[] {
  const { ask } = useActions();
  const names = useTrackNames();
  const track = names.withRef(board.ref);
  const known = names.get(board.ref);
  const row = managerOf(board, sessions);

  const items: TrackOption[] = [];
  if (row !== undefined) items.push({ id: "manager", label: "Stop manager", tone: "danger", onSelect: () => ask(specs.stop(row.name, false)) });
  else if (sessions !== undefined) items.push({ id: "manager", label: "Start manager", onSelect: () => ask(specs.start("manager", board.ref)) });
  items.push(
    {
      id: "pause",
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
      id: "rename",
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
      id: "remove",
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
  return items;
}

function ManagerState({ board, sessions, now }: Omit<TrackOptionsProps, "name">) {
  return <p className="muted now-manager">{sessions === undefined ? "Klyro cannot tell whether its manager runs" : managerState(managerOf(board, sessions), now)}</p>;
}

function TerminalLink({ board, sessions }: Pick<TrackOptionsProps, "board" | "sessions">) {
  const row = managerOf(board, sessions);
  if (row === undefined) return null;
  // A page load: only then does the Sessions page get the policy its terminal needs.
  return (
    <a className="session-terminal-link" href={terminalLink(row.name)}>
      Open terminal
    </a>
  );
}

/** A track's manager, its state and terminal, and the menu of what the owner can do with the track. */
export function TrackOptions(props: TrackOptionsProps) {
  const { canAct } = useActions();
  const items = useOptions(props);
  return (
    <>
      <ManagerState {...props} />
      <div className="now-track-tools">
        <TerminalLink {...props} />
        {canAct && <Menu label="Options" accessibleName={`Options for ${props.name}`} items={items} />}
      </div>
    </>
  );
}

/** The same on a phone: each option is a button of its own. */
export function TrackButtons(props: TrackOptionsProps) {
  const { canAct } = useActions();
  const items = useOptions(props);
  const id = useId();
  return (
    <section className="now-aside" aria-labelledby={id}>
      <h2 id={id}>Options for {props.name}</h2>
      {props.board.paused && <p className="muted">Paused</p>}
      <ManagerState {...props} />
      <TerminalLink {...props} />
      {canAct &&
        items.map((item) => (
          // One button per id, so that the focus stays on it as its label changes.
          <Button key={item.id} variant={item.tone === "danger" ? "danger" : "secondary"} disabled={item.disabled} onClick={item.onSelect}>
            {item.label}
          </Button>
        ))}
    </section>
  );
}
