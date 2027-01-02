import { type ReactNode, useId, useState } from "react";
import type { NowView, SessionRow, ShippedView } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { EmptyState, ErrorState, Select } from "../../components";
import { trackOptions } from "../../track-choices";
import { useTrackNames } from "../../track-names";
import { AddTrack } from "./AddTrack";
import { Jobs } from "./Jobs";
import { type Found, type FoundStage, placed } from "./search";
import { type CardsProps, FoundCards, type Paging, StageCards, type useExpandedStages } from "./StageCards";
import { lastMerged, phoneStagesOf, type Stage, unknownStages } from "./stages";
import { sameRef } from "./ticket-state";
import { standstill, TrackButtons } from "./TrackOptions";
import { TriageGroup } from "./Triage";
import { Unread } from "./Unread";

export interface PhoneBoardProps extends Omit<CardsProps, "now"> {
  readonly view: NowView;
  /** Undefined while Klyro could not list them. */
  readonly sessions: readonly SessionRow[] | undefined;
  /** What merged, where Klyro knows. */
  readonly shipped: ShippedView | undefined;
  /** A track's name as the page shows it. */
  readonly nameOn: (ref: string) => string;
  readonly expanded: ReturnType<typeof useExpandedStages>;
  /** What a search found, over all tracks; undefined while there is none. */
  readonly found: Found<FoundStage> | undefined;
  readonly paging: Paging;
}

/** The Board on a phone: a track picker, then the stages under each other, over all tracks or the picked one. During a search, only what it found; the pick is kept. */
export function PhoneBoard({ view, sessions, shipped, nameOn, expanded, found, paging, ...cards }: PhoneBoardProps) {
  const { canAct } = useActions();
  const names = useTrackNames();
  /** The ref of the picked track; undefined is all of them. */
  const [pick, setPick] = useState<string>();
  const { tracks } = view;
  const picked = pick === undefined ? undefined : tracks.find((t) => sameRef(t.ref, pick));
  // Set while rendering: a track that left the answer is not picked again when it comes back.
  if (pick !== undefined && picked === undefined) setPick(undefined);
  const now = Date.parse(view.at);
  const noSessions = view.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={view.sessionsError} />;
  if (found !== undefined) {
    const stages = found.groups.map((stage) => {
      const key = `phone ${stage.id}`;
      return (
        <PhoneStage key={stage.id} stage={stage}>
          <FoundCards id={stage.id} found={stage.cards} trackOf={tracks.length > 1 ? nameOn : undefined} presses={paging.of(key)} onMore={() => paging.more(key)} now={now} {...cards} />
        </PhoneStage>
      );
    });
    return (
      <div className="now-phone">
        {tracks.length > 0 && noSessions !== false && <div className="now-aside">{noSessions}</div>}
        {placed(stages, <TriageGroup key="triage" triage={view.triage} shown={found.pulls} />, found)}
      </div>
    );
  }
  if (tracks.length === 0) {
    return (
      <div className="now-phone now-aside">
        <EmptyState title="No tracks yet. Add a parent issue to run it as a track." action={canAct ? <AddTrack /> : undefined} />
        <TriageGroup triage={view.triage} />
      </div>
    );
  }

  const shown = picked === undefined ? tracks : [picked];
  const stages = phoneStagesOf(shown, view.needsYou);
  const merged = lastMerged(shipped, ...shown.map((t) => t.ref));
  return (
    <div className="now-phone">
      <Select
        className="now-picker"
        label="Track"
        value={picked?.ref ?? ""}
        options={[{ value: "", label: "All tracks" }, ...trackOptions(tracks.map((t) => t.ref), names)]}
        onChange={(value) => setPick(value === "" ? undefined : value)}
      />
      <div className="now-aside">
        {noSessions}
        {shown.map((t) => (
          <Unread key={t.ref} board={t} name={picked === undefined ? nameOn(t.ref) : undefined} />
        ))}
        {picked !== undefined && (
          <a className="now-issue-link" href={picked.url} title={`${picked.ref} ${picked.title}`} target="_blank" rel="noreferrer">
            Open its issue
          </a>
        )}
      </div>
      {stages.map((stage) => {
        // What is expanded is kept for each pick apart; the rows' keys start with a ref.
        const key = `phone ${picked?.ref ?? "all"} ${stage.id}`;
        return (
          <PhoneStage key={stage.id} stage={stage}>
            <StageCards
              id={stage.id}
              stage={stage}
              trackOf={picked === undefined && tracks.length > 1 ? nameOn : undefined}
              expanded={expanded.of(key)}
              onChange={(next) => expanded.set(key, next)}
              merged={stage.id === "shipped" ? merged : undefined}
              now={now}
              {...cards}
            />
          </PhoneStage>
        );
      })}
      {stages.length === 0 && !shown.some(unknownStages) && <p className="muted">No tickets.</p>}
      {picked === undefined && <TriageGroup triage={view.triage} />}
      {picked === undefined ? (
        <AllTracks jobs={view.jobs} lines={tracks.flatMap((board) => {
          const said = standstill({ board, sessions, now });
          return said === undefined ? [] : [{ ref: board.ref, text: `${nameOn(board.ref)}: ${said}` }];
        })} />
      ) : (
        // Keyed by its track, so that no button of one track becomes another's.
        <TrackButtons key={picked.ref} board={picked} name={nameOn(picked.ref)} sessions={sessions} now={now} />
      )}
    </div>
  );
}

function PhoneStage({ stage, children }: { stage: Pick<Stage, "name" | "cards">; children: ReactNode }) {
  const id = useId();
  return (
    <section className="now-stage" aria-labelledby={id}>
      <h2 id={id}>
        {stage.name}
        {stage.cards.length > 0 && <> <span className="now-number">{stage.cards.length}</span></>}
      </h2>
      {children}
    </section>
  );
}

/** Which tracks stand still, and what the owner can do for all of them. */
function AllTracks({ jobs, lines }: { readonly jobs: NowView["jobs"]; readonly lines: ReadonlyArray<{ readonly ref: string; readonly text: string }> }) {
  const { canAct } = useActions();
  const id = useId();
  if (lines.length === 0 && !canAct) return null;
  return (
    <section className="now-aside" aria-labelledby={id}>
      <h2 id={id}>Tracks</h2>
      {lines.map(({ ref, text }) => (
        <p key={ref}>{text}</p>
      ))}
      <Jobs jobs={jobs} />
      {canAct && (
        <div className="now-add">
          <AddTrack />
        </div>
      )}
    </section>
  );
}
