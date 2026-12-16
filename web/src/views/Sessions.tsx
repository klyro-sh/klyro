import type { SessionRow } from "../../../src/web/shared";
import { activityText } from "../../../src/web/shared";
import { terminalLink } from "../../../src/web/shared-actions";
import { useActions } from "../action-dialog";
import { specs } from "../action-specs";
import { ago } from "../api";
import { Badge, type BadgeTone, Button, EmptyState, Table, type TableColumn } from "../components";
import { RelatedBar } from "../related";
import "./sessions.css";

const GOOD: ReadonlySet<string> = new Set(["running", "working"]);
const WARN: ReadonlySet<string> = new Set(["needs-trust", "needs-attention", "waiting-permission", "waiting-input", "waiting-manager", "idle", "retrying"]);
const BAD: ReadonlySet<string> = new Set(["quiet", "stalled"]);

/** A session state's badge tone: good while it works, warn while it waits on someone, bad when it went quiet. */
function toneOf(state: string): BadgeTone {
  if (GOOD.has(state)) return "good";
  if (WARN.has(state)) return "warn";
  if (BAD.has(state)) return "bad";
  return "neutral";
}

/** What the State column says: what the session does, when known, else what tmux says. */
function stateOf(s: SessionRow, now: number): { label: string; tone: BadgeTone } {
  if (s.activity === undefined || s.state === "exited" || s.state === "gone") return { label: s.state, tone: toneOf(s.state) };
  return { label: activityText(s.activity, now), tone: toneOf(s.activity.state) };
}

/** The session table, shared by the Now view and the Sessions view, where a session's name picks the terminal shown. */
export function SessionTable({
  caption,
  sessions,
  now = Date.now(),
  selected,
  onSelect,
}: {
  /** Names the table and its scroll region; hidden on screen. */
  caption: string;
  sessions: readonly SessionRow[];
  now?: number;
  selected?: string | undefined;
  onSelect?: (name: string) => void;
}) {
  const { canAct } = useActions();
  if (sessions.length === 0) return <EmptyState title="No sessions are running." />;
  const columns: TableColumn<SessionRow>[] = [
    {
      key: "session",
      header: "Session",
      render: (s) =>
        onSelect !== undefined ? (
          <Button variant="secondary" size="sm" className="session-pick" aria-pressed={s.name === selected} onClick={() => onSelect(s.name)}>
            <code title={s.attach}>{s.name}</code>
          </Button>
        ) : (
          <code title={s.attach}>{s.name}</code>
        ),
    },
    { key: "role", header: "Role", render: (s) => s.role },
    { key: "issue", header: "Issue", render: (s) => s.ref },
    {
      key: "state",
      header: "State",
      render: (s) => {
        const state = stateOf(s, now);
        return <Badge tone={state.tone}>{state.label}</Badge>;
      },
    },
    { key: "started", header: "Started", render: (s) => ago(s.startedAt) },
    { key: "related", header: "Related", render: (s) => <RelatedBar links={s.related} label={`Related to ${s.name}`} /> },
  ];
  if (canAct) columns.push({ key: "actions", header: "Actions", render: (s) => <SessionActions session={s} /> });
  return <Table caption={caption} captionHidden columns={columns} rows={sessions} rowKey={(s) => s.name} />;
}

/** What the owner can do with one session: the same as `klyro session …` in a terminal. */
function SessionActions({ session }: { session: SessionRow }) {
  const { ask } = useActions();
  const live = session.state !== "exited" && session.state !== "gone";
  const label = (what: string) => `${what} ${session.name}`;
  return (
    <span className="session-actions">
      {live && (
        <a className="session-terminal-link" href={terminalLink(session.name)} aria-label={label("Open terminal for")}>
          Open terminal
        </a>
      )}
      {session.state !== "gone" && (
        <Button variant="secondary" size="sm" aria-label={label("Peek at")} onClick={() => ask(specs.peek(session.name))}>
          Peek
        </Button>
      )}
      {live && (
        <Button variant="secondary" size="sm" aria-label={label("Send a message to")} onClick={() => ask(specs.send(session.name))}>
          Send
        </Button>
      )}
      {live && (
        <Button variant="secondary" size="sm" aria-label={label("Choose an option in")} onClick={() => ask(specs.choose(session.name))}>
          Choose
        </Button>
      )}
      <Button variant="danger" size="sm" aria-label={label("Stop")} onClick={() => ask(specs.stop(session.name, session.role === "worker"))}>
        Stop
      </Button>
    </span>
  );
}
