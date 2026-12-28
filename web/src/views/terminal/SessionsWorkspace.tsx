import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { trackerName } from "../../../../src/refs";
import { launchedText, type SessionRow, type SessionsResponse } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { ago, read } from "../../api";
import { Button, EmptyState, ErrorState, LinkButton, ListDetail, ListRow, LoadingState, Menu, type MenuItem, useChosen, useToast } from "../../components";
import { useTrackNames } from "../../track-names";
import { usePoll } from "../../usePoll";
import { useNarrow } from "../../narrow";
import { LiveTerminal } from "./LiveTerminal";
import { ScreenView } from "./ScreenView";
import { SessionField, useSessionDraft } from "./SessionField";
import { chooseSession, groupByTrack, paneLinks, PHONE_QUERY, sessionEnded, sessionLabel, sessionState, sessionTitle, STORED_SESSION, workersLine } from "./protocol";
import "./terminal.css";

function stored(): string | null {
  try {
    return localStorage.getItem(STORED_SESSION);
  } catch {
    return null;
  }
}

function remember(name: string): void {
  try {
    localStorage.setItem(STORED_SESSION, name);
  } catch {
    // Private mode: the choice lasts for this visit only.
  }
}

const onPhone = () => typeof matchMedia === "function" && matchMedia(PHONE_QUERY).matches;

/**
 * Which session is open. A choice is `?session=<name>`, which any link can set, so it opens only once it is listed.
 * With none in the address, the session last shown opens by itself on a wide window, decided once, at the first
 * list; that one is this page's own state, and the address and the history stay as they are.
 */
function useOpenSession(data: SessionsResponse | undefined) {
  const { id, choose, close } = useChosen("session");
  const [byItself, setByItself] = useState<string | undefined>();
  const decided = useRef(false);
  /** The session that opened last: while the address names it, it stays open when it leaves the list. */
  const [opened, setOpened] = useState<string | undefined>();
  const open = id === undefined ? byItself : opened === id ? id : chooseSession(data?.sessions ?? [], id, null);

  useEffect(() => {
    if (decided.current || data === undefined || data.error !== undefined) return;
    decided.current = true;
    if (id === undefined && !onPhone()) setByItself(chooseSession(data.sessions, undefined, stored()));
  }, [data, id]);

  // Once the address names a session, leaving that one shows the list.
  useEffect(() => {
    if (id !== undefined) setByItself(undefined);
  }, [id]);

  useEffect(() => {
    setOpened(open);
    if (open !== undefined) remember(open);
  }, [open]);

  return { open, choose, close: () => (id === undefined ? setByItself(undefined) : close()) };
}

/**
 * The Sessions page: the sessions by track, each by what it works on and what it does, and the open one's terminal
 * beside them, or in their place on a phone.
 */
export function SessionsWorkspace({ remote }: { remote: boolean }) {
  const polled = usePoll(() => read<SessionsResponse>("/api/sessions"), 15_000, { on: ["session", "sessions"], always: true });
  const data = polled.data;
  const { nameOf } = useTrackNames();
  const { open, choose, close } = useOpenSession(data);
  const now = Date.now();
  /** The last answer without an error, which decides whether the open session can be written to. */
  const [listed, setListed] = useState<SessionsResponse | undefined>();
  if (data !== undefined && data.error === undefined && data !== listed) setListed(data);
  const known = listed?.sessions.find((r) => r.name === open);

  const list = (
    <>
      <div className="view-head">
        <h1>Sessions</h1>
        {data?.workers !== undefined && <span className="muted">{workersLine(data.workers)}</span>}
      </div>
      {polled.error !== undefined && <ErrorState title="Could not load sessions" message={polled.error} onRetry={polled.reload} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data?.error !== undefined && <ErrorState title="Could not list sessions" message={data.error} />}
      {data !== undefined && data.sessions.length === 0 && <EmptyState title="No sessions are running." />}
      {data !== undefined && data.sessions.length > 0 && (
        <div className="session-groups">
          {groupByTrack(data.sessions).map((group) => (
            <SessionGroup key={group.track ?? ""} track={group.track} name={group.track === undefined ? "No track" : nameOf(group.track)}>
              {group.sessions.map((s) => {
                const state = sessionState(s, now);
                return <ListRow key={s.name} title={sessionTitle(s)} meta={state.words} dot={state.dot} chosen={s.name === open} onClick={() => choose(s.name)} />;
              })}
            </SessionGroup>
          ))}
        </div>
      )}
    </>
  );

  return (
    <section className="view">
      <ListDetail
        shape="detail"
        className="sessions-workspace"
        list={list}
        listLabel="Sessions"
        detailLabel="Session"
        detail={open !== undefined && <SessionPane key={open} name={open} rows={data?.sessions ?? []} now={now} remote={remote} running={known !== undefined && !sessionEnded(known)} />}
        empty={<EmptyState title="Pick a session to see its terminal." />}
        onClose={close}
      />
    </section>
  );
}

/** One track's sessions, a block named by its heading. A group and no landmark, since a page can have many. */
function SessionGroup({ track, name, children }: { track: string | undefined; name: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="session-group track-block" role="group" aria-labelledby={id}>
      <h2 id={id} title={track}>
        {name}
      </h2>
      <div className="session-rows">{children}</div>
    </div>
  );
}

/** The open session: its header over its terminal, then, on a phone, the keys and the field while it is `running` and may be written to. On a wide window the owner types into the terminal. */
function SessionPane({ name, rows, now, remote, running }: { name: string; rows: readonly SessionRow[]; now: number; remote: boolean; running: boolean }) {
  const { canAct } = useActions();
  const narrow = useNarrow();
  const names = useTrackNames();
  const [findRequest, setFindRequest] = useState(0);
  const row = rows.find((r) => r.name === name);
  const label = row === undefined ? name : sessionLabel(row, rows, names);
  const writable = running && canAct && !remote;
  const field = writable && narrow;
  const draft = useSessionDraft(name, writable, field);
  return (
    <div className="session-pane">
      <SessionHead name={name} row={row} now={now} onFind={remote ? undefined : () => setFindRequest((n) => n + 1)} />
      {remote ? <ScreenView name={name} label={label} /> : <LiveTerminal name={name} label={label} findRequest={findRequest} keys={field} />}
      {field && <SessionField draft={draft} />}
    </div>
  );
}

/** What the open session is and does, and what the owner can do with it. `row` is undefined once it is no longer listed. */
function SessionHead({ name, row, now, onFind }: { name: string; row: SessionRow | undefined; now: number; onFind: (() => void) | undefined }) {
  const { canAct, remote, ask } = useActions();
  const toast = useToast();
  const { nameOf } = useTrackNames();
  const links = row === undefined ? {} : paneLinks(row);
  const detail = row?.activity?.detail;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(row?.attach ?? `klyro session attach ${name}`);
      toast.show("Copied", "good");
    } catch {
      toast.show("Could not copy", "bad");
    }
  };
  const more: MenuItem[] = [];
  if (canAct && row !== undefined && row.state !== "gone") {
    // On the localhost page the live terminal beside it shows a running session's last lines.
    if (remote || sessionEnded(row)) more.push({ label: "Show the last lines", hint: "The end of its screen, as plain text.", onSelect: () => ask(specs.peek(name)) });
    if (row.state !== "exited") {
      more.push(
        { label: "Send a message", hint: "Several lines, typed into the session and submitted.", onSelect: () => ask(specs.send(name)) },
        { label: "Choose an option", hint: "Answers a numbered menu on its screen.", onSelect: () => ask(specs.choose(name)) },
      );
    }
  }
  more.push({ label: "Copy terminal command", hint: "Copies the command that opens this session in a terminal on Klyro's machine.", onSelect: () => void copy() });

  return (
    <div className="session-head">
      <div className="session-head-text">
        <h2>{row === undefined ? name : sessionTitle(row)}</h2>
        <p className="muted">
          {row === undefined ? (
            "not listed"
          ) : (
            <>
              {sessionState(row, now).words}
              {row.track !== undefined && (
                <>
                  , <span title={row.track}>{nameOf(row.track)}</span>
                </>
              )}
              , started {ago(row.startedAt, now)}
            </>
          )}
        </p>
        {row?.launchedWith !== undefined && <p className="muted">{launchedText(row.launchedWith)}</p>}
        {row?.helpers !== undefined && row.helpers.length > 0 && <p className="muted">Helpers: {row.helpers.map((h) => `${h.helper} on ${h.runtime} (${h.runs})`).join(", ")}</p>}
      </div>
      <div className="session-tools">
        {(links.issue !== undefined || links.pr !== undefined) && (
          <div className="session-tools-group">
            {links.issue !== undefined && (
              <LinkButton size="sm" to={links.issue}>
                {row?.role === "manager" ? "Track" : "Ticket"} on {trackerName(row?.ref ?? "")}
              </LinkButton>
            )}
            {links.pr !== undefined && (
              <LinkButton size="sm" to={links.pr}>
                Pull request
              </LinkButton>
            )}
          </div>
        )}
        <div className="session-tools-group">
          {onFind !== undefined && (
            <Button variant="secondary" size="sm" onClick={onFind}>
              Search terminal
            </Button>
          )}
          <Menu label="More" items={more} />
        </div>
        {canAct && row !== undefined && (
          <Button variant="danger" size="sm" onClick={() => ask(specs.stop(name, row.role === "worker"))}>
            Stop session
          </Button>
        )}
      </div>
      {detail !== undefined && detail !== "" && <p className="session-detail">{detail}</p>}
    </div>
  );
}
