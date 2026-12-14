import { type MouseEvent, type ReactNode, useEffect, useState } from "react";
import type { RoleValues, SettingsChange, SettingsView, SmallWorkerValues, SwitchKey, SwitchValues, WebConfigKey, WebSettings } from "../../../src/web/shared";
import { EFFORTS, changeCommand } from "../../../src/web/shared";
import { switchChangeSigned } from "../../../src/web/shared-admin";
import { ago, api } from "../api";
import { usePoll } from "../usePoll";
import { AdminSections, signChange, useRemote } from "./Admin";
import { Roles } from "./Roles";

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/** Changes that loosen a safety check ask once more before they run. */
const CONFIRM: Partial<Record<SwitchKey, { value: string; text: string }>> = {
  requireSignature: { value: "false", text: "Answers to ask-first decisions on this track, merges included, will no longer need your passkey. Turn it off?" },
  autoMerge: { value: "true", text: "The clerk will merge this track's approved PRs without asking you. Turn it on?" },
  scenarioBeforeMerge: { value: "false", text: "The clerk will merge this track's PRs without their brief's scenario having passed. Turn it off?" },
  requireBriefReview: { value: "false", text: "The runner will start workers on ready tickets whose brief was never checked and reviewed, or changed after its review. Turn it off?" },
  qualityGate: { value: "false", text: "The clerk will merge this track's PRs without Klyro's security and code review statuses. Turn the quality gate off?" },
  holdNewDependencies: { value: "false", text: "PRs that add or change a dependency will merge without asking you. Turn it off?" },
};

/** The page shows one section at a time, named in its address (`?section=`). */
export const SECTIONS = [
  { id: "general", label: "General" },
  { id: "tracks", label: "Tracks" },
  { id: "roles", label: "Roles" },
  { id: "access", label: "Access" },
  { id: "advanced", label: "All settings" },
  { id: "history", label: "Recent changes" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

function useSection(): [SectionId, (event: MouseEvent<HTMLAnchorElement>, to: SectionId) => void] {
  const read = (): SectionId => {
    const asked = new URLSearchParams(location.search).get("section");
    return SECTIONS.find((s) => s.id === asked)?.id ?? "general";
  };
  const [section, setSection] = useState(read);
  useEffect(() => {
    const onPop = () => setSection(read());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const go = (event: MouseEvent<HTMLAnchorElement>, to: SectionId) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    if (to !== section) history.pushState(null, "", `/settings?section=${to}`);
    setSection(to);
  };
  return [section, go];
}

export function Settings() {
  const [section, go] = useSection();
  const polled = usePoll(() => api<SettingsView>("/api/settings"), 60_000, { on: ["config", "switches", "away"] });
  const [result, setResult] = useState<Result>();
  const [view, setView] = useState<SettingsView>();
  useEffect(() => setView(polled.data), [polled.data]);
  const [remote, setRemote, reloadRemote] = useRemote();

  const apply = async (change: SettingsChange) => {
    try {
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      const sign = change.kind === "switch" && switchChangeSigned(change.name, change.value) && remote?.passkey.registered === true;
      const assertion = sign ? await signChange(change) : undefined;
      const response = await api<{ command: string; settings: SettingsView }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      setView(response.settings);
      setResult({ text: `Ran: ${response.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

  return (
    <section className="view">
      <div className="view-head">
        <h1>Settings</h1>
      </div>
      <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
        {result?.text ?? ""}
      </p>
      {polled.error !== undefined && <p className="status error">Could not load: {polled.error}</p>}
      {view === undefined && polled.error === undefined && <p className="muted">Loading…</p>}
      {view !== undefined && (
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            {SECTIONS.map((s) => (
              <a key={s.id} href={`/settings?section=${s.id}`} aria-current={s.id === section ? "page" : undefined} onClick={(e) => go(e, s.id)}>
                {s.label}
              </a>
            ))}
          </nav>
          {/* Every section stays mounted, so a draft survives a look at another section. */}
          <div className="settings-body">
            <div hidden={section !== "general"}>
              <General settings={view.settings} apply={apply} />
            </div>
            <div hidden={section !== "tracks"}>
              <Tracks tracks={view.tracks} apply={apply} />
            </div>
            <div hidden={section !== "roles"}>
              <Roles settings={view.settings} apply={apply} />
            </div>
            <AdminSections section={section} remote={remote} setRemote={setRemote} reload={reloadRemote} />
            <div hidden={section !== "history"}>
              <History log={view.log} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function Tracks({ tracks, apply }: { tracks: SettingsView["tracks"]; apply: Apply }) {
  return (
    <section aria-labelledby="track-switches">
      <h2 id="track-switches">Tracks</h2>
      <p className="muted small">A switch takes effect as soon as you click it. One that loosens a safety check asks once more.</p>
      {tracks.length === 0 && <p className="empty">No tracks yet. Add one on Now.</p>}
      {tracks.map((t, i) => (
        <TrackCard key={t.ref} track={t.ref} switches={t.switches} open={i === 0} apply={apply} />
      ))}
    </section>
  );
}

function History({ log }: { log: SettingsView["log"] }) {
  return (
    <section aria-labelledby="changes">
      <h2 id="changes">Recent changes</h2>
      {log.length === 0 ? (
        <p className="empty">No changes yet.</p>
      ) : (
        <ul className="log">
          {log.map((entry, i) => (
            <li key={i}>
              <code>{entry.command}</code>
              {entry.note !== undefined && <span className="small">{entry.note}</span>}
              <span className="muted small">
                {entry.by === "page" ? "from this page" : entry.by === "remote" ? "over Tailscale" : "from the terminal"}, {ago(entry.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export type Apply = (change: SettingsChange) => Promise<void>;

function General({ settings, apply }: { settings: WebSettings; apply: Apply }) {
  const away = settings.awayHours;
  return (
    <section aria-labelledby="general">
      <h2 id="general">General</h2>
      <div className="form">
        <TextSetting label="Most working sessions" configKey="maxWorkingSessions" current={String(settings.maxWorkingSessions)} type="number" apply={apply} />
        <TextSetting label="Time zone" configKey="timeZone" current={settings.timeZone} apply={apply} />
        <AwayHours current={away} apply={apply} />
      </div>
    </section>
  );
}

/** One row: the control, then the command it will run and a Save button once changed. */
export function Row({ label, htmlFor, change, onSave, children }: { label: string; htmlFor: string; change?: SettingsChange; onSave: () => void; children: ReactNode }) {
  return (
    <div className="row">
      <label htmlFor={htmlFor}>{label}</label>
      <div className="control">
        {children}
        {change !== undefined && (
          <div className="pending">
            <code>{changeCommand(change)}</code>
            <button type="button" onClick={onSave}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A field's draft, reset to the saved value only when that value changes.
 * The reset happens during render, not in an effect: an effect can run after the
 * owner has already typed, and would wipe the draft back to the saved value.
 */
export function useDraft(current: string): [string, (value: string) => void] {
  const [draft, setDraft] = useState(current);
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setDraft(current);
  }
  return [draft, setDraft];
}

function TextSetting({ label, configKey, current, type = "text", apply }: { label: string; configKey: WebConfigKey; current: string; type?: string; apply: Apply }) {
  const [draft, setDraft] = useDraft(current);
  const id = `setting-${configKey}`;
  const change: SettingsChange | undefined = draft !== current ? { kind: "config", key: configKey, value: draft.trim() } : undefined;
  return (
    <Row label={label} htmlFor={id} {...(change ? { change } : {})} onSave={() => change && void apply(change)}>
      <input id={id} type={type} value={draft} onChange={(e) => setDraft(e.target.value)} />
    </Row>
  );
}

function AwayHours({ current, apply }: { current: WebSettings["awayHours"]; apply: Apply }) {
  const [on, setOn] = useState(current !== null);
  const [start, setStart] = useState(current?.start ?? "23:00");
  const [end, setEnd] = useState(current?.end ?? "07:00");
  // Plain values, not the object: a poll brings a new object with the same hours, which must not wipe a draft.
  const saved = current === null ? "null" : `${current.start}-${current.end}`;
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setOn(current !== null);
    if (current !== null) {
      setStart(current.start);
      setEnd(current.end);
    }
  }
  const value = on ? JSON.stringify({ start, end }) : "null";
  const currentValue = current === null ? "null" : JSON.stringify(current);
  const change: SettingsChange | undefined = value !== currentValue ? { kind: "config", key: "awayHours", value } : undefined;
  return (
    <Row label="Away hours" htmlFor="setting-away" {...(change ? { change } : {})} onSave={() => change && void apply(change)}>
      <span className="inline">
        <input id="setting-away" type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} aria-label="Away hours on" />
        <input type="time" aria-label="Away from" value={start} disabled={!on} onChange={(e) => setStart(e.target.value)} />
        <span>to</span>
        <input type="time" aria-label="Away until" value={end} disabled={!on} onChange={(e) => setEnd(e.target.value)} />
      </span>
    </Row>
  );
}

export function RoleSettings({ role, values, apply }: { role: "manager" | "worker" | "triage"; values: RoleValues & { readonly small?: SmallWorkerValues }; apply: Apply }) {
  const [model, setModel] = useDraft(values.model ?? "");
  const [effort, setEffort] = useDraft(values.effort ?? "");
  const modelChange: SettingsChange | undefined =
    model.trim() !== (values.model ?? "") ? { kind: "config", key: `sessions.${role}.model`, value: model.trim() === "" ? "null" : model.trim() } : undefined;
  const effortChange: SettingsChange | undefined =
    effort !== (values.effort ?? "") ? { kind: "config", key: `sessions.${role}.effort`, value: effort === "" ? "null" : effort } : undefined;
  const savedCompact = values.autoCompactPercent === null ? "" : String(values.autoCompactPercent);
  const [compact, setCompact] = useDraft(savedCompact);
  const [remote, setRemote] = useDraft(values.remoteControl);
  const compactChange: SettingsChange | undefined =
    compact.trim() !== savedCompact ? { kind: "config", key: `sessions.${role}.autoCompactPercent`, value: compact.trim() === "" ? "null" : compact.trim() } : undefined;
  const remoteChange: SettingsChange | undefined = remote !== values.remoteControl ? { kind: "config", key: `sessions.${role}.remoteControl`, value: remote } : undefined;
  const title = role === "manager" ? "Manager" : role === "worker" ? "Worker" : "Triage";
  const fallback = role === "triage" ? "The manager's" : "Claude Code's default";
  return (
    <>
      <Row label="Model" htmlFor={`setting-${role}-model`} {...(modelChange ? { change: modelChange } : {})} onSave={() => modelChange && void apply(modelChange)}>
        <input id={`setting-${role}-model`} aria-label={`${title} model`} type="text" placeholder={fallback} value={model} onChange={(e) => setModel(e.target.value)} />
      </Row>
      <Row label="Effort" htmlFor={`setting-${role}-effort`} {...(effortChange ? { change: effortChange } : {})} onSave={() => effortChange && void apply(effortChange)}>
        <select id={`setting-${role}-effort`} aria-label={`${title} effort`} value={effort} onChange={(e) => setEffort(e.target.value)}>
          <option value="">{fallback}</option>
          {EFFORTS.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
      </Row>
      <Row label="Auto-compact at (%)" htmlFor={`setting-${role}-compact`} {...(compactChange ? { change: compactChange } : {})} onSave={() => compactChange && void apply(compactChange)}>
        <input id={`setting-${role}-compact`} aria-label={`${title} auto-compact at (%)`} type="number" min={1} max={100} placeholder="Claude Code's default" value={compact} onChange={(e) => setCompact(e.target.value)} />
      </Row>
      <Row label="Remote Control" htmlFor={`setting-${role}-remote`} {...(remoteChange ? { change: remoteChange } : {})} onSave={() => remoteChange && void apply(remoteChange)}>
        <select id={`setting-${role}-remote`} aria-label={`${title} Remote Control`} value={remote} onChange={(e) => setRemote(e.target.value)}>
          <option value="off">Off</option>
          <option value="owner">Your Claude Code setting</option>
        </select>
      </Row>
      {role === "worker" && values.small !== undefined && <SmallWorkerSettings values={values.small} apply={apply} />}
    </>
  );
}

/** The worker's model and effort for a ticket whose brief says `size: small` (`sessions.worker.small`). */
function SmallWorkerSettings({ values, apply }: { values: SmallWorkerValues; apply: Apply }) {
  const [model, setModel] = useDraft(values.model ?? "");
  const [effort, setEffort] = useDraft(values.effort ?? "");
  const modelChange: SettingsChange | undefined =
    model.trim() !== (values.model ?? "") ? { kind: "config", key: "sessions.worker.small.model", value: model.trim() === "" ? "null" : model.trim() } : undefined;
  const effortChange: SettingsChange | undefined =
    effort !== (values.effort ?? "") ? { kind: "config", key: "sessions.worker.small.effort", value: effort === "" ? "null" : effort } : undefined;
  return (
    <>
      <h4>Small tickets</h4>
      <p className="muted">For a ticket whose brief says size: small. Empty uses the worker's.</p>
      <Row label="Model" htmlFor="setting-worker-small-model" {...(modelChange ? { change: modelChange } : {})} onSave={() => modelChange && void apply(modelChange)}>
        <input id="setting-worker-small-model" aria-label="Small tickets model" type="text" placeholder="The worker's" value={model} onChange={(e) => setModel(e.target.value)} />
      </Row>
      <Row label="Effort" htmlFor="setting-worker-small-effort" {...(effortChange ? { change: effortChange } : {})} onSave={() => effortChange && void apply(effortChange)}>
        <select id="setting-worker-small-effort" aria-label="Small tickets effort" value={effort} onChange={(e) => setEffort(e.target.value)}>
          <option value="">The worker's</option>
          {EFFORTS.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
      </Row>
    </>
  );
}

type Toggle = Exclude<SwitchKey, "readyFloor">;

/** A track's switches, in the order work goes: taking tickets, then merging. */
const TOGGLES: ReadonlyArray<{ title: string; readyFloor?: true; items: ReadonlyArray<{ name: Toggle; label: string; says: string }> }> = [
  {
    title: "Taking tickets",
    readyFloor: true,
    items: [
      { name: "paused", label: "Paused", says: "No new worker starts on this track." },
      { name: "requireBriefReview", label: "Brief review before claim", says: "A worker starts only on a ticket whose brief was checked and reviewed." },
    ],
  },
  {
    title: "Merging",
    items: [
      { name: "autoMerge", label: "Merge without asking", says: "The clerk merges approved PRs without your word." },
      { name: "requireSignature", label: "Passkey for ask-first", says: "Your answers to risky questions, merges included, need your passkey." },
      { name: "qualityGate", label: "Quality gate", says: "A PR merges only with Klyro's security and code review statuses." },
      { name: "scenarioBeforeMerge", label: "Scenario before merge", says: "A PR whose brief has a scenario merges only once it passed on the PR's latest commit." },
      { name: "holdNewDependencies", label: "Ask before new dependencies", says: "A PR that adds or changes a dependency waits for your word." },
    ],
  },
];

function TrackCard({ track, switches, open, apply }: { track: string; switches: SwitchValues; open: boolean; apply: Apply }) {
  const [floor, setFloor] = useDraft(String(switches.readyFloor));
  const toggle = (name: Toggle, checked: boolean) => {
    const value = String(checked);
    const ask = CONFIRM[name];
    if (ask?.value === value && !confirm(`${track}: ${ask.text}`)) return;
    void apply({ kind: "switch", track, name, value });
  };
  const floorChange: SettingsChange | undefined = floor !== String(switches.readyFloor) ? { kind: "switch", track, name: "readyFloor", value: floor } : undefined;
  return (
    <details className="card track-card" open={open}>
      <summary>
        <strong>{track}</strong>
        {switches.paused && <span className="badge ask">paused</span>}
      </summary>
      {TOGGLES.map((group) => (
        <div key={group.title}>
          <h3>{group.title}</h3>
          {group.items.map(({ name, label, says }) => (
            <label className="switch-row" key={name}>
              <input
                type="checkbox"
                className="switch"
                aria-label={`${track} ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
                title={changeCommand({ kind: "switch", track, name, value: String(!switches[name]) })}
                checked={switches[name]}
                onChange={(e) => toggle(name, e.target.checked)}
              />
              <span>
                {label}
                <span className="muted small">{says}</span>
              </span>
            </label>
          ))}
          {group.readyFloor && (
            <div className="switch-row">
              <input type="number" min={0} max={50} className="narrow" aria-label={`${track} ready floor`} value={floor} onChange={(e) => setFloor(e.target.value)} />
              <span>
                Ready floor
                <span className="muted small">The manager is told to brief more tickets when fewer than this many can start.</span>
                {floorChange !== undefined && (
                  <span className="pending">
                    <code>{changeCommand(floorChange)}</code>
                    <button type="button" onClick={() => void apply(floorChange)}>
                      Save
                    </button>
                  </span>
                )}
              </span>
            </div>
          )}
        </div>
      ))}
    </details>
  );
}
