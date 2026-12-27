import { type ReactNode, useId, useState } from "react";
import type { ActionResult, FindingRow, FrictionRow, ImproveView, MemoryDigestRepo, MemoryDigestView, TriageRunRow } from "../../../src/web/shared-admin";
import { EXPIRED_SHOWN_DAYS, FINDINGS_SHOWN, HEALTH_COMMANDS } from "../../../src/web/shared-admin";
import { actionCommand } from "../../../src/web/shared-actions";
import type { RelatedLink } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { ago, api } from "../api";
import { Badge, Button, Card, EmptyState, ErrorState, FactList, LoadingState, Table, type TableColumn } from "../components";
import { dayOf } from "../day";
import { RelatedBar } from "../related";
import { usePoll } from "../usePoll";
import { settingHref } from "./settings/areas";
import "./improve.css";

type RunAction = "scorecard" | "triage" | "triage-resume";

/** What the tab's two buttons need: which action is on its way, and how to start one. */
interface Does {
  readonly busy: RunAction | undefined;
  readonly run: (action: RunAction) => Promise<void>;
}

/**
 * The self-improvement loop, what waits first: how many problems wait for the
 * triage and what its last run did, what got in the sessions' way (the
 * friction log), the findings sessions noticed outside their tickets, and the
 * weekly scorecard and the newest daily memory digest behind their own Open.
 */
export function Improve() {
  // Reading what the triage spent walks its transcripts, so this view is read again when its files change, and polled only while the stream is down.
  const polled = usePoll(() => api<ImproveView>("/api/improve"), 300_000, { on: ["improve", "config"] });
  // A new digest lands in reports/ (changed: improve); config covers memoryDigest.enabled.
  const digest = usePoll(() => api<MemoryDigestView>("/api/improve/memory-digest"), 300_000, { on: ["improve", "config"] });
  const [result, setResult] = useState<ActionResult>();
  const [busy, setBusy] = useState<RunAction>();

  const run = async (action: RunAction) => {
    setBusy(action);
    try {
      setResult(await api<ActionResult>("/api/health/run", { action }));
      await polled.reload();
    } catch (e) {
      setResult({ command: HEALTH_COMMANDS[action], ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(undefined);
    }
  };

  const data = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h2>{data === undefined ? "Improve" : waitingTitle(data.pending)}</h2>
      </div>
      {polled.error !== undefined && data === undefined && <ErrorState message={`Could not load: ${polled.error}`} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && <Triage data={data} busy={busy} run={run} />}
      {result !== undefined && <Output result={result} />}
      {data !== undefined && (
        <>
          <Friction data={data} />
          <Findings rows={data.findings} error={data.findingsError} expired={data.expired?.count ?? 0} />
          <section aria-labelledby="improve-reports">
            <h3 id="improve-reports">Reports</h3>
            <Scorecard scorecard={data.scorecard} busy={busy} run={run} />
            <MemoryDigest data={digest.data} error={digest.error} />
          </section>
        </>
      )}
    </section>
  );
}

/** What waits, as the tab's heading. */
function waitingTitle(pending: number): string {
  if (pending === 0) return "Nothing waits for triage";
  return pending === 1 ? "One problem waits for triage" : `${pending} problems wait for triage`;
}

/** The newest run, the stop rule, and the one primary button of the tab. */
function Triage({ data, busy, run }: Does & { data: ImproveView }) {
  const { paused, idleRuns, stopAfter } = data.triage;
  const action = paused ? "triage-resume" : "triage";
  return (
    <>
      <p className="improve-intro">{lastRun(data.runs[0])}</p>
      <p className="improve-intro muted">
        {paused
          ? `Paused by its stop rule: the last ${idleRuns} runs fixed nothing and opened no PR or issue.`
          : stopAfter === 0
            ? "Its stop rule is off."
            : `It pauses after ${stopAfter} runs in a row that act on nothing (${idleRuns} so far).`}
      </p>
      {!data.enabled && (
        <p className="notice">
          The triage and the scorecard are off (selfImprovement.enabled). Turn them on in <a href={settingHref("selfImprovement.enabled")}>Settings, Housekeeping</a>.
        </p>
      )}
      <div className="improve-start">
        {/* Busy for either: a resume that lands turns this button into Start triage before it is done. */}
        <Button variant="primary" busy={busy === "triage" || busy === "triage-resume"} disabled={busy !== undefined} onClick={() => void run(action)}>
          {paused ? "Resume triage" : "Start triage"}
        </Button>
        <code className="command">{HEALTH_COMMANDS[action]}</code>
      </div>
    </>
  );
}

/** What a run did per outcome, in the order the line names them. */
const OUTCOMES: ReadonlyArray<readonly [outcome: string, one: string, many: (n: number) => string]> = [
  ["fixed", "fixed one", (n) => `fixed ${n}`],
  ["pr", "opened one pull request", (n) => `opened ${n} pull requests`],
  ["issue", "opened one issue", (n) => `opened ${n} issues`],
  ["duplicate", "closed one as a duplicate", (n) => `closed ${n} as duplicates`],
  ["declined", "declined one", (n) => `declined ${n}`],
];

/** One sentence about the newest run: when, what it did and how many requests it took. */
function lastRun(run: TriageRunRow | undefined): string {
  if (run === undefined) return "No triage runs yet.";
  const did = OUTCOMES.flatMap(([outcome, one, many]) => {
    const n = run.handled[outcome] ?? 0;
    return n > 0 ? [n === 1 ? one : many(n)] : [];
  });
  const last = did.pop();
  const what = last === undefined ? "handled nothing" : did.length === 0 ? last : `${did.join(", ")} and ${last}`;
  const requests = run.usage?.requests;
  const spent = requests === undefined ? "; what it spent is not known" : requests === 1 ? ", for one request" : `, for ${requests} requests`;
  return `The last run, ${ago(run.startedAt)}, ${what}${spent}.`;
}

/** What the last action ran and printed. */
function Output({ result }: { result: ActionResult }) {
  return (
    <div role="status" aria-live="polite">
      <Card>
        <p className={result.ok ? undefined : "status error"}>
          {result.ok ? "Ran" : "Failed"}: <code>{result.command}</code>
        </p>
        {result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
      </Card>
    </div>
  );
}

/** Whether an entry still waits for the triage; an `expected` one never does. */
const waits = (row: FrictionRow) => row.handled === undefined && row.status !== "expected";

/** The friction log: what waits is open to read, what was handled and the triage's runs are one click away. */
function Friction({ data }: { data: ImproveView }) {
  const waiting = data.friction.filter(waits);
  const handled = data.friction.filter((row) => !waits(row));
  // The server sends only the newest entries, but counts every one that waits.
  const older = data.pending - waiting.length;
  return (
    <section aria-labelledby="improve-friction">
      <h3 id="improve-friction">What got in the way</h3>
      {waiting.length > 0 && <Entries rows={waiting} labelledBy="improve-friction" />}
      {waiting.length === 0 && older <= 0 && <EmptyState title="Nothing waits for triage." />}
      {older > 0 && (
        <p className="muted">
          {older === 1 ? "One older one is" : `${older} older ones are`} not listed here; <code>klyro friction list --pending</code> prints them all.
        </p>
      )}
      {handled.length > 0 && (
        <details className="improve-group improve-handled">
          <summary id="improve-handled">Handled entries ({handled.length})</summary>
          <Entries rows={handled} labelledBy="improve-handled" />
        </details>
      )}
      {data.runs.length > 0 && (
        <details className="improve-group improve-runs">
          <summary>Triage runs ({data.runs.length})</summary>
          <Table caption="Triage runs" captionHidden rows={data.runs} rowKey={(r) => r.startedAt} columns={RUN_COLUMNS} />
        </details>
      )}
    </section>
  );
}

/** A field of the log as it is shown: `-` is how the log writes an empty one. */
const shownText = (text: string) => (text === "-" ? "" : text);

/** The log's time, "YYYY-MM-DD HH:MM[:SS]" in UTC with no zone, as an ISO time; undefined for anything else. */
function logTime(at: string): string | undefined {
  const parts = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(at);
  if (parts === null) return undefined;
  const iso = `${parts[1]}T${parts[2]}Z`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

/** Entries of the friction log. A session wrote their text, so all of it is React text. */
function Entries({ rows, labelledBy }: { rows: readonly FrictionRow[]; labelledBy: string }) {
  return (
    <ul className="improve-list" aria-labelledby={labelledBy}>
      {rows.map((row) => (
        <li key={row.id}>
          <Entry row={row} />
        </li>
      ))}
    </ul>
  );
}

function Entry({ row }: { row: FrictionRow }) {
  const time = logTime(row.at);
  const workaround = shownText(row.workaround);
  const cause = shownText(row.cause);
  const detail = shownText(row.detail);
  return (
    <>
      <p>{row.what}</p>
      <p className="muted small">
        {time === undefined ? row.at : <time dateTime={time}>{ago(time)}</time>}
        {workaround !== "" && ` · ${workaround}`}
        {cause !== "" && ` · Cause: ${cause}`}
      </p>
      {row.handled !== undefined ? (
        <p className="small">
          <Badge tone="good">{row.handled.outcome}</Badge> {shownText(row.handled.detail)}
        </p>
      ) : (
        !waits(row) && (
          <p className="small">
            <Badge tone="neutral">expected</Badge>
          </p>
        )
      )}
      <details className="improve-more">
        <summary aria-label={`More about ${row.id}`}>More</summary>
        <FactList
          facts={[
            { label: "Id", value: <code>{row.id}</code> },
            { label: "Time", value: time === undefined ? row.at : `${row.at} UTC` },
            { label: "Session", value: row.session },
            { label: "Status", value: row.status },
            ...(detail !== "" ? [{ label: "Detail", value: detail }] : []),
          ]}
        />
      </details>
    </>
  );
}

const RUN_COLUMNS: readonly TableColumn<TriageRunRow>[] = [
  { key: "started", header: "Started", render: (r) => new Date(r.startedAt).toLocaleString() },
  { key: "waited", header: "Waited", render: (r) => r.pending },
  {
    key: "handled",
    header: "Handled",
    render: (r) => {
      const handled = Object.entries(r.handled)
        .filter(([, n]) => n > 0)
        .map(([outcome, n]) => `${n} ${outcome}`);
      return handled.length === 0 ? "none" : handled.join(", ");
    },
  },
  {
    key: "spent",
    header: "Spent",
    render: (r) =>
      r.usage === undefined ? "unknown" : `${r.usage.requests} requests, ${r.usage.inputTokens.toLocaleString()} in, ${r.usage.outputTokens.toLocaleString()} out`,
  },
];

/** A finding's links that lead off this page: its own row (kind `finding`) and links that are missing are left out, since the row already says what they would. */
function findingLinks(links: readonly RelatedLink[] | undefined): RelatedLink[] {
  return (links ?? []).filter((l) => l.kind !== "finding" && l.href !== undefined);
}

/**
 * The open findings, each with Make a ticket and Dismiss, which go through the
 * action dialog and the same code as `klyro finding promote` and `dismiss`.
 * Their text was written by a session, so it is shown only as text.
 */
function Findings({ rows, error, expired }: { rows: readonly FindingRow[]; error: string | undefined; expired: number }) {
  const shown = rows.slice(0, FINDINGS_SHOWN);
  const more = rows.length - shown.length;
  return (
    <section aria-labelledby="improve-findings">
      <h3 id="improve-findings">Findings to promote</h3>
      {error !== undefined && <ErrorState message={error} />}
      {rows.length === 0 ? (
        error === undefined && <EmptyState title="No open findings." />
      ) : (
        <ul className="improve-list" aria-labelledby="improve-findings">
          {shown.map((row) => (
            <li key={row.id} className="improve-row">
              <Finding row={row} tracksFailed={error !== undefined} />
            </li>
          ))}
        </ul>
      )}
      {more > 0 && (
        <p className="muted">
          {more} more open finding{more === 1 ? " is" : "s are"} not listed here; <code>klyro finding list</code> prints them all.
        </p>
      )}
      {expired > 0 && (
        <p className="muted">
          Klyro closed {expired} old finding{expired === 1 ? "" : "s"} in the last {EXPIRED_SHOWN_DAYS} days: {expired === 1 ? "one session saw it once" : "one session saw each of them once"}.{" "}
          <code>klyro finding list --all</code> shows {expired === 1 ? "it" : "them"}.
        </p>
      )}
    </section>
  );
}

function Finding({ row, tracksFailed }: { row: FindingRow; tracksFailed: boolean }) {
  return (
    <>
      <div className="improve-text">
        <p>{row.what}</p>
        <p className="muted small">
          <Seen row={row} /> · <code>{row.id}</code> · <code>{row.where}</code> · {row.repo} · {row.priority}
        </p>
        {row.promotion !== undefined && (
          <p className="small">
            <Badge tone="neutral">Promotion unfinished</Badge> {row.promotion.issue ?? "no issue yet"} on {row.promotion.track}; to finish it:{" "}
            <code>{actionCommand({ kind: "finding-promote", id: row.id, track: row.promotion.track })}</code>
          </p>
        )}
        {row.taken !== undefined && (
          <p className="small">
            <Badge tone="neutral">In a ticket</Badge>
          </p>
        )}
        <RelatedBar links={findingLinks(row.related)} label={`Related to ${row.id}`} />
        {row.tracks.length === 0 && row.taken === undefined && !tracksFailed && (
          <p className="muted small">
            No track of {row.repo}; add one with <code>klyro track add</code>
          </p>
        )}
      </div>
      <FindingActions row={row} />
    </>
  );
}

/** How often a finding was reported, and on which days. */
function Seen({ row }: { row: FindingRow }) {
  const now = new Date();
  const [first, last] = [dayOf(row.firstSeen, now), dayOf(row.lastSeen, now)];
  return (
    <>
      {row.seen === 1 ? "Seen once, " : `Seen ${row.seen} times, `}
      {first !== last && (
        <>
          <time dateTime={row.firstSeen} title={row.firstSeen}>
            {first}
          </time>
          {" to "}
        </>
      )}
      <time dateTime={row.lastSeen} title={row.lastSeen}>
        {last}
      </time>
    </>
  );
}

/** A finding's buttons, each opening the action dialog. The id is in their names and in the dialog, so the owner sees which one it is. */
function FindingActions({ row }: { row: FindingRow }) {
  const { ask } = useActions();
  const promotion = row.promotion;
  const promote = () =>
    ask({
      title: `Make a ticket from ${row.id}`,
      text: "Opens a klyro:new issue for it in its repo, as a ticket of the track you pick.",
      fields: [{ name: "track", label: "Track", type: "select", options: row.tracks, initial: row.tracks[0] ?? "" }],
      build: (v) => (typeof v.track === "string" && v.track !== "" ? { kind: "finding-promote", id: row.id, track: v.track } : undefined),
      runLabel: "Make a ticket",
    });
  const dismiss = () =>
    ask({
      title: `Dismiss ${row.id}`,
      ...(row.taken !== undefined ? { text: `${row.taken.ticket} stays as it is.` } : promotion?.issue !== undefined ? { text: `${promotion.issue} stays open on GitHub.` } : {}),
      fields: [{ name: "reason", label: "Why it needs no work", type: "textarea" }],
      build: (v) => {
        const reason = typeof v.reason === "string" ? v.reason.trim() : "";
        return reason !== "" ? { kind: "finding-dismiss", id: row.id, reason } : undefined;
      },
      runLabel: "Dismiss",
    });
  return (
    <div className="improve-actions">
      {row.tracks.length > 0 && (
        <Button variant="text" aria-label={`Make a ticket: ${row.id}`} onClick={promote}>
          Make a ticket
        </Button>
      )}
      <Button variant="text" aria-label={`Dismiss: ${row.id}`} onClick={dismiss}>
        Dismiss
      </Button>
    </div>
  );
}

/** One report: its name and what it is, its state, and the report itself behind Open when there is one. */
function Report({ title, about, file, action, children, open }: {
  title: string;
  about: string;
  file: string | undefined;
  action?: ReactNode;
  /** What the owner sees without opening anything: a notice, an error, or that there is none yet. */
  children?: ReactNode;
  /** The report, with the name and the class of the details that holds it. */
  open: { readonly label: string; readonly className: string; readonly body: ReactNode } | undefined;
}) {
  const id = useId();
  return (
    <section className="improve-report" aria-labelledby={id}>
      <div className="improve-row">
        <div className="improve-text">
          <h4 id={id}>{title}</h4>
          <p className="muted">{about}</p>
          {file !== undefined && <p className="muted small">{file}</p>}
        </div>
        {action !== undefined && <div className="improve-actions">{action}</div>}
      </div>
      {children}
      {open !== undefined && (
        <details className={`improve-group ${open.className}`}>
          <summary aria-label={open.label}>Open</summary>
          {open.body}
        </details>
      )}
    </section>
  );
}

function Scorecard({ scorecard, busy, run }: Does & { scorecard: ImproveView["scorecard"] }) {
  return (
    <Report
      title="Weekly scorecard"
      about="Written every week by the daily job."
      file={scorecard?.file}
      action={
        <>
          <Button variant="text" busy={busy === "scorecard"} disabled={busy !== undefined} onClick={() => void run("scorecard")}>
            Write now
          </Button>
          <code className="command">{HEALTH_COMMANDS.scorecard}</code>
        </>
      }
      open={scorecard === undefined ? undefined : { label: "Open the weekly scorecard", className: "improve-scorecard", body: <Markdown text={scorecard.text} /> }}
    >
      {scorecard === undefined && <EmptyState title="No scorecard yet; the daily job writes one each week." />}
    </Report>
  );
}

/**
 * The newest memory digest, as the server parsed it. Every value is a React
 * text child: the lines are shown as written, never read as markdown or HTML.
 */
function MemoryDigest({ data, error }: { data: MemoryDigestView | undefined; error: string | undefined }) {
  const digest = data?.digest;
  return (
    <Report
      title="Memory digest"
      about="What sessions learned, on days it changed enough."
      file={digest?.file}
      open={digest === undefined ? undefined : { label: "Open the memory digest", className: "improve-digest", body: digest.repos.map((r) => <DigestRepo key={r.repo} repo={r} />) }}
    >
      {/* As the page does: a failed poll shows only while there is nothing loaded to show. */}
      {data === undefined && (error !== undefined ? <ErrorState message={`Could not load the memory digest: ${error}`} /> : <LoadingState />)}
      {data !== undefined && !data.enabled && (
        <p className="notice">
          The memory digest is off (memoryDigest.enabled). Turn it on in <a href={settingHref("memoryDigest.enabled")}>Settings, Housekeeping</a>.
        </p>
      )}
      {data?.error !== undefined && <ErrorState message={data.error} />}
      {data !== undefined && digest === undefined && data.error === undefined && data.enabled && (
        <EmptyState title={`No memory digest yet; the daily job writes one after ${data.at} on a day a repo's memory changed enough.`} />
      )}
    </Report>
  );
}

function DigestRepo({ repo: r }: { repo: MemoryDigestRepo }) {
  return (
    <div>
      <h5>{r.repo}</h5>
      <p>
        Since {r.since}: {r.added} added, {r.retired} retired, {r.recalls} {r.recalls === 1 ? "recall" : "recalls"}.
      </p>
      {r.lines.length > 0 ? <pre className="log">{r.lines.join("\n")}</pre> : <p className="muted">No facts to list.</p>}
      {r.moreAdded > 0 && (
        <p className="muted small">
          And {r.moreAdded} more added; <code>klyro recall {r.repo} --all</code> lists them.
        </p>
      )}
      {r.moreRetired > 0 && (
        <p className="muted small">
          And {r.moreRetired} more retired; <code>klyro recall {r.repo} --all</code> lists them.
        </p>
      )}
    </div>
  );
}

/** `**bold**` spans as React nodes; the rest stays text. */
function inline(text: string): ReactNode[] {
  return text.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part));
}

/** The cells of a `| a | b |` row. */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

/** The scorecard's markdown as headings (h5, under the report's own h4), lists, tables and paragraphs; no HTML from the file is ever used. */
function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let rows: string[] = [];
  const flush = () => {
    if (list.length > 0) {
      const items = list;
      list = [];
      blocks.push(
        <ul key={blocks.length}>
          {items.map((item, i) => (
            <li key={i}>{inline(item)}</li>
          ))}
        </ul>,
      );
    }
    if (rows.length > 0) {
      const [head = [], ...body] = rows.filter((r) => !/^\|?\s*:?-{2,}/.test(r.trim())).map(cells);
      rows = [];
      blocks.push(
        <table key={blocks.length}>
          <thead>
            <tr>
              {head.map((c, i) => (
                <th key={i}>{inline(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>
                {row.map((c, i) => (
                  <td key={i}>{inline(c)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
    }
  };
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("|")) {
      if (list.length > 0) flush();
      rows.push(line);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item !== null) {
      if (rows.length > 0) flush();
      list.push(item[1] ?? "");
      continue;
    }
    flush();
    if (heading !== null) blocks.push(<h5 key={blocks.length}>{inline(heading[2] ?? "")}</h5>);
    else if (line.trim() !== "") blocks.push(<p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <>{blocks}</>;
}
