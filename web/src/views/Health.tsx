import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ActionResult, CheckFix, ConfigView, HealthAction, HealthCheck, HealthView, JobsRun, SignalRow, StallFixRow } from "../../../src/web/shared-admin";
import { movedPage } from "../../../src/web/pages";
import { configChangeSigned, HEALTH_COMMANDS, HEALTH_LABELS, STALL_FIX_DAYS } from "../../../src/web/shared-admin";
import { terminalLink } from "../../../src/web/shared-actions";
import { useActions } from "../action-dialog";
import { ago, api, read } from "../api";
import { Badge, type BadgeTone, Banner, Button, Card, ErrorState, FactList, LoadingState } from "../components";
import { saveConfig, signChange } from "../signed-config";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { FIX_STATE_WORDS, type FixRow, fixRows, fixSummary } from "./health/fixes";
import { checkPlace, HEALTH_GROUPS } from "./health-groups";
import { settingHref } from "./settings/areas";
import { OnMac, useStaysOnMac } from "./settings/on-mac";
import "./health.css";

/** Actions that ask once more: they stop things. */
const CONFIRM: Partial<Record<HealthAction, string>> = {
  install:
    "Install Klyro's scheduled jobs again? The inbox job that serves this page restarts, so the page is gone for a moment. The output goes to admin/jobs.log in Klyro's state folder. If the page does not come back, run klyro install in a terminal.",
  uninstall:
    "Remove Klyro's scheduled jobs? The runner, the clerk and the daily job stop, and so does the inbox job that serves this page, until you install them again. The output goes to admin/jobs.log in Klyro's state folder. To bring the page back, run klyro install in a terminal.",
  "janitor-run": "Clean up now? Worktrees, finished branches, session files and Docker resources nothing needs are removed; work not on GitHub is kept and listed. Old findings are closed, not removed.",
};

/** The maintenance actions, always shown, in this order. */
const MAINTENANCE: readonly HealthAction[] = ["install", "janitor-dry-run", "janitor-run", "janitor-status", "snapshot", "triage", "triage-resume", "scorecard", "uninstall"];

export function Health() {
  // No event says a check changed, so the page reads them every minute while it shows; the server runs them at most every five minutes.
  const polled = usePoll(() => read<HealthView>("/api/health"), 60_000, { on: [], always: true });
  const [view, setView] = useState<HealthView>();
  const [result, setResult] = useState<ActionResult>();
  const [busy, setBusy] = useState<Busy>();
  const [jobs, setJobs] = useState<JobsRun>();
  const { remote } = useActions();
  useEffect(() => setView(polled.data), [polled.data]);

  const loadJobs = async () => {
    const answer = await api<{ run?: JobsRun }>("/api/health/jobs").catch(() => ({ run: undefined }));
    setJobs(answer.run);
  };
  // The last install's output is read after each answer about the checks, a failed one included.
  useEffect(() => {
    if (polled.data !== undefined || polled.error !== undefined) void loadJobs();
  }, [polled.data, polled.error]);
  // While a background install runs, its output is read again every few seconds.
  const following = result?.started === true;
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => void loadJobs(), 3_000);
    return () => clearInterval(timer);
  }, [following]);

  // Runs the checks now, past the server's five-minute cache: the page reads them on its own, but not sooner.
  const recheck = async () => {
    setBusy("refresh");
    try {
      setView(await api<HealthView>("/api/health?refresh=1"));
    } catch (e) {
      setResult({ command: "klyro doctor", ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(undefined);
    }
  };

  const run = async (action: HealthAction) => {
    const ask = CONFIRM[action];
    if (ask !== undefined && !confirm(ask)) return;
    setBusy(action);
    try {
      // Once a passkey exists, uninstalling is signed: it stops every job and this page.
      const assertion = action === "uninstall" && view?.passkey === true ? await signChange({ kind: "admin", action: { id: "uninstall" } }, remote) : undefined;
      const answer = await api<ActionResult>("/api/health/run", { action, ...(assertion !== undefined ? { assertion } : {}) });
      setResult(answer);
      if (answer.started === true) await loadJobs();
      else setView(await api<HealthView>("/api/health?refresh=1").catch(() => view));
    } catch (e) {
      setResult({ command: HEALTH_COMMANDS[action], ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(undefined);
    }
  };

  const set = async (fix: SettingFix) => {
    setBusy("setting");
    try {
      const value = fix.add === true ? await addedTo(fix.key, fix.value) : fix.value;
      const answer = await saveConfig({ key: fix.key, signed: configChangeSigned(fix.key) }, value, view?.passkey === true, remote);
      setResult({ command: answer.command, ok: true, lines: [] });
      setView(await api<HealthView>("/api/health?refresh=1").catch(() => view));
    } catch (e) {
      setResult({ command: fix.command, ok: false, lines: [(e as Error).message] });
    } finally {
      setBusy(undefined);
    }
  };

  const does: Does = { busy, run, set };
  return (
    <section className="view">
      <div className="view-head">
        <h2>{view === undefined ? "Health" : resultOf(view.checks)}</h2>
        <div className="head-tools health-tools">
          {view !== undefined && <span className="muted">Checked {ago(view.at)}</span>}
          <Button variant="secondary" disabled={busy !== undefined} onClick={() => void recheck()}>
            {busy === "refresh" ? "Checking…" : "Check again"}
          </Button>
        </div>
      </div>
      <p className="muted small">
        The same checks as <code>klyro doctor</code>. Each button runs the command beside it, through the same code.
      </p>
      {result !== undefined && <Output result={result} />}
      {polled.error !== undefined && view === undefined && <ErrorState message={`Could not load: ${polled.error}`} />}
      {view === undefined && polled.error === undefined && <LoadingState label="Running the checks…" />}
      {view !== undefined && (
        <>
          <NeedsOwner checks={view.checks} {...does} />
          <Signals signals={view.signals} unread={view.signalsUnread === true} />
          <Passing checks={view.checks.filter((c) => c.status === "ok")} {...does} />
          <Fixes fixes={view.fixes} unread={view.fixesUnread === true} />
        </>
      )}
      <section aria-labelledby="maintenance">
        <h3 id="maintenance">Maintenance</h3>
        <ul className="health-list">
          {MAINTENANCE.map((action) => (
            <li key={action}>
              <Maintenance action={action} {...does} />
            </li>
          ))}
        </ul>
        {jobs !== undefined && (
          <Card>
            <details open={following}>
              <summary>
                Last <code>{jobs.command}</code> from this page, {ago(jobs.startedAt)}
              </summary>
              {jobs.lines.length > 0 ? <pre className="log">{jobs.lines.join("\n")}</pre> : <p className="muted small">No output yet.</p>}
            </details>
          </Card>
        )}
      </section>
    </section>
  );
}

/** How many checks pass, as the heading and a group say it. */
const passCount = (count: number) => (count === 1 ? "one passes" : `${count} pass`);

/** The checks' result as the page's heading. A failure is the news, so warnings are counted only without one. */
function resultOf(checks: readonly HealthCheck[]): string {
  const count = (status: HealthCheck["status"]) => checks.filter((c) => c.status === status).length;
  const [fail, warn, pass] = [count("fail"), count("warn"), count("ok")];
  if (fail > 0) return `${fail === 1 ? "One check fails" : `${fail} checks fail`}, ${passCount(pass)}`;
  if (warn > 0) return `No check fails, ${warn === 1 ? "one needs" : `${warn} need`} a look`;
  if (pass === 0) return "No checks ran";
  return pass === 1 ? "The one check passes" : `All ${pass} checks pass`;
}

type SettingFix = Extract<CheckFix, { kind: "setting" }>;

/** The key's list as it is now, read from the server, with the items added that it lacks (ignoring case). */
async function addedTo(key: string, added: string): Promise<string> {
  const config = await api<ConfigView>("/api/admin/config");
  const current = JSON.parse(config.fields.find((f) => f.key === key)?.value ?? "[]") as string[];
  const have = new Set(current.map((item) => item.toLowerCase()));
  return JSON.stringify([...current, ...(JSON.parse(added) as string[]).filter((item) => !have.has(item.toLowerCase()))]);
}

type Busy = HealthAction | "refresh" | "setting";

interface Does {
  /** What runs now; every other action and setting fix waits for it. */
  readonly busy: Busy | undefined;
  readonly run: (action: HealthAction) => Promise<void>;
  readonly set: (fix: SettingFix) => Promise<void>;
}

/** The rows that show before "Show all"; every row that is not solved shows too. */
const FIXES_SHOWN = 10;

/** What the stall watchdog did, one closed row per stall: what is not solved first. */
function Fixes({ fixes, unread }: { fixes: readonly StallFixRow[]; unread: boolean }) {
  const [all, setAll] = useState(false);
  // A row the owner opened keeps showing when a newer one takes its place among the first.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLUListElement>(null);
  const firstHidden = useRef(0);
  const rows = useMemo(() => fixRows(fixes), [fixes]);
  const shows = (row: FixRow, i: number) => all || i < FIXES_SHOWN || row.state === "not-solved" || opened.has(row.key);
  const shown = rows.filter(shows);
  // The button goes as it is pressed, so the focus moves to the first row it brought.
  useEffect(() => {
    if (all) list.current?.querySelectorAll("summary")[firstHidden.current]?.focus();
  }, [all]);
  return (
    <section aria-labelledby="fixes" className="health-fixes">
      <h3 id="fixes">Automatic fixes</h3>
      <p>When a session stops making progress, Klyro nudges it or tells its manager.</p>
      {unread ? (
        <p>Klyro could not read its record of fixes.</p>
      ) : rows.length === 0 ? (
        <p className="muted">Klyro made no automatic fix in the last {STALL_FIX_DAYS} days.</p>
      ) : (
        <>
          <p className="health-fix-summary">{fixSummary(rows, Date.now())}</p>
          <ul className="health-list" ref={list}>
            {shown.map((row) => (
              <li key={row.key} className="health-fix">
                <Stall row={row} onOpen={() => setOpened((before) => new Set(before).add(row.key))} />
              </li>
            ))}
          </ul>
          {shown.length < rows.length && (
            <Button
              variant="secondary"
              onClick={() => {
                firstHidden.current = rows.findIndex((row, i) => !shows(row, i));
                setAll(true);
              }}
            >
              {`Show all ${rows.length}`}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

/** One stall: closed, how it stands and what happened; open, the names and the log's own text of each entry. */
function Stall({ row, onOpen }: { row: FixRow; onOpen: () => void }) {
  const { nameOf } = useTrackNames();
  const { newest, entries, state } = row;
  const { word, tone } = FIX_STATE_WORDS[state];
  const name = newest.cause === "ready-short" ? nameOf(newest.track) : (newest.title ?? newest.ticket ?? nameOf(newest.track));
  const count = entries.find((e) => e.action === "raise")?.count;
  return (
    <>
      <details
        onToggle={(event) => {
          if (event.currentTarget.open) onOpen();
        }}
      >
        <summary>
          <Badge tone={tone}>{word}</Badge>
          <span className="health-fix-text">
            <span className="health-fix-name">{name}</span> <span>{row.sentence}</span>
          </span>{" "}
          <time dateTime={newest.at}>{ago(newest.at)}</time>
        </summary>
        <div className="health-fix-more">
          <FactList
            facts={[
              { label: "Session", value: newest.session },
              { label: "Cause", value: <code>{newest.cause}</code> },
              ...(newest.pr !== undefined ? [{ label: "Pull request", value: newest.pr }] : []),
              ...(count !== undefined ? [{ label: "Tries before", value: String(count) }] : []),
            ]}
          />
          <ul className="health-fix-entries">
            {entries.map((entry, i) => (
              <li key={i}>
                <time dateTime={entry.at}>{ago(entry.at)}</time>: {entry.what}
                {entry.pr !== undefined && entry.head !== undefined && (
                  <>
                    {" "}
                    (commit <code>{entry.head.slice(0, 7)}</code>)
                  </>
                )}
              </li>
            ))}
          </ul>
          {state !== "ended" && (
            <a className="health-fix-link" href={terminalLink(newest.session)}>
              Open the session
            </a>
          )}
        </div>
      </details>
      {state === "not-solved" && (
        <div className="health-fix-next">
          <p>Its manager decides what happens next; you are asked if you are needed.</p>
          {newest.ticket !== undefined && (
            <a className="health-fix-link" href={`/board?ticket=${encodeURIComponent(newest.ticket)}`} aria-label={`Open on the Board: ${newest.title ?? newest.ticket}`}>
              Open on the Board
            </a>
          )}
        </div>
      )}
    </>
  );
}

/** The checks that fail, then those that warn, each in the server's order and open. */
function NeedsOwner({ checks, ...does }: Does & { checks: readonly HealthCheck[] }) {
  const needs = [...checks.filter((c) => c.status === "fail"), ...checks.filter((c) => c.status === "warn")];
  if (needs.length === 0) return null;
  return (
    <ul className="health-list health-needs" aria-label="What needs you">
      {needs.map((check) => (
        <li key={check.name}>
          <Check check={check} {...does} />
        </li>
      ))}
    </ul>
  );
}

/** What the clerk found slow across all tracks: which ticket, or this computer or an AI runtime's usage, why, since when and whether it got worse. */
function Signals({ signals, unread }: { signals: readonly SignalRow[]; unread: boolean }) {
  return (
    <section aria-labelledby="signals">
      <h3 id="signals">What slows work down</h3>
      {unread ? (
        <p>Klyro could not read its record of signals.</p>
      ) : signals.length === 0 ? (
        <p className="muted">Nothing slows work down right now.</p>
      ) : (
        <ul className="health-list">
          {signals.map((signal) => {
            const name = signal.title ?? signal.ticket ?? (signal.kind === "usage-running-out" ? "AI usage" : "This computer");
            return (
              <li key={`${signal.kind} ${signal.ticket ?? ""} ${signal.pr ?? ""} ${signal.runtime ?? ""}`} className="health-signal">
                <Row
                  button={
                    signal.track !== undefined &&
                    signal.ticket !== undefined && (
                      <a className="health-fix-link" href={`/board?ticket=${encodeURIComponent(signal.ticket)}`} aria-label={`Open on the Board: ${name}`}>
                        Open on the Board
                      </a>
                    )
                  }
                >
                  <h4>{name}</h4>
                  <p>{signal.text}</p>
                  <p className="health-signal-age">
                    <span>
                      Began <time dateTime={signal.since}>{ago(signal.since)}</time>
                    </span>
                    {signal.worseAt !== undefined && <Badge tone="warn">Got worse</Badge>}
                  </p>
                </Row>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The checks that pass, by group, each group closed until the owner opens it. */
function Passing({ checks, ...does }: Does & { checks: readonly HealthCheck[] }) {
  if (checks.length === 0) return null;
  return (
    <section aria-labelledby="passing">
      <h3 id="passing">Passing</h3>
      {HEALTH_GROUPS.map((group) => {
        const own = checks.filter((c) => checkPlace(c.name).group === group);
        if (own.length === 0) return null;
        return (
          <details key={group} className="health-group">
            <summary>
              <span className="health-group-name">{group}</span>
              <span className="health-group-labels">{own.map((c) => checkPlace(c.name).label).join(", ")}</span>
              <span className="health-group-count">{passCount(own.length)}</span>
            </summary>
            <ul className="health-list">
              {own.map((check) => (
                <li key={check.name}>
                  <Check check={check} {...does} />
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </section>
  );
}

/** One check: a banner when it fails, else a row; then its name, its status and its fixes. */
function Check({ check, ...does }: Does & { check: HealthCheck }) {
  const staysOnMac = useStaysOnMac();
  const { label } = checkPlace(check.name);
  const fixes = check.fixes ?? [];
  const primary = fixes.find((fix): fix is ButtonFix => fix.kind === "action" || (fix.kind === "setting" && !staysOnMac(fix.key)));
  const button = primary !== undefined && <FixButton fix={primary} {...does} />;
  // A passing check stands under its section's h3.
  const Title = check.status === "ok" ? "h4" : "h3";
  return (
    <>
      {check.status === "fail" ? (
        <Banner title={label} level={3} action={button}>
          {check.detail}
        </Banner>
      ) : (
        <Row button={button}>
          <Title>{label}</Title>
          <p>{check.detail}</p>
        </Row>
      )}
      <div className="health-meta">
        <code>{check.name}</code>
        {check.status !== "ok" && <Badge tone={STATUS_TONE[check.status]}>{check.status}</Badge>}
      </div>
      {primary !== undefined && (
        <span className="pending">
          <FixCommand fix={primary} />
        </span>
      )}
      {fixes.map((fix, i) => fix !== primary && <Fix key={i} fix={fix} {...does} />)}
    </>
  );
}

const STATUS_TONE: Record<Exclude<HealthCheck["status"], "ok">, BadgeTone> = { warn: "warn", fail: "bad" };

/** Text with a button beside it, or under it on a phone. */
function Row({ button, children }: { button: ReactNode; children: ReactNode }) {
  return (
    <div className="health-row">
      <div className="health-text">{children}</div>
      {button}
    </div>
  );
}

function Maintenance({ action, busy, run }: Does & { action: HealthAction }) {
  const uninstall = action === "uninstall";
  return (
    <Row
      button={
        <Button
          variant={uninstall ? "text-danger" : "text"}
          aria-label={uninstall ? HEALTH_LABELS[action] : `Run: ${HEALTH_LABELS[action]}`}
          busy={busy === action}
          disabled={busy !== undefined}
          onClick={() => void run(action)}
        >
          {uninstall ? "Uninstall" : "Run"}
        </Button>
      }
    >
      <p>{HEALTH_LABELS[action]}</p>
      <code className="command">{HEALTH_COMMANDS[action]}</code>
    </Row>
  );
}

/** Where a page fix leads: the row of the setting it names, else its page. Its `page` value is the API's, and /updates has moved since. */
function fixHref(fix: Extract<CheckFix, { kind: "page" }>): string {
  if (fix.setting !== undefined) return settingHref(fix.setting);
  const search = fix.section === undefined ? "" : `?section=${fix.section}`;
  return movedPage(fix.page, search) ?? `${fix.page}${search}`;
}

/** A fix Klyro makes itself. */
type ButtonFix = Extract<CheckFix, { kind: "setting" | "action" }>;

function FixButton({ fix, busy, run, set }: Does & { fix: ButtonFix }) {
  return (
    <Button variant="primary" disabled={busy !== undefined} onClick={() => void (fix.kind === "setting" ? set(fix) : run(fix.action))}>
      {fix.label}
    </Button>
  );
}

/** The command a button's fix runs, and its reason where it has one. */
function FixCommand({ fix }: { fix: ButtonFix }) {
  return (
    <>
      <code>{fix.command}</code>
      {fix.kind === "setting" && <span className="muted small">{fix.why}</span>}
    </>
  );
}

function Fix({ fix, busy, run, set }: Does & { fix: CheckFix }) {
  const staysOnMac = useStaysOnMac();
  if (fix.kind === "setting" && staysOnMac(fix.key)) {
    return (
      <span className="pending">
        <OnMac />
        <span className="muted small">{fix.why}</span>
      </span>
    );
  }
  if (fix.kind === "setting" || fix.kind === "action") {
    return (
      <span className="pending">
        <FixButton fix={fix} busy={busy} run={run} set={set} />
        <FixCommand fix={fix} />
      </span>
    );
  }
  if (fix.kind === "page") {
    return (
      <span className="pending">
        <a className={fix.setting === undefined ? undefined : "health-setting"} href={fixHref(fix)}>
          {fix.label}
        </a>
        <code>{fix.command}</code>
      </span>
    );
  }
  return (
    <span className="pending">
      <span>Run in a terminal:</span>
      <code>{fix.command}</code>
      <Button variant="secondary" onClick={() => void navigator.clipboard?.writeText(fix.command)}>
        Copy
      </Button>
      <span className="muted small">{fix.why}</span>
    </span>
  );
}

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
