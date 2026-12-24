import { type MouseEvent, useEffect, useRef, useState } from "react";
import type { LooserGate, RoleChoices, RoleValues, SettingsChange, SettingsView, SmallWorkerValues, SwitchKey, SwitchValues, WebConfigKey, WebSettings } from "../../../src/web/shared";
import { changeCommand, sentValue } from "../../../src/web/shared";
import { switchChangeSigned } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { Badge, Button, EmptyState, ErrorState, LoadingState, type SelectOption, Tabs, TextField, Toggle } from "../components";
import { ago, api } from "../api";
import { signChange } from "../signed-config";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AdminSections, type ConfigSource, useConfig, useRemote } from "./Admin";
import { Roles } from "./Roles";
import { AREAS, areaOf, CONFIG_FILE, GENERAL_GROUPS, HOUSEKEEPING_GROUPS, searchSettings, sectionHref, SECTIONS, settingHref, withRuntimes } from "./settings/areas";
import { ConfigGroups, ConfigSection } from "./settings/ConfigSection";
import type { SettingResult as Result } from "./settings/bar-state";
import { DraftBar, Drafts, useResult } from "./settings/drafts";
import { Safety } from "./settings/Safety";
import { SectionHeading } from "./settings/SectionHeading";
import { SectionList } from "./settings/SectionList";
import { confirmed, DraftRow, helpOf, invalid, SettingLinks, SettingRow, settingLabel, useDraft } from "./settings/SettingRow";
import { useArrival, usePlace, useWidthFocus } from "./settings/use-place";
import { invalidTime } from "./settings/validate";
import { ThemeRow } from "./ThemeRow";
import "./settings/settings.css";

export { useDraft };

const FIND = "Find a setting";

/** `moved` says that the owner came here inside the app, not with a page load. */
export function Settings({ moved = false }: { moved?: boolean }) {
  const { place, narrow, listed, alone, query, setQuery, searching, open, go, back } = usePlace(moved);
  // The list counts as no section, so what a section reads only while it shows waits for it.
  const section = listed ? undefined : (place.section ?? "general");
  const page = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useArrival(page, heading, place, narrow);
  useWidthFocus(page, heading, narrow);
  const polled = usePoll(() => api<SettingsView>("/api/settings"), 60_000, { on: ["config", "switches", "away"] });
  const [result, setResult] = useState<Result>();
  const [view, setView] = useState<SettingsView>();
  useEffect(() => setView(polled.data), [polled.data]);
  const [remote, setRemote, reloadRemote] = useRemote();
  const source = useConfig();
  // The lists of runtimes in Roles come from GET /settings: they are read again as soon as a change here may alter them.
  const config: ConfigSource = {
    ...source,
    save: async (field, value) => {
      const done = await source.save(field, value);
      if (!done.error && (field.key === "defaultRuntime" || field.key.split(".")[0] === "runtimes")) void polled.reload();
      return done;
    },
  };
  const hits = searchSettings(query, withRuntimes(source.view?.fields ?? []));
  // A role's runtime decides what names a runtime in Safety, and what the rows of the roles offer.
  const runtimeChanged = async () => {
    await Promise.all([polled.reload(), source.reload()]);
  };
  // This page is the Tailscale origin, where every settings change needs a remote passkey's signature.
  const onTailscale = useActions().remote;

  const apply = async (change: SettingsChange): Promise<Result> => {
    try {
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      // Over Tailscale the local passkey never signs (/api/admin/sign is not served there): a remote passkey signs every change.
      const sign = change.kind === "switch" && switchChangeSigned(change.name, change.value) && remote?.passkey.registered === true;
      const assertion = onTailscale || sign ? await signChange(change, onTailscale) : undefined;
      const response = await api<{ command: string; settings: SettingsView }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      setView(response.settings);
      return { text: `Ran: ${response.command}`, error: false };
    } catch (e) {
      return { text: `Not changed: ${(e as Error).message}`, error: true };
    }
  };
  // A track's switch says at the top of the page what it did; every other row says it itself.
  const flip = async (change: SettingsChange) => setResult(await apply(change));

  // Every section stays mounted, so a draft survives a look at another section.
  const sections = view !== undefined && (
    <div className="settings-body">
      <div hidden={section !== "general"}>
        <General settings={view.settings} defaults={view.defaults} apply={apply} config={config} />
      </div>
      <div hidden={section !== "roles"}>
        <Roles settings={view.settings} defaults={view.defaults} apply={apply} config={config} changed={runtimeChanged} />
      </div>
      <div hidden={section !== "tracks"}>
        <Tracks tracks={view.tracks} defaults={view.defaults} apply={apply} flip={flip} />
      </div>
      <div hidden={section !== "safety"}>
        <Safety config={config} />
      </div>
      <div hidden={section !== "housekeeping"}>
        <ConfigSection id="housekeeping" title="Housekeeping" headingHidden groups={HOUSEKEEPING_GROUPS} config={config} />
      </div>
      <AdminSections section={section} config={config} remote={remote} setRemote={setRemote} reload={reloadRemote} />
      <div hidden={section !== "history"}>
        <History log={view.log} />
      </div>
    </div>
  );

  return (
    <Drafts>
      <section className="view" ref={page}>
        {alone && (
          <Button variant="text" className="setting-back" onClick={back}>
            Back
          </Button>
        )}
        <div className="view-head">
          <h1 ref={heading} tabIndex={-1}>
            {alone ? SECTIONS.find((s) => s.id === section)?.label : "Settings"}
          </h1>
          {view !== undefined && !alone && <TextField type="search" className="setting-search" label={FIND} labelHidden placeholder={FIND} value={query} onChange={(e) => setQuery(e.target.value)} />}
        </div>
        <p className={result?.error ? "status error" : "status"} role="status" aria-live="polite">
          {result?.text ?? ""}
        </p>
        {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} />}
        {view === undefined && polled.error === undefined && <LoadingState />}
        {view !== undefined && (
          <SettingLinks value={go}>
            <p className="k-sr-only" role="status">
              {searching && (hits.length === 1 ? "1 setting matches." : `${hits.length} settings match.`)}
            </p>
            {searching && <SearchResults hits={hits} go={go} />}
            {listed && !searching && <SectionList go={go} />}
            {/* Hidden, not unmounted, so drafts survive a search and a phone's list. The wrapper has no class: a display of its own would win over the attribute. */}
            <div hidden={listed || searching}>
              {/* Tabs shows only the chosen tab's panel. Every tab has the same element as its panel, so choosing another one takes no section off the page, and nor does a change of width. */}
              <Tabs
                label="Settings"
                tabs={SECTIONS.map(({ id, label }) => ({ id, label, panel: sections }))}
                listHidden={narrow}
                selected={section ?? "general"}
                onSelect={(id) => {
                  if (id !== section) open(sectionHref(id));
                }}
              />
            </div>
          </SettingLinks>
        )}
        <DraftBar heading={heading} />
      </section>
    </Drafts>
  );
}

function SearchResults({ hits, go }: { hits: readonly string[]; go: (event: MouseEvent<HTMLAnchorElement>, href: string) => void }) {
  return (
    <section aria-label="Search results">
      {hits.length === 0 ? (
        <EmptyState title="No setting matches." />
      ) : (
        <ul className="setting-results">
          {hits.map((key) => (
            <li key={key}>
              <a href={settingHref(key)} onClick={(e) => go(e, settingHref(key))}>
                {helpOf(key).title}
              </a>
              <span className="muted small">{AREAS.find((area) => area.id === areaOf(key))?.label ?? CONFIG_FILE}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Sends a change and says what came of it. */
export type Apply = (change: SettingsChange) => Promise<Result>;
/** Sends a track's switch, whose result the page's own status line says. */
type Flip = (change: SettingsChange) => Promise<void>;
export type Defaults = SettingsView["defaults"];

function Tracks({ tracks, defaults, apply, flip }: { tracks: SettingsView["tracks"]; defaults: Defaults; apply: Apply; flip: Flip }) {
  return (
    <section aria-labelledby="track-switches">
      <SectionHeading id="track-switches">Tracks</SectionHeading>
      <p className="muted small">A switch takes effect as soon as you click it. One that loosens a safety check asks once more.</p>
      {tracks.length === 0 && <EmptyState title="No tracks yet. Add one on the Board." />}
      {tracks.map((t, i) => (
        <TrackDetails key={t.ref} track={t.ref} switches={t.switches} looser={t.looser} defaults={defaults.switches} open={i === 0} apply={apply} flip={flip} />
      ))}
    </section>
  );
}

function History({ log }: { log: SettingsView["log"] }) {
  return (
    <section aria-labelledby="changes">
      <SectionHeading id="changes">History</SectionHeading>
      {log.length === 0 ? (
        <EmptyState title="No changes yet." />
      ) : (
        <ul className="setting-history">
          {log.map((entry, i) => (
            <li key={i}>
              <code>{entry.command}</code>
              {entry.note !== undefined && <span>{entry.note}</span>}
              <span className="muted">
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
      save={(value) => apply(change(value))}
    />
  );
}

function General({ settings, defaults, apply, config }: { settings: WebSettings; defaults: Defaults; apply: Apply; config: ConfigSource }) {
  return (
    <section aria-labelledby="general">
      <SectionHeading id="general">General</SectionHeading>
      <div className="setting-list">
        <ThemeRow />
        <ConfigRow setting="maxWorkingSessions" saved={String(settings.maxWorkingSessions)} defaults={defaults} field={{ kind: "number" }} apply={apply} />
        <ConfigRow setting="timeZone" saved={settings.timeZone} defaults={defaults} field={{ kind: "text" }} apply={apply} />
        <AwayHours current={settings.awayHours} fallback={defaults.config.awayHours} apply={apply} />
      </div>
      <ConfigGroups groups={GENERAL_GROUPS} config={config} notices />
    </section>
  );
}

type Hours = NonNullable<WebSettings["awayHours"]>;

/** Away hours as the bar writes them, from their JSON: "Off" or "22:00 to 07:00". */
function hoursText(json: string): string {
  if (json === "null") return "Off";
  const { start, end } = JSON.parse(json) as Hours;
  return `${start} to ${end}`;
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
  const error = invalid("awayHours", value, { nullable: true });
  const change = (hours: string): SettingsChange => ({ kind: "config", key: "awayHours", value: hours });
  const [result, send] = useResult((hours) => apply(change(hours)));
  const put = (json: string) => {
    if (json === "null") return setOn(false);
    const hours = JSON.parse(json) as Hours;
    setOn(true);
    setStart(hours.start);
    setEnd(hours.end);
  };
  return (
    <SettingRow
      setting="awayHours"
      shape="parts"
      saved={saved}
      fallback={fallback}
      draft={value}
      error={error}
      onReset={() => put(fallback)}
      edit={{
        command: changeCommand(change(value)),
        say: hoursText,
        onSave: async () => (error !== undefined || !confirmed("awayHours", value) ? undefined : send(value)),
        onUndo: put,
      }}
      result={result.text === "" ? undefined : result}
    >
      {(describedBy, busy) => (
        <div className="setting-away">
          <Toggle label="Away hours" labelHidden describedBy={describedBy} checked={on} disabled={busy} onChange={setOn} />
          <TextField label="Away from" type="time" value={start} disabled={busy || !on} error={on ? invalidTime(start) : undefined} onChange={(e) => setStart(e.target.value)} />
          <TextField label="Away until" type="time" value={end} disabled={busy || !on} error={on ? invalidTime(end) : undefined} onChange={(e) => setEnd(e.target.value)} />
        </div>
      )}
    </SettingRow>
  );
}

export function RoleSettings({ role, values, defaults, apply }: { role: "manager" | "worker" | "triage"; values: RoleValues & { readonly small?: SmallWorkerValues }; defaults: Defaults; apply: Apply }) {
  const fallback = role === "triage" ? "The manager's" : `${values.choices.runtime}'s default`;
  return (
    <>
      <ModelEffortRows keys={{ model: `sessions.${role}.model`, effort: `sessions.${role}.effort` }} fallback={fallback} values={values} choices={values.choices} defaults={defaults} apply={apply} />
      {values.choices.autoCompact && (
        <ConfigRow
          setting={`sessions.${role}.autoCompactPercent`}
          saved={sentValue(values.autoCompactPercent)}
          defaults={defaults}
          nullable
          field={{ kind: "number", placeholder: `${values.choices.runtime}'s default` }}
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
        saved={sentValue(values.model)}
        defaults={defaults}
        nullable
        field={choices.acceptsOtherModels ? { kind: "text", placeholder: fallback } : { kind: "select", options: listed(choices.models) }}
        apply={apply}
      />
      {choices.effortLevels.length > 0 && (
        <ConfigRow setting={keys.effort} saved={sentValue(values.effort)} defaults={defaults} nullable field={{ kind: "select", options: listed(choices.effortLevels) }} apply={apply} />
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

/** The text of a gate looser than its default: where its value comes from. */
function looserText({ name, from }: LooserGate): string {
  return `looser than default, ${from === "gates" ? `from gates.${name}` : "set on this track"}`;
}

function SwitchRow({ track, name, on, fallback, looser, flip }: { track: string; name: ToggleName; on: boolean; fallback: boolean; looser: LooserGate | undefined; flip: Flip }) {
  const setting = `track.${name}`;
  // Changes that loosen a safety check ask once more before they run; the question is the catalogue's.
  const set = (value: string) => {
    if (!confirmed(setting, value, track)) return;
    void flip({ kind: "switch", track, name, value });
  };
  return (
    <SettingRow
      setting={setting}
      shape="switch"
      scope={track}
      saved={String(on)}
      fallback={String(fallback)}
      draft={String(on)}
      command={changeCommand({ kind: "switch", track, name, value: String(!on) })}
      looser={looser === undefined ? undefined : looserText(looser)}
      onReset={() => set(String(fallback))}
    >
      {(describedBy) => <Toggle label={settingLabel(setting, track)} labelHidden describedBy={describedBy} checked={on} onChange={(checked) => set(String(checked))} />}
    </SettingRow>
  );
}

function TrackDetails({ track, switches, looser, defaults, open, apply, flip }: { track: string; switches: SwitchValues; looser: readonly LooserGate[]; defaults: SwitchValues; open: boolean; apply: Apply; flip: Flip }) {
  const floor = (value: string): SettingsChange => ({ kind: "switch", track, name: "readyFloor", value });
  const names = useTrackNames();
  return (
    <section aria-label={`Track ${track}`}>
      <details className="setting-track" open={open}>
        <summary>
          <strong title={track}>{names.nameOf(track)}</strong>
          {names.withRef(track) !== track && <span className="muted">{track}</span>}
          {switches.paused && <Badge tone="warn">paused</Badge>}
        </summary>
        {TOGGLES.map((group) => (
          <div key={group.title} className="setting-list">
            <h3>{group.title}</h3>
            {group.items.map((name) => (
              <SwitchRow key={name} track={track} name={name} on={switches[name]} fallback={defaults[name]} looser={looser.find((gate) => gate.name === name)} flip={flip} />
            ))}
            {group.readyFloor && (
              <DraftRow
                setting="track.readyFloor"
                scope={track}
                saved={String(switches.readyFloor)}
                fallback={String(defaults.readyFloor)}
                field={{ kind: "number" }}
                command={(value) => changeCommand(floor(value))}
                save={(value) => apply(floor(value))}
              />
            )}
          </div>
        ))}
      </details>
    </section>
  );
}
