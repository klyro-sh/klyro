import { type MouseEvent, useEffect, useState } from "react";
import type { RoleChoices, RoleValues, SettingsChange, SettingsView, SmallWorkerValues, SwitchKey, SwitchValues, WebConfigKey, WebSettings } from "../../../src/web/shared";
import { changeCommand } from "../../../src/web/shared";
import { switchChangeSigned } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { Badge, Card, EmptyState, ErrorState, LoadingState, type SelectOption, TextField, Toggle } from "../components";
import { ago, api } from "../api";
import { signWithPasskey } from "../passkey";
import { usePoll } from "../usePoll";
import { AdminSections, signChange, useRemote } from "./Admin";
import { Appearance } from "./Appearance";
import { Roles } from "./Roles";
import { AREAS } from "./settings/areas";
import { confirmed, DraftRow, helpOf, invalid, optionText, SettingRow, settingLabel, useDraft } from "./settings/SettingRow";
import { invalidTime } from "./settings/validate";
import "./settings/settings.css";

export { useDraft };

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/** The page shows one section at a time, named in its address (`?section=`). */
export const SECTIONS = [
  ...AREAS.map(({ id, label }) => ({ id, label })),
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
  // This page is the Tailscale origin, where every settings change needs a remote passkey's signature.
  const onTailscale = useActions().remote;

  const apply = async (change: SettingsChange) => {
    try {
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      // Over Tailscale the local passkey never signs (/api/admin/sign is not served there): a remote passkey signs every change.
      const sign = change.kind === "switch" && switchChangeSigned(change.name, change.value) && remote?.passkey.registered === true;
      const assertion = onTailscale
        ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "settings", change } }))
        : sign
          ? await signChange(change)
          : undefined;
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
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} />}
      {view === undefined && polled.error === undefined && <LoadingState />}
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
              <General settings={view.settings} defaults={view.defaults} apply={apply} />
            </div>
            <div hidden={section !== "roles"}>
              <Roles settings={view.settings} defaults={view.defaults} apply={apply} />
            </div>
            <div hidden={section !== "tracks"}>
              <Tracks tracks={view.tracks} defaults={view.defaults} apply={apply} />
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

export type Apply = (change: SettingsChange) => Promise<void>;
export type Defaults = SettingsView["defaults"];

function Tracks({ tracks, defaults, apply }: { tracks: SettingsView["tracks"]; defaults: Defaults; apply: Apply }) {
  return (
    <section aria-labelledby="track-switches">
      <h2 id="track-switches">Tracks</h2>
      <p className="muted small">A switch takes effect as soon as you click it. One that loosens a safety check asks once more.</p>
      {tracks.length === 0 && <EmptyState title="No tracks yet. Add one on Now." />}
      {tracks.map((t, i) => (
        <TrackCard key={t.ref} track={t.ref} switches={t.switches} defaults={defaults.switches} open={i === 0} apply={apply} />
      ))}
    </section>
  );
}

function History({ log }: { log: SettingsView["log"] }) {
  return (
    <section aria-labelledby="changes">
      <h2 id="changes">Recent changes</h2>
      {log.length === 0 ? (
        <EmptyState title="No changes yet." />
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

/** A config row that sends its value through apply. */
function ConfigRow({ setting, saved, defaults, nullable, field, apply }: { setting: WebConfigKey; saved: string; defaults: Defaults; nullable?: boolean; field: Parameters<typeof DraftRow>[0]["field"]; apply: Apply }) {
  const change = (value: string): SettingsChange => ({ kind: "config", key: setting, value });
  return (
    <DraftRow
      setting={setting}
      saved={saved}
      fallback={defaults.config[setting]}
      nullable={nullable}
      field={field}
      command={(value) => changeCommand(change(value))}
      save={(value) => void apply(change(value))}
    />
  );
}

function General({ settings, defaults, apply }: { settings: WebSettings; defaults: Defaults; apply: Apply }) {
  return (
    <section aria-labelledby="general">
      <h2 id="general">General</h2>
      <Appearance />
      <div className="setting-list">
        <ConfigRow setting="maxWorkingSessions" saved={String(settings.maxWorkingSessions)} defaults={defaults} field={{ kind: "number" }} apply={apply} />
        <ConfigRow setting="timeZone" saved={settings.timeZone} defaults={defaults} field={{ kind: "text" }} apply={apply} />
        <AwayHours current={settings.awayHours} fallback={defaults.config.awayHours} apply={apply} />
      </div>
    </section>
  );
}

function AwayHours({ current, fallback, apply }: { current: WebSettings["awayHours"]; fallback: string; apply: Apply }) {
  const [on, setOn] = useState(current !== null);
  const [start, setStart] = useState(current?.start ?? "23:00");
  const [end, setEnd] = useState(current?.end ?? "07:00");
  // Plain values, not the object: a poll brings a new object with the same hours, which must not wipe a draft.
  const saved = current === null ? "null" : JSON.stringify(current);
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
  const error = invalid("awayHours", value);
  const change: SettingsChange = { kind: "config", key: "awayHours", value };
  const reset = () => {
    if (fallback === "null") return setOn(false);
    const hours = JSON.parse(fallback) as { start: string; end: string };
    setOn(true);
    setStart(hours.start);
    setEnd(hours.end);
  };
  return (
    <SettingRow
      setting="awayHours"
      saved={saved}
      fallback={fallback}
      draft={value}
      error={error}
      onReset={reset}
      change={value !== saved ? changeCommand(change) : undefined}
      onSave={() => {
        if (error !== undefined || !confirmed("awayHours", value)) return;
        void apply(change);
      }}
    >
      <div className="setting-away">
        <Toggle label="Away hours" checked={on} onChange={setOn} />
        <TextField label="Away from" type="time" value={start} disabled={!on} error={on ? invalidTime(start) : undefined} onChange={(e) => setStart(e.target.value)} />
        <TextField label="Away until" type="time" value={end} disabled={!on} error={on ? invalidTime(end) : undefined} onChange={(e) => setEnd(e.target.value)} />
      </div>
    </SettingRow>
  );
}

const sent = (value: string | number | null): string => (value === null ? "null" : String(value));

export function RoleSettings({ role, values, defaults, apply }: { role: "manager" | "worker" | "triage"; values: RoleValues & { readonly small?: SmallWorkerValues }; defaults: Defaults; apply: Apply }) {
  const fallback = role === "triage" ? "The manager's" : "Claude Code's default";
  return (
    <>
      <ModelEffortRows keys={{ model: `sessions.${role}.model`, effort: `sessions.${role}.effort` }} fallback={fallback} values={values} choices={values.choices} defaults={defaults} apply={apply} />
      {values.choices.autoCompact && (
        <ConfigRow
          setting={`sessions.${role}.autoCompactPercent`}
          saved={sent(values.autoCompactPercent)}
          defaults={defaults}
          nullable
          field={{ kind: "number", placeholder: "Claude Code's default" }}
          apply={apply}
        />
      )}
      {values.choices.remoteControl && (
        <ConfigRow
          setting={`sessions.${role}.remoteControl`}
          saved={values.remoteControl}
          defaults={defaults}
          field={{
            kind: "select",
            options: [
              { value: "off", label: "Off" },
              { value: "owner", label: "Your Claude Code setting" },
            ],
          }}
          apply={apply}
        />
      )}
      {role === "worker" && values.small !== undefined && (
        <>
          <h4>Small tickets</h4>
          <p className="muted">For a ticket whose brief says size: small. Empty uses the worker's.</p>
          <ModelEffortRows
            keys={{ model: "sessions.worker.small.model", effort: "sessions.worker.small.effort" }}
            fallback="The worker's"
            values={values.small}
            choices={values.choices}
            defaults={defaults}
            apply={apply}
          />
        </>
      )}
    </>
  );
}

/**
 * A model row and an effort row, for a session role or the worker's small
 * tickets: an emptied field saves "null", which falls back on `fallback`.
 * The role's runtime decides what they offer: a model select when it takes
 * no model outside its list, and no effort row when it has no effort levels.
 */
function ModelEffortRows({
  keys,
  fallback,
  values,
  choices,
  defaults,
  apply,
}: {
  keys: { model: WebConfigKey; effort: WebConfigKey };
  fallback: string;
  values: Pick<RoleValues, "model" | "effort">;
  choices: RoleChoices;
  defaults: Defaults;
  apply: Apply;
}) {
  const listed = (names: readonly string[]): SelectOption[] => [{ value: "", label: fallback }, ...names.map((name) => ({ value: name, label: name }))];
  return (
    <>
      <ConfigRow
        setting={keys.model}
        saved={sent(values.model)}
        defaults={defaults}
        nullable
        field={choices.acceptsOtherModels ? { kind: "text", placeholder: fallback } : { kind: "select", options: listed(choices.models) }}
        apply={apply}
      />
      {choices.effortLevels.length > 0 && (
        <ConfigRow setting={keys.effort} saved={sent(values.effort)} defaults={defaults} nullable field={{ kind: "select", options: listed(choices.effortLevels) }} apply={apply} />
      )}
    </>
  );
}

type ToggleName = Exclude<SwitchKey, "readyFloor">;

/** A track's switches, in the order work goes: taking tickets, then merging. */
const TOGGLES: ReadonlyArray<{ title: string; readyFloor?: true; items: readonly ToggleName[] }> = [
  { title: "Taking tickets", readyFloor: true, items: ["paused", "requireBriefReview"] },
  { title: "Merging", items: ["autoMerge", "requireSignature", "qualityGate", "scenarioBeforeMerge", "holdNewDependencies"] },
];

function SwitchRow({ track, name, on, fallback, apply }: { track: string; name: ToggleName; on: boolean; fallback: boolean; apply: Apply }) {
  const setting = `track.${name}`;
  // Changes that loosen a safety check ask once more before they run; the question is the catalogue's.
  const set = (value: string) => {
    if (!confirmed(setting, value, track)) return;
    void apply({ kind: "switch", track, name, value });
  };
  return (
    <SettingRow
      setting={setting}
      scope={track}
      saved={String(on)}
      fallback={String(fallback)}
      draft={String(on)}
      command={changeCommand({ kind: "switch", track, name, value: String(!on) })}
      onReset={() => set(String(fallback))}
      onSave={() => undefined}
    >
      <Toggle label={settingLabel(setting, track)} hint={optionText(helpOf(setting), String(on))} checked={on} onChange={(checked) => set(String(checked))} />
    </SettingRow>
  );
}

function TrackCard({ track, switches, defaults, open, apply }: { track: string; switches: SwitchValues; defaults: SwitchValues; open: boolean; apply: Apply }) {
  const floor = (value: string): SettingsChange => ({ kind: "switch", track, name: "readyFloor", value });
  return (
    <section aria-label={`Track ${track}`}>
      <Card className="setting-track">
        <details open={open}>
          <summary>
            <strong>{track}</strong>
            {switches.paused && <Badge tone="warn">paused</Badge>}
          </summary>
          {TOGGLES.map((group) => (
            <div key={group.title} className="setting-list">
              <h3>{group.title}</h3>
              {group.items.map((name) => (
                <SwitchRow key={name} track={track} name={name} on={switches[name]} fallback={defaults[name]} apply={apply} />
              ))}
              {group.readyFloor && (
                <DraftRow
                  setting="track.readyFloor"
                  scope={track}
                  saved={String(switches.readyFloor)}
                  fallback={String(defaults.readyFloor)}
                  field={{ kind: "number" }}
                  command={(value) => changeCommand(floor(value))}
                  save={(value) => void apply(floor(value))}
                />
              )}
            </div>
          ))}
        </details>
      </Card>
    </section>
  );
}
