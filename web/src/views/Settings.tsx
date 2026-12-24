import { type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { LooserGate, RoleChoices, RoleValues, SettingsChange, SettingsView, SmallWorkerValues, SwitchKey, SwitchValues, WebConfigKey, WebSettings } from "../../../src/web/shared";
import { changeCommand, sentValue } from "../../../src/web/shared";
import { switchChangeSigned } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { Badge, Card, EmptyState, ErrorState, LoadingState, type SelectOption, Tabs, TextField, Toggle } from "../components";
import { ago, api } from "../api";
import { signChange } from "../signed-config";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AdminSections, type ConfigSource, useConfig, useRemote } from "./Admin";
import { Appearance } from "./Appearance";
import { Roles } from "./Roles";
import { AREAS, areaOf, GENERAL_GROUPS, HOUSEKEEPING_GROUPS, searchSettings, settingHref, withRuntimes } from "./settings/areas";
import { ConfigGroups, ConfigSection } from "./settings/ConfigSection";
import { Safety } from "./settings/Safety";
import { confirmed, DraftRow, firstControl, helpOf, invalid, optionText, SettingLinks, SettingRow, settingLabel, useDraft } from "./settings/SettingRow";
import { invalidTime } from "./settings/validate";
import "./settings/settings.css";

export { useDraft };

interface Result {
  readonly text: string;
  readonly error: boolean;
}

/** The section a key with no row leads to. */
const CONFIG_FILE = "Config file";

/** The page shows one section at a time, under its tab, named in its address (`?section=`, or by the setting `?setting=` names). */
export const SECTIONS = [
  ...AREAS.map(({ id, label }) => ({ id, label })),
  { id: "advanced", label: CONFIG_FILE },
  { id: "history", label: "History" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

/** The id of a section that is gone, and the one that holds its rows now: an old link still opens them. */
const FORMER_SECTIONS: ReadonlyMap<string, SectionId> = new Map([["feedback", "housekeeping"]]);

const sectionHref = (id: string) => `/settings?section=${id}`;

/** Where the page is. Each read of the address makes a new object, so opening the same address again shows its row again. */
interface Place {
  readonly section: SectionId;
  /** The setting the address names, when a section here has a row for it, and the track or helper agent it is for. */
  readonly setting?: string | undefined;
  readonly scope?: string | undefined;
  /** The owner came here from a search result, which is gone now: the focus must land somewhere. */
  readonly followed: boolean;
}

function readPlace(followed: boolean): Place {
  const params = new URLSearchParams(location.search);
  const setting = params.get("setting") ?? undefined;
  const area = setting === undefined ? undefined : areaOf(setting);
  if (area !== undefined) return { section: area, setting, scope: params.get("in") ?? undefined, followed };
  const named = params.get("section") ?? "";
  return { section: FORMER_SECTIONS.get(named) ?? SECTIONS.find((s) => s.id === named)?.id ?? "general", followed };
}

/** The page's place, from its address, and the search that hides it; going anywhere clears the search. */
function usePlace() {
  const [place, setPlace] = useState(() => readPlace(false));
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  useEffect(() => {
    const onPop = () => {
      setPlace(readPlace(false));
      setQuery("");
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const open = (href: string) => {
    if (location.pathname + location.search !== href) history.pushState(null, "", href);
    setPlace(readPlace(searching));
    setQuery("");
  };
  const go = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    open(href);
  };
  return { place, query, setQuery, searching, open, go };
}

/** Opens, scrolls to and focuses the row a place names; false while the page has no such row. It never changes the setting. */
function showRow(page: HTMLElement, { setting, scope }: Place): boolean {
  // Compared, never put in a selector: the address may hold anything. A scope with no row must not fall back on another track's switch.
  const row = [...page.querySelectorAll<HTMLElement>("[data-setting]")].find((r) => r.dataset.setting === setting && (scope === undefined || r.dataset.scope === scope));
  if (row === undefined) return false;
  const card = row.closest("details");
  if (card !== null) card.open = true;
  row.scrollIntoView({ block: "center" });
  // A row the Tailscale page only shows has no control: it takes the focus itself.
  (firstControl(row) ?? row).focus({ preventScroll: true });
  return true;
}

const OWNER_ACTS = ["pointerdown", "keydown", "wheel"] as const;

/** Shows each new place's row once, waiting for a row that loads late until the owner does something. */
function useShownRow(page: RefObject<HTMLElement | null>, place: Place): void {
  useEffect(() => {
    const root = page.current;
    if (root === null || (place.setting !== undefined && showRow(root, place))) return;
    if (place.followed) root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    if (place.setting === undefined) return;
    const observer = new MutationObserver(() => {
      if (showRow(root, place)) stop();
    });
    const stop = () => {
      observer.disconnect();
      for (const type of OWNER_ACTS) removeEventListener(type, stop, true);
    };
    observer.observe(root, { childList: true, subtree: true });
    for (const type of OWNER_ACTS) addEventListener(type, stop, { capture: true, passive: true });
    return stop;
  }, [page, place]);
}

const FIND = "Find a setting";

export function Settings() {
  const { place, query, setQuery, searching, open, go } = usePlace();
  const { section } = place;
  const page = useRef<HTMLElement>(null);
  useShownRow(page, place);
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

  const apply = async (change: SettingsChange) => {
    try {
      // A track switch set to a value that loosens a safety check is signed once a passkey is registered.
      // Over Tailscale the local passkey never signs (/api/admin/sign is not served there): a remote passkey signs every change.
      const sign = change.kind === "switch" && switchChangeSigned(change.name, change.value) && remote?.passkey.registered === true;
      const assertion = onTailscale || sign ? await signChange(change, onTailscale) : undefined;
      const response = await api<{ command: string; settings: SettingsView }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      setView(response.settings);
      setResult({ text: `Ran: ${response.command}`, error: false });
    } catch (e) {
      setResult({ text: `Not changed: ${(e as Error).message}`, error: true });
    }
  };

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
        <Tracks tracks={view.tracks} defaults={view.defaults} apply={apply} />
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
    <section className="view" ref={page}>
      <div className="view-head">
        <h1>Settings</h1>
        {view !== undefined && <TextField type="search" className="setting-search" label={FIND} labelHidden placeholder={FIND} value={query} onChange={(e) => setQuery(e.target.value)} />}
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
          {/* Hidden, not unmounted, so drafts survive a search. The wrapper has no class: a display of its own would win over the attribute. */}
          <div hidden={searching}>
            {/* Tabs shows only the chosen tab's panel. Every tab has the same element as its panel, so choosing another one takes no section off the page. */}
            <Tabs
              label="Settings"
              tabs={SECTIONS.map(({ id, label }) => ({ id, label, panel: sections }))}
              selected={section}
              onSelect={(id) => {
                if (id !== section) open(sectionHref(id));
              }}
            />
          </div>
        </SettingLinks>
      )}
    </section>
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

export type Apply = (change: SettingsChange) => Promise<void>;
export type Defaults = SettingsView["defaults"];

function Tracks({ tracks, defaults, apply }: { tracks: SettingsView["tracks"]; defaults: Defaults; apply: Apply }) {
  return (
    <section aria-labelledby="track-switches">
      <h2 id="track-switches" className="k-sr-only">
        Tracks
      </h2>
      <p className="muted small">A switch takes effect as soon as you click it. One that loosens a safety check asks once more.</p>
      {tracks.length === 0 && <EmptyState title="No tracks yet. Add one on the Board." />}
      {tracks.map((t, i) => (
        <TrackCard key={t.ref} track={t.ref} switches={t.switches} looser={t.looser} defaults={defaults.switches} open={i === 0} apply={apply} />
      ))}
    </section>
  );
}

function History({ log }: { log: SettingsView["log"] }) {
  return (
    <section aria-labelledby="changes">
      <h2 id="changes" className="k-sr-only">
        History
      </h2>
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
      save={(value) => apply(change(value))}
    />
  );
}

function General({ settings, defaults, apply, config }: { settings: WebSettings; defaults: Defaults; apply: Apply; config: ConfigSource }) {
  return (
    <section aria-labelledby="general">
      <h2 id="general" className="k-sr-only">
        General
      </h2>
      <Appearance />
      <div className="setting-list">
        <ConfigRow setting="maxWorkingSessions" saved={String(settings.maxWorkingSessions)} defaults={defaults} field={{ kind: "number" }} apply={apply} />
        <ConfigRow setting="timeZone" saved={settings.timeZone} defaults={defaults} field={{ kind: "text" }} apply={apply} />
        <AwayHours current={settings.awayHours} fallback={defaults.config.awayHours} apply={apply} />
      </div>
      <ConfigGroups groups={GENERAL_GROUPS} config={config} notices />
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
  const error = invalid("awayHours", value, { nullable: true });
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

/** The badge of a gate looser than its default: where its value comes from. */
function looserText({ name, from }: LooserGate): string {
  return `looser than default, ${from === "gates" ? `from gates.${name}` : "set on this track"}`;
}

function SwitchRow({ track, name, on, fallback, looser, apply }: { track: string; name: ToggleName; on: boolean; fallback: boolean; looser: LooserGate | undefined; apply: Apply }) {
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
      looser={looser === undefined ? undefined : looserText(looser)}
      onReset={() => set(String(fallback))}
      onSave={() => undefined}
    >
      <Toggle label={settingLabel(setting, track)} hint={optionText(helpOf(setting), String(on))} checked={on} onChange={(checked) => set(String(checked))} />
    </SettingRow>
  );
}

function TrackCard({ track, switches, looser, defaults, open, apply }: { track: string; switches: SwitchValues; looser: readonly LooserGate[]; defaults: SwitchValues; open: boolean; apply: Apply }) {
  const floor = (value: string): SettingsChange => ({ kind: "switch", track, name: "readyFloor", value });
  const names = useTrackNames();
  return (
    <section aria-label={`Track ${track}`}>
      <Card className="setting-track">
        <details open={open}>
          <summary>
            <strong title={track}>{names.nameOf(track)}</strong>
            {names.withRef(track) !== track && <span className="muted">{track}</span>}
            {switches.paused && <Badge tone="warn">paused</Badge>}
          </summary>
          {TOGGLES.map((group) => (
            <div key={group.title} className="setting-list">
              <h3>{group.title}</h3>
              {group.items.map((name) => (
                <SwitchRow key={name} track={track} name={name} on={switches[name]} fallback={defaults[name]} looser={looser.find((gate) => gate.name === name)} apply={apply} />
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
      </Card>
    </section>
  );
}
