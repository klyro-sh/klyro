import { type ReactNode, useState } from "react";
import type { ActionResult, FindingRow, FrictionRow, ImproveView, MemoryDigestView, TriageRunRow } from "../../../src/web/shared-admin";
import { FINDINGS_SHOWN, HEALTH_COMMANDS } from "../../../src/web/shared-admin";
import { actionCommand } from "../../../src/web/shared-actions";
import type { RelatedLink } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, Card, Checkbox, EmptyState, ErrorState, LoadingState, Table, type TableColumn } from "../components";
import { RelatedBar } from "../related";
import { usePoll } from "../usePoll";
import { settingHref } from "./settings/areas";

/**
 * The self-improvement loop: what slowed sessions down (the friction log),
 * what the daily triage did with it and what that cost, the findings
 * sessions noticed outside their tickets, the weekly scorecard, and the
 * newest daily memory digest.
 */
export function Improve() {
  // Reading what the triage spent walks its transcripts, so this view is read again when its files change, and polled only while the stream is down.
  const polled = usePoll(() => api<ImproveView>("/api/improve"), 300_000, { on: ["improve", "config"] });
  // A new digest lands in reports/ (changed: improve); config covers memoryDigest.enabled.
  const digest = usePoll(() => api<MemoryDigestView>("/api/improve/memory-digest"), 300_000, { on: ["improve", "config"] });
  const [result, setResult] = useState<ActionResult>();
  const [busy, setBusy] = useState(false);
  const [showHandled, setShowHandled] = useState(false);

  const run = async (action: "scorecard" | "triage" | "triage-resume") => {
    setBusy(true);
    try {
      setResult(await api<ActionResult>("/api/health/run", { action }));
      await polled.reload();
    } catch (e) {
      setResult({ command: HEALTH_COMMANDS[action], ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(false);
    }
  };

  const data = polled.data;
  const rows = data?.friction.filter((f) => showHandled || f.handled === undefined) ?? [];
  return (
    <section className="view">
      <div className="view-head">
        <h1>Improve</h1>
      </div>
      {result !== undefined && (
        <div role="status" aria-live="polite">
          <Card>
            <p className={result.ok ? undefined : "status error"}>
              {result.ok ? "Ran" : "Failed"}: <code>{result.command}</code>
            </p>
            {result.lines.length > 0 && <pre className="log">{result.lines.join("\n")}</pre>}
          </Card>
        </div>
      )}
      {polled.error !== undefined && data === undefined && <ErrorState message={`Could not load: ${polled.error}`} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <>
          {!data.enabled && <p className="notice">The triage and the scorecard are off (selfImprovement.enabled). Turn them on in <a href={settingHref("selfImprovement.enabled")}>Settings, Feedback</a>.</p>}
          <section aria-labelledby="triage">
            <h2 id="triage">Triage</h2>
            <Card>
              <p>
                {data.pending} friction entr{data.pending === 1 ? "y waits" : "ies wait"}.{" "}
                {data.triage.paused
                  ? `Paused by its stop rule: the last ${data.triage.idleRuns} runs fixed nothing and opened no PR or issue.`
                  : data.triage.stopAfter === 0
                    ? "Its stop rule is off."
                    : `It pauses after ${data.triage.stopAfter} runs in a row that act on nothing (${data.triage.idleRuns} so far).`}
              </p>
              <p className="inline">
                {data.triage.paused ? (
                  <Action label="Resume the triage" action="triage-resume" busy={busy} run={run} />
                ) : (
                  <Action label="Start the triage now" action="triage" busy={busy} run={run} />
                )}
              </p>
            </Card>
            <Runs runs={data.runs} />
          </section>

          <section aria-labelledby="friction">
            <h2 id="friction">Friction log</h2>
            <Checkbox label="Show handled entries" checked={showHandled} onChange={setShowHandled} />
            {rows.length === 0 ? (
              <EmptyState title={showHandled ? "The friction log is empty." : "Nothing waits for triage."} />
            ) : (
              <Table caption="Friction log entries" captionHidden rows={rows} rowKey={(f) => f.id} columns={FRICTION_COLUMNS} />
            )}
          </section>

          <Findings rows={data.findings} error={data.findingsError} />

          <section aria-labelledby="scorecard">
            <h2 id="scorecard">Scorecard</h2>
            <p className="inline">
              <Action label="Write the scorecard now" action="scorecard" busy={busy} run={run} />
            </p>
            {data.scorecard === undefined ? (
              <EmptyState title="No scorecard yet; the daily job writes one each week." />
            ) : (
              <article aria-label="Latest scorecard">
                <Card>
                  <p className="muted small">{data.scorecard.file}</p>
                  <Markdown text={data.scorecard.text} />
                </Card>
              </article>
            )}
          </section>

          <MemoryDigest data={digest.data} error={digest.error} />
        </>
      )}
    </section>
  );
}

/**
 * The newest memory digest, as the server parsed it. Every value is a React
 * text child: the lines are shown as written, never read as markdown or HTML.
 */
function MemoryDigest({ data, error }: { data: MemoryDigestView | undefined; error: string | undefined }) {
  let body: ReactNode;
  // As the page does: a failed poll shows only while there is nothing loaded to show.
  if (error !== undefined && data === undefined) {
    body = <ErrorState message={`Could not load the memory digest: ${error}`} />;
  } else if (data === undefined) {
    body = <LoadingState />;
  } else {
    body = (
      <>
        {!data.enabled && <p className="notice">The memory digest is off (memoryDigest.enabled). Turn it on in <a href={settingHref("memoryDigest.enabled")}>Settings, Housekeeping</a>.</p>}
        {data.error !== undefined && <ErrorState message={data.error} />}
        {data.digest === undefined && data.error === undefined && data.enabled && (
          <EmptyState title={`No memory digest yet; the daily job writes one after ${data.at} on a day a repo's memory changed enough.`} />
        )}
        {data.digest !== undefined && (
          <article aria-label="Latest memory digest">
            <Card>
              <p className="muted small">{data.digest.file}</p>
              {data.digest.repos.map((r) => (
                <div key={r.repo}>
                  <h3>{r.repo}</h3>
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
              ))}
            </Card>
          </article>
        )}
      </>
    );
  }
  return (
    <section aria-labelledby="memory-digest">
      <h2 id="memory-digest">Memory digest</h2>
      {body}
    </section>
  );
}

function Action({ label, action, busy, run }: { label: string; action: "scorecard" | "triage" | "triage-resume"; busy: boolean; run: (a: "scorecard" | "triage" | "triage-resume") => Promise<void> }) {
  return (
    <>
      <Button variant="primary" disabled={busy} onClick={() => void run(action)}>
        {label}
      </Button>
      <code className="command">{HEALTH_COMMANDS[action]}</code>
    </>
  );
}

function Runs({ runs }: { runs: readonly TriageRunRow[] }) {
  if (runs.length === 0) return <EmptyState title="No triage runs yet." />;
  return <Table caption="Triage runs" captionHidden rows={runs} rowKey={(r) => r.startedAt} columns={RUN_COLUMNS} />;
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

const shownText = (text: string) => (text === "-" ? "" : text);

const FRICTION_COLUMNS: readonly TableColumn<FrictionRow>[] = [
  {
    key: "entry",
    header: "Entry",
    render: (row) => (
      <>
        <code>{row.id}</code>
        <div className="muted small">
          {row.at} · {row.session}
        </div>
      </>
    ),
  },
  { key: "what", header: "What failed", render: (row) => row.what },
  {
    key: "workaround",
    header: "Workaround and cause",
    render: (row) => (
      <>
        {shownText(row.workaround)}
        {shownText(row.cause) !== "" && <div className="muted small">cause: {row.cause}</div>}
      </>
    ),
  },
  {
    key: "outcome",
    header: "Outcome",
    render: (row) =>
      row.handled !== undefined ? (
        <>
          <Badge tone="good">{row.handled.outcome}</Badge> {row.handled.detail}
        </>
      ) : (
        <Badge tone="neutral">{row.status}</Badge>
      ),
  },
];

/** A finding's links that lead off this page: its own row (kind `finding`) and links that are missing are left out, since the row already says what they would. */
function findingLinks(links: readonly RelatedLink[] | undefined): RelatedLink[] {
  return (links ?? []).filter((l) => l.kind !== "finding" && l.href !== undefined);
}

/**
 * The open findings, with Promote and Dismiss, each through the action dialog
 * and the same code as `klyro finding promote` and `dismiss`. Their text was
 * written by a session, so it is shown only as text.
 */
function Findings({ rows, error }: { rows: readonly FindingRow[]; error: string | undefined }) {
  const shown = rows.slice(0, FINDINGS_SHOWN);
  const more = rows.length - shown.length;
  const columns: readonly TableColumn<FindingRow>[] = [
    {
      key: "finding",
      header: "Finding",
      render: (row) => (
        <>
          <code>{row.id}</code>
          <div className="muted small">
            {row.priority} · {row.repo}
          </div>
        </>
      ),
    },
    {
      key: "where",
      header: "Where and what",
      render: (row) => (
        <>
          <code>{row.where}</code>
          <div>{row.what}</div>
          {row.promotion !== undefined && (
            <div className="small">
              <Badge tone="neutral">Promotion unfinished</Badge> {row.promotion.issue ?? "no issue yet"} on {row.promotion.track}; to finish it:{" "}
              <code>{actionCommand({ kind: "finding-promote", id: row.id, track: row.promotion.track })}</code>
            </div>
          )}
          <RelatedBar links={findingLinks(row.related)} label={`Related to ${row.id}`} />
        </>
      ),
    },
    {
      key: "seen",
      header: "Seen",
      render: (row) => (
        <>
          {row.seen === 1 ? "once" : `${row.seen} times`}
          <div className="muted small">{row.firstSeen === row.lastSeen ? row.firstSeen : `${row.firstSeen} to ${row.lastSeen}`}</div>
        </>
      ),
    },
    { key: "actions", header: "Actions", render: (row) => <FindingActions row={row} tracksFailed={error !== undefined} /> },
  ];
  return (
    <section aria-labelledby="findings">
      <h2 id="findings">Findings</h2>
      {error !== undefined && <ErrorState message={error} />}
      {rows.length === 0 ? (
        error === undefined && <EmptyState title="No open findings." />
      ) : (
        <Table caption="Open findings" captionHidden rows={shown} rowKey={(f) => f.id} columns={columns} />
      )}
      {more > 0 && (
        <p className="muted">
          {more} more open finding{more === 1 ? " is" : "s are"} not listed here; <code>klyro finding list</code> prints them all.
        </p>
      )}
    </section>
  );
}

/** A finding's Promote and Dismiss buttons, each opening the action dialog. */
function FindingActions({ row, tracksFailed }: { row: FindingRow; tracksFailed: boolean }) {
  const { ask } = useActions();
  const promotion = row.promotion;
  const promote = () =>
    ask({
      title: `Promote ${row.id}`,
      text: "Opens a klyro:new issue for it in its repo, as a ticket of the track you pick.",
      fields: [{ name: "track", label: "Track", type: "select", options: row.tracks, initial: row.tracks[0] ?? "" }],
      build: (v) => (typeof v.track === "string" && v.track !== "" ? { kind: "finding-promote", id: row.id, track: v.track } : undefined),
      runLabel: "Promote",
    });
  const dismiss = () =>
    ask({
      title: `Dismiss ${row.id}`,
      ...(promotion?.issue !== undefined ? { text: `${promotion.issue} stays open on GitHub.` } : {}),
      fields: [{ name: "reason", label: "Why it needs no work", type: "textarea" }],
      build: (v) => {
        const reason = typeof v.reason === "string" ? v.reason.trim() : "";
        return reason !== "" ? { kind: "finding-dismiss", id: row.id, reason } : undefined;
      },
      runLabel: "Dismiss",
    });
  return (
    <>
      <p className="inline">
        {row.tracks.length > 0 && (
          <Button variant="secondary" size="sm" onClick={promote}>
            Promote
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={dismiss}>
          Dismiss
        </Button>
      </p>
      {row.tracks.length === 0 && !tracksFailed && (
        <p className="muted small">
          No track of {row.repo}; add one with <code>klyro track add</code>
        </p>
      )}
    </>
  );
}

/** The scorecard's markdown as headings, lists and paragraphs; no HTML from the file is ever used. */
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

export function Markdown({ text }: { text: string }) {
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
    if (heading !== null) blocks.push(<h3 key={blocks.length}>{inline(heading[2] ?? "")}</h3>);
    else if (line.trim() !== "") blocks.push(<p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <>{blocks}</>;
}
