import { useEffect, useState } from "react";
import type { ActionResult, CheckFix, ConfigView, HealthAction, HealthCheck, HealthView, JobsRun, StallFixRow } from "../../../src/web/shared-admin";
import { movedPage } from "../../../src/web/pages";
import { configChangeSigned, HEALTH_COMMANDS, HEALTH_LABELS, STALL_FIX_OUTCOME_LABELS } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { ago, api, read } from "../api";
import { Badge, type BadgeTone, Button, Card, ErrorState, LoadingState, Table } from "../components";
import { saveConfig, signChange } from "../signed-config";
import { usePoll } from "../usePoll";
import { OnMac, useStaysOnMac } from "./settings/on-mac";

/** Actions that ask once more: they stop things. */
const CONFIRM: Partial<Record<HealthAction, string>> = {
  install:
    "Install Klyro's scheduled jobs again? The inbox job that serves this page restarts, so the page is gone for a moment. The output goes to admin/jobs.log in Klyro's state folder. If the page does not come back, run klyro install in a terminal.",
  uninstall:
    "Remove Klyro's scheduled jobs? The runner, the clerk and the daily job stop, and so does the inbox job that serves this page, until you install them again. The output goes to admin/jobs.log in Klyro's state folder. To bring the page back, run klyro install in a terminal.",
  "janitor-run": "Clean up now? Worktrees, finished branches, session files and Docker resources nothing needs are removed; work not on GitHub is kept and listed.",
};

/** The maintenance buttons, always shown, in this order. */
const MAINTENANCE: readonly HealthAction[] = ["install", "janitor-dry-run", "janitor-run", "janitor-status", "snapshot", "triage", "triage-resume", "scorecard", "uninstall"];

export function Health() {
  // No event says a check changed, so the page reads them every minute while it shows; the server runs them at most every five minutes.
  const polled = usePoll(() => read<HealthView>("/api/health"), 60_000, { on: [], always: true });
  const [view, setView] = useState<HealthView>();
  const [result, setResult] = useState<ActionResult>();
  const [busy, setBusy] = useState<HealthAction | "refresh" | "setting">();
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

  const problems = view?.checks.filter((c) => c.status !== "ok").length ?? 0;
  return (
    <section className="view">
      <div className="view-head">
        <h1>Health</h1>
        <div className="head-tools">
          {view !== undefined && <span className="muted">Checked {ago(view.at)}</span>}
          <Button variant="secondary" disabled={busy !== undefined} onClick={() => void recheck()}>
            {busy === "refresh" ? "Checking…" : "Re-run checks"}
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
        <section aria-labelledby="checks">
          <h2 id="checks">Checks {problems > 0 && <Badge tone="bad">{`${problems} need a look`}</Badge>}</h2>
          <Checks checks={view.checks} busy={busy !== undefined} run={run} set={set} />
        </section>
      )}
      {view !== undefined && <Fixes fixes={view.fixes} />}
      <section aria-labelledby="maintenance">
        <h2 id="maintenance">Maintenance</h2>
        <Table
          caption="Maintenance commands"
          captionHidden
          rows={MAINTENANCE}
          rowKey={(action) => action}
          columns={[
            {
              key: "action",
              header: "Action",
              render: (action) => (
                <Button variant={action === "uninstall" ? "secondary" : "primary"} disabled={busy !== undefined} onClick={() => void run(action)}>
                  {busy === action ? "Running…" : HEALTH_LABELS[action]}
                </Button>
              ),
            },
            { key: "command", header: "Command", render: (action) => <code className="command">{HEALTH_COMMANDS[action]}</code> },
          ]}
        />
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
        <p className="muted small">
          Updates are on the <a href="/system?tab=updates">Updates</a> page.
        </p>
      </section>
    </section>
  );
}

type SettingFix = Extract<CheckFix, { kind: "setting" }>;

/** The key's list as it is now, read from the server, with the items added that it lacks (ignoring case). */
async function addedTo(key: string, added: string): Promise<string> {
  const config = await api<ConfigView>("/api/admin/config");
  const current = JSON.parse(config.fields.find((f) => f.key === key)?.value ?? "[]") as string[];
  const have = new Set(current.map((item) => item.toLowerCase()));
  return JSON.stringify([...current, ...(JSON.parse(added) as string[]).filter((item) => !have.has(item.toLowerCase()))]);
}

interface Does {
  readonly busy: boolean;
  readonly run: (action: HealthAction) => Promise<void>;
  readonly set: (fix: SettingFix) => Promise<void>;
}

/** The stall watchdog's last messages, reports and raises, as plain text. */
function Fixes({ fixes }: { fixes: readonly StallFixRow[] }) {
  return (
    <section aria-labelledby="fixes">
      <h2 id="fixes">Automatic fixes</h2>
      {fixes.length === 0 ? (
        <p className="muted">No automatic fixes yet.</p>
      ) : (
        <Card>
          <ul>
            {fixes.map((f, i) => (
              <li key={`${f.at}-${f.session}-${i}`}>
                {`${ago(f.at)} ${f.session} (${f.ticket ?? f.track}) ${f.cause}: ${f.what}; ${STALL_FIX_OUTCOME_LABELS[f.outcome]}`}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}

const STATUS_TONE: Record<HealthCheck["status"], BadgeTone> = { ok: "good", warn: "warn", fail: "bad" };

/** Every check, with its status as a text badge and its fixes beside the detail. */
function Checks({ checks, ...does }: Does & { checks: readonly HealthCheck[] }) {
  return (
    <Table
      caption="Every check"
      captionHidden
      rows={checks}
      rowKey={(check) => check.name}
      columns={[
        { key: "status", header: "Status", render: (check) => <Badge tone={STATUS_TONE[check.status]}>{check.status}</Badge> },
        { key: "check", header: "Check", render: (check) => check.name },
        {
          key: "detail",
          header: "Detail",
          render: (check) => (
            <>
              <span>{check.detail}</span>
              {(check.fixes ?? []).map((fix, i) => (
                <Fix key={i} fix={fix} {...does} />
              ))}
            </>
          ),
        },
      ]}
    />
  );
}

/** Where a page fix leads: its `page` value is the API's, and /updates has moved since. */
function fixHref(fix: Extract<CheckFix, { kind: "page" }>): string {
  const search = fix.section === undefined ? "" : `?section=${fix.section}`;
  return movedPage(fix.page, search) ?? `${fix.page}${search}`;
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
  if (fix.kind === "setting") {
    return (
      <span className="pending">
        <Button variant="primary" disabled={busy} onClick={() => void set(fix)}>
          {fix.label}
        </Button>
        <code>{fix.command}</code>
        <span className="muted small">{fix.why}</span>
      </span>
    );
  }
  if (fix.kind === "action") {
    return (
      <span className="pending">
        <Button variant="primary" disabled={busy} onClick={() => void run(fix.action)}>
          {fix.label}
        </Button>
        <code>{fix.command}</code>
      </span>
    );
  }
  if (fix.kind === "page") {
    return (
      <span className="pending">
        <a href={fixHref(fix)}>{fix.label}</a>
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
