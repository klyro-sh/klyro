import { useEffect, useState } from "react";
import { AUTO_SKIP_THRESHOLD, AUTO_TICK_MINUTES, type ChangeEntry, type UpdatesView } from "../../../src/web/shared";
import { ago, api } from "../api";
import { Badge, type BadgeTone, Button, Card, EmptyState, ErrorState, LoadingState, Table } from "../components";
import { RelatedBar } from "../related";
import { usePoll } from "../usePoll";
import { settingHref } from "./settings/areas";

const TYPE_LABEL: Record<ChangeEntry["type"], string> = { feature: "New", fix: "Fix", change: "Change" };
const TYPE_TONE: Record<ChangeEntry["type"], BadgeTone> = { feature: "accent", fix: "good", change: "neutral" };

export function Updates() {
  const [busy, setBusy] = useState<"check" | "run">();
  const [error, setError] = useState<string>();
  // Kept apart from the polled view: the reload after a check carries no fetch result.
  const [offline, setOffline] = useState(false);
  // While an update runs, poll often: the server restarts near the end and the page picks it up again.
  const [fast, setFast] = useState(false);
  const polled = usePoll(() => api<UpdatesView>("/api/updates"), fast ? 3_000 : 60_000, { key: fast ? "fast" : "slow", on: ["updates"], always: fast });
  const [shown, setShown] = useState<UpdatesView>();
  const data = polled.data ?? shown;
  const running = data?.update?.state === "running";
  useEffect(() => {
    if (data !== undefined) setFast(running);
  }, [data, running]);

  const act = async (kind: "check" | "run") => {
    if (kind === "run" && !confirm("Update Klyro now? The page and the jobs restart near the end; sessions keep running.")) return;
    setBusy(kind);
    setError(undefined);
    try {
      const view = await api<UpdatesView>(kind === "check" ? "/api/updates/check" : "/api/updates/run", {});
      setShown(view);
      if (kind === "check") setOffline(view.fetchFailed === true);
      if (kind === "run") setFast(true);
      await polled.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="view">
      <div className="view-head">
        <h1>Updates</h1>
        {data !== undefined && (
          <span className="head-tools">
            <span className="muted small">{data.fetchedAt !== undefined ? `checked ${ago(data.fetchedAt)}` : "not checked yet"}</span>
            <Button variant="primary" disabled={busy !== undefined || running} onClick={() => void act("check")}>
              {busy === "check" ? "Checking…" : "Check now"}
            </Button>
          </span>
        )}
      </div>
      <p className={`status${error !== undefined ? " error" : ""}`} role="status" aria-live="polite">
        {error ?? ""}
      </p>
      {polled.error !== undefined && data === undefined && <ErrorState message={`Could not load: ${polled.error}`} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <>
          {offline && <ErrorState message={`Could not reach ${data.upstream ?? "the remote"}; this list is from the last check that worked.`} />}
          <Summary data={data} busy={busy} onUpdate={() => void act("run")} />
          {data.update !== undefined && <LastRun data={data} />}
          <section aria-labelledby="available">
            <h2 id="available">What an update brings</h2>
            {data.available.length === 0 && data.unlisted === 0 ? (
              <EmptyState title={`Nothing new${data.upstream !== undefined ? ` on ${data.upstream}` : ""}.`} />
            ) : (
              <Changes caption="What an update brings" items={data.available} />
            )}
            {data.unlisted > 0 && (
              <p className="muted small">
                {data.unlisted} more change{data.unlisted === 1 ? "" : "s"} without a changelog entry.
              </p>
            )}
          </section>
          <section aria-labelledby="installed">
            <h2 id="installed">Already installed</h2>
            {data.installed.length === 0 ? <EmptyState title="No changelog entries yet." /> : <Changes caption="Already installed" items={data.installed} />}
          </section>
        </>
      )}
    </section>
  );
}

function Summary({ data, busy, onUpdate }: { data: UpdatesView; busy: "check" | "run" | undefined; onUpdate: () => void }) {
  const running = data.update?.state === "running";
  const stale = data.built !== undefined && data.commit !== undefined && data.built !== data.commit;
  const due = data.behind > 0 || stale;
  return (
    <Card>
      <p>
        Running <code>{short(data.built ?? data.commit)}</code>
        {data.upstream !== undefined && <span className="muted"> from {data.upstream}</span>}
        {stale && <span className="muted"> (the checkout is at {short(data.commit)}; it was not rebuilt)</span>}
      </p>
      {data.blocked !== undefined ? (
        <ErrorState message={`Cannot update from here: ${data.blocked}.`} />
      ) : running ? (
        <p>Updating… this takes a few minutes.</p>
      ) : due ? (
        <p>
          <Button variant="primary" disabled={busy !== undefined} onClick={onUpdate}>
            {busy === "run" ? "Starting…" : data.behind > 0 ? `Update (${data.behind} change${data.behind === 1 ? "" : "s"})` : "Rebuild"}
          </Button>
        </p>
      ) : (
        <p className="muted">Up to date.</p>
      )}
      <AutoLine auto={data.auto} />
    </Card>
  );
}

/** One line on auto update (updates.*), and what its last check found. */
function AutoLine({ auto }: { auto: UpdatesView["auto"] }) {
  const minutes = `every ${auto.intervalMinutes} minutes`;
  const troubled = auto.failed !== undefined || auto.skips >= AUTO_SKIP_THRESHOLD;
  return (
    <>
      {auto.enabled ? (
        <p>
          Auto update: on, {minutes}; {auto.nextCheckAt !== undefined ? `next check at ${localTime(auto.nextCheckAt)}.` : `next check within ${AUTO_TICK_MINUTES} minutes.`}
        </p>
      ) : (
        <p>
          Auto update: off. Turn it on in <a href={settingHref("updates.auto")}>Settings</a>.
        </p>
      )}
      {auto.last !== undefined &&
        (troubled ? <ErrorState message={`Last check: ${auto.last.message}.`} /> : <p className="muted small">Last check: {auto.last.message}.</p>)}
    </>
  );
}

/** An ISO time as HH:MM in the browser's local time. */
function localTime(iso: string): string {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function LastRun({ data }: { data: UpdatesView }) {
  const run = data.update;
  if (run === undefined) return null;
  const label = { running: "Running", succeeded: "Finished", failed: "Failed", interrupted: "Stopped" }[run.state];
  return (
    <Card>
      <details open={run.state !== "succeeded"}>
        <summary>
          Last update: {label} {ago(run.finishedAt ?? run.startedAt)}
          {run.by === "page" ? " (from this page)" : run.by === "auto" ? " (automatic)" : " (from the terminal)"}
          {run.message !== undefined && <span className={run.state === "failed" || run.state === "interrupted" ? "status error" : "muted"}> · {run.message}</span>}
        </summary>
        {data.log.length > 0 && <pre className="log">{data.log.join("\n")}</pre>}
      </details>
    </Card>
  );
}

/** The changelog entries as a table; nothing at all when there are none. */
function Changes({ caption, items }: { caption: string; items: readonly ChangeEntry[] }) {
  if (items.length === 0) return null;
  return (
    <Table
      caption={caption}
      captionHidden
      rows={items}
      rowKey={(item) => `${item.commit}${item.file}`}
      columns={[
        { key: "type", header: "Type", render: (item) => <Badge tone={TYPE_TONE[item.type]}>{TYPE_LABEL[item.type]}</Badge> },
        { key: "change", header: "Change", render: (item) => <span>{item.text}</span> },
        {
          key: "source",
          header: "Source",
          render: (item) =>
            item.related !== undefined && item.related.length > 0 ? (
              <div className="muted small">
                <RelatedBar links={item.related} label={`Related to ${item.pr !== undefined ? `PR ${item.pr}` : short(item.commit)}`} />
                {new Date(item.date).toLocaleDateString()}
              </div>
            ) : (
            <span className="muted small">
              {item.prUrl !== undefined ? (
                <a href={item.prUrl} target="_blank" rel="noreferrer">
                  PR {item.pr}
                </a>
              ) : item.pr !== undefined ? (
                `PR ${item.pr}`
              ) : (
                short(item.commit)
              )}{" "}
              · {new Date(item.date).toLocaleDateString()}
            </span>
          ),
        },
      ]}
    />
  );
}

function short(commit: string | undefined): string {
  return commit === undefined ? "unknown" : commit.slice(0, 7);
}
