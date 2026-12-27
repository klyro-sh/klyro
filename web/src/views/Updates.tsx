import { useEffect, useState } from "react";
import { AUTO_SKIP_THRESHOLD, AUTO_TICK_MINUTES, type ChangeEntry, type UpdatesView } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { ago, api } from "../api";
import { Badge, type BadgeTone, Button, Card, EmptyState, ErrorState, LoadingState } from "../components";
import { signWithPasskey } from "../passkey";
import { RelatedBar } from "../related";
import { usePoll } from "../usePoll";
import { settingHref } from "./settings/areas";
import "./updates.css";

const TYPE_LABEL: Record<ChangeEntry["type"], string> = { feature: "New", fix: "Fix", change: "Change" };
const TYPE_TONE: Record<ChangeEntry["type"], BadgeTone> = { feature: "accent", fix: "good", change: "neutral" };

export function Updates() {
  const { remote } = useActions();
  const [busy, setBusy] = useState<"check" | "run">();
  const [error, setError] = useState<string>();
  // Kept apart from the polled view: the reload after a check carries no fetch result.
  const [unfetched, setUnfetched] = useState<string>();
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
      // Over Tailscale an update runs only with a remote passkey's signature, as away mode does.
      const assertion = kind === "run" && remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "update" } })) : undefined;
      const view = await api<UpdatesView>(kind === "check" ? "/api/updates/check" : "/api/updates/run", assertion !== undefined ? { assertion } : {});
      setShown(view);
      if (kind === "check") setUnfetched(fetchFailure(view));
      if (kind === "run") setFast(true);
      await polled.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const state = data === undefined ? undefined : stateOf(data);
  return (
    <section className="view">
      <div className="view-head">
        <h2>{state === undefined ? "Updates" : state.heading}</h2>
        {state !== undefined && (
          <div className="head-tools updates-tools">
            {state.action !== undefined && (
              <Button variant="primary" disabled={busy !== undefined} onClick={() => void act("run")}>
                {busy === "run" ? "Starting…" : state.action}
              </Button>
            )}
            <Button variant="secondary" disabled={busy !== undefined || running} onClick={() => void act("check")}>
              {busy === "check" ? "Checking…" : "Check now"}
            </Button>
          </div>
        )}
      </div>
      <p className={`status${error !== undefined ? " error" : ""}`} role="status" aria-live="polite">
        {error ?? ""}
      </p>
      {polled.error !== undefined && data === undefined && <ErrorState message={`Could not load: ${polled.error}`} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <>
          {data.blocked !== undefined ? <ErrorState message={`Cannot update from here: ${data.blocked}.`} /> : running && <p>This takes a few minutes.</p>}
          <VersionLine data={data} />
          <LastCheck auto={data.auto} />
          {unfetched !== undefined && <ErrorState message={unfetched} />}
          <Release data={data} />
          {data.update !== undefined && <LastRun data={data} />}
          {(data.available.length > 0 || data.unlisted > 0) && (
            <section aria-labelledby="available">
              <h3 id="available">What an update brings</h3>
              {data.available.length > 0 && <Changes labelledBy="available" items={data.available} dated />}
              {data.unlisted > 0 && (
                <p className="muted small">
                  {data.unlisted} more change{data.unlisted === 1 ? "" : "s"} without a changelog entry.
                </p>
              )}
            </section>
          )}
          <section aria-labelledby="installed">
            <h3 id="installed">Installed</h3>
            {data.installed.length === 0 && <EmptyState title="No changelog entries yet." />}
            {byDay(data.installed).map((day, i) => (
              <div key={i}>
                <h4 id={`installed-${i}`} className="updates-day">
                  {dayLabel(day.at)}
                </h4>
                <Changes labelledBy={`installed-${i}`} items={day.items} />
              </div>
            ))}
          </section>
        </>
      )}
    </section>
  );
}

/** Why the check could not fetch, for the page. A rejected tag is what blocks the update, so the view itself says it. */
function fetchFailure({ fetchFailed, fetchProblem, upstream = "the remote" }: UpdatesView): string | undefined {
  if (fetchFailed !== true || fetchProblem?.kind === "rejected-tag") return undefined;
  if (fetchProblem === undefined) return `Could not reach ${upstream}; this list is from the last check that worked.`;
  const why = fetchProblem.kind === "offline" ? `Could not reach ${upstream}: ${fetchProblem.message}` : `The check failed: ${fetchProblem.message}`;
  return `${why}. This page goes by the release tags the clone already has.`;
}

/** On `release`: the release that waits and who signed it, or that there is none. */
function Release({ data: { target, noRelease } }: { data: UpdatesView }) {
  if (noRelease !== undefined) return <p className="updates-line">{sentence(noRelease)}</p>;
  if (target === undefined || !("tag" in target)) return null;
  return (
    <p className="updates-line">
      Release {target.tag} (<code>{short(target.commit)}</code>), signed by {target.principal} with <code>{target.fingerprint}</code>
    </p>
  );
}

/** A server's sentence, which starts small and has no full stop, as one of the page. */
function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** Whether the build is from another commit than the checkout's; which of the two is older is not known. */
function notRebuilt(data: UpdatesView): boolean {
  return data.built !== undefined && data.commit !== undefined && data.built !== data.commit;
}

/** The page's state as its heading, and the button that starts an update where one helps. The first that applies wins. */
function stateOf(data: UpdatesView): { heading: string; action?: "Update" | "Rebuild" } {
  if (data.blocked !== undefined) return { heading: "Klyro cannot update from here" };
  if (data.update?.state === "running") return { heading: "Klyro is updating" };
  if (data.target !== undefined && "tag" in data.target) return { heading: `${data.target.tag} is ready`, action: "Update" };
  if (data.behind > 0) return { heading: data.behind === 1 ? "One change is ready" : `${data.behind} changes are ready`, action: "Update" };
  if (notRebuilt(data)) return { heading: "Klyro needs a rebuild", action: "Rebuild" };
  return { heading: "Klyro is up to date" };
}

/** One line: the version that runs, what it follows, the last check and auto update (updates.*). */
function VersionLine({ data }: { data: UpdatesView }) {
  const { auto } = data;
  const version = data.built ?? data.commit;
  return (
    <p className="updates-line muted">
      <span>
        Version {version === undefined ? "unknown" : <code>{short(version)}</code>}
        {data.channel === "release" ? ", follows signed releases" : data.upstream !== undefined && ` from ${data.upstream}`}
        {notRebuilt(data) && (
          <>
            {" "}
            (the checkout is at <code>{short(data.commit)}</code>; it was not rebuilt)
          </>
        )}
      </span>
      {" · "}
      <span>{data.fetchedAt !== undefined ? `Checked ${ago(data.fetchedAt)}` : "Not checked yet"}</span>
      {" · "}
      <span>
        {auto.enabled ? (
          `Auto update: on, every ${auto.intervalMinutes} minutes; ${auto.nextCheckAt !== undefined ? `next check at ${localTime(auto.nextCheckAt)}.` : `next check within ${AUTO_TICK_MINUTES} minutes.`}`
        ) : (
          <>
            Auto update: off. Turn it on in <a href={settingHref("updates.auto")}>Settings</a>.
          </>
        )}
      </span>
    </p>
  );
}

/** What the last automatic check found: an error when an update failed or checks were skipped too often. */
function LastCheck({ auto }: { auto: UpdatesView["auto"] }) {
  if (auto.last === undefined) return null;
  const message = `Last check: ${auto.last.message}.`;
  const troubled = auto.failed !== undefined || auto.skips >= AUTO_SKIP_THRESHOLD;
  return troubled ? <ErrorState message={message} /> : <p className="updates-line muted small">{message}</p>;
}

/** An ISO time as HH:MM in the browser's local time. */
function localTime(iso: string): string {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** The entries in the order given, split wherever the day (the browser's) differs from the entry before. */
function byDay(items: readonly ChangeEntry[]): { at: Date; items: ChangeEntry[] }[] {
  const days: { at: Date; items: ChangeEntry[] }[] = [];
  for (const item of items) {
    const at = new Date(item.date);
    const last = days.at(-1);
    if (last !== undefined && last.at.toDateString() === at.toDateString()) last.items.push(item);
    else days.push({ at, items: [item] });
  }
  return days;
}

/** "Today", "Yesterday", or "Wednesday, 10 December". */
function dayLabel(at: Date): string {
  const now = new Date();
  if (at.toDateString() === now.toDateString()) return "Today";
  if (at.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()) return "Yesterday";
  return at.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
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

/** The changelog entries as a list; `dated` adds each entry's date after its links. */
function Changes({ labelledBy, items, dated = false }: { labelledBy: string; items: readonly ChangeEntry[]; dated?: boolean }) {
  return (
    <ul className="updates-list" aria-labelledby={labelledBy}>
      {items.map((item) => (
        <li key={`${item.commit}${item.file}`}>
          <Badge tone={TYPE_TONE[item.type]}>{TYPE_LABEL[item.type]}</Badge>
          <div className="updates-entry">
            <p>{item.text}</p>
            <Source item={item} date={dated ? new Date(item.date).toLocaleDateString() : undefined} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Where an entry came from: its related links, else its pull request, else its commit. */
function Source({ item, date }: { item: ChangeEntry; date: string | undefined }) {
  if (item.related !== undefined && item.related.length > 0) {
    return (
      <div className="muted small">
        <RelatedBar links={item.related} label={`Related to ${item.pr !== undefined ? `PR ${item.pr}` : short(item.commit)}`} />
        {date}
      </div>
    );
  }
  return (
    <div className="muted small">
      {item.prUrl !== undefined ? (
        <a href={item.prUrl} target="_blank" rel="noreferrer">
          PR {item.pr}
        </a>
      ) : item.pr !== undefined ? (
        `PR ${item.pr}`
      ) : (
        short(item.commit)
      )}
      {date !== undefined && ` · ${date}`}
    </div>
  );
}

function short(commit: string | undefined): string {
  return commit === undefined ? "unknown" : commit.slice(0, 7);
}
