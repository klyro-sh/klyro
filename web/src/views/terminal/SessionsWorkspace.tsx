import { useEffect, useState } from "react";
import type { SessionRow, SessionsResponse } from "../../../../src/web/shared";
import { activityText } from "../../../../src/web/shared";
import { read } from "../../api";
import { Button, EmptyState, ErrorState, LoadingState } from "../../components";
import { useTrackNames } from "../../track-names";
import { usePoll } from "../../usePoll";
import { SessionTable } from "../Sessions";
import { LiveTerminal } from "./LiveTerminal";
import { ScreenView } from "./ScreenView";
import { chooseSession, groupByTrack, paneLinks, STORED_SESSION } from "./protocol";
import "./terminal.css";

function stored(): string | null {
  try {
    return localStorage.getItem(STORED_SESSION);
  } catch {
    return null;
  }
}

/**
 * The Sessions page: the sessions by track on the left, the chosen one's
 * terminal on the right. The choice is `?session=<name>`, remembered for the
 * next visit.
 */
export function SessionsWorkspace({ remote }: { remote: boolean }) {
  const polled = usePoll(() => read<SessionsResponse>("/api/sessions"), 15_000, { on: ["session", "sessions"], always: true });
  const data = polled.data;
  const { nameOf, withRef } = useTrackNames();
  // Chosen once the list is in: a ?session= or remembered name that is not listed is not opened.
  const [selected, setSelected] = useState<string | undefined>();
  const [chosen, setChosen] = useState(false);

  useEffect(() => {
    if (chosen || data === undefined) return;
    setChosen(true);
    setSelected(chooseSession(data.sessions, location.search, stored()));
  }, [data, chosen]);

  const select = (name: string) => {
    setChosen(true);
    setSelected(name);
    try {
      localStorage.setItem(STORED_SESSION, name);
    } catch {
      // Private mode: the choice lasts for this visit only.
    }
    history.replaceState(null, "", `/sessions?session=${encodeURIComponent(name)}`);
  };

  const row = data?.sessions.find((s) => s.name === selected);
  return (
    <section className="view sessions-workspace">
      <div className="sessions-list">
        <div className="view-head">
          <h1>Sessions</h1>
        </div>
        {polled.error !== undefined && <ErrorState title="Could not load sessions" message={polled.error} onRetry={polled.reload} />}
        {data === undefined && polled.error === undefined && <LoadingState />}
        {data?.error !== undefined && <ErrorState title="Could not list sessions" message={data.error} />}
        {data !== undefined && data.sessions.length === 0 && <SessionTable caption="Sessions" sessions={[]} />}
        {data !== undefined &&
          groupByTrack(data.sessions).map((group) => (
            <div key={group.track ?? ""} className="session-group">
              <h3 title={group.track}>{group.track === undefined ? "No track" : nameOf(group.track)}</h3>
              <SessionTable caption={`Sessions of ${group.track === undefined ? "no track" : withRef(group.track)}`} sessions={group.sessions} selected={selected} onSelect={select} />
            </div>
          ))}
      </div>
      <div className="session-pane">
        {selected === undefined ? (
          <EmptyState title="Pick a session to see its terminal." />
        ) : (
          <>
            <PaneBar name={selected} row={row} />
            {remote ? <ScreenView key={selected} name={selected} /> : <LiveTerminal key={selected} name={selected} />}
          </>
        )}
      </div>
    </section>
  );
}

function PaneBar({ name, row }: { name: string; row: SessionRow | undefined }) {
  const [copied, setCopied] = useState(false);
  const links = row === undefined ? {} : paneLinks(row);
  const attach = row?.attach ?? `klyro session attach ${name}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(attach);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      setCopied(false);
    }
  };
  const state = row === undefined ? "not listed" : row.activity !== undefined && row.state !== "exited" && row.state !== "gone" ? activityText(row.activity, Date.now()) : row.state;
  return (
    <div className="pane-bar" aria-label="Session">
      <code className="pane-name">{name}</code>
      {row !== undefined && <span className="muted">{row.role}</span>}
      {links.issue !== undefined && (
        <a href={links.issue} target="_blank" rel="noopener noreferrer">
          {row?.ref}
        </a>
      )}
      {links.pr !== undefined && (
        <a href={links.pr} target="_blank" rel="noopener noreferrer">
          Pull request
        </a>
      )}
      <span className="pane-state">{state}</span>
      <Button variant="secondary" size="sm" title={attach} onClick={() => void copy()}>
        {copied ? "Copied" : "Copy attach command"}
      </Button>
    </div>
  );
}
