import { SWITCHES } from "../../../../src/web/shared.js";
import type { ConfigField } from "../../../../src/web/shared-admin.js";
import { DEFAULT_RUNTIME_ID, SESSION_ROLES } from "../../../../src/runtimes/choices.js";
import { runtimeSetting, settingHelp, SETTINGS_HELP, type SettingsHelp } from "../../../../src/web/shared-settings-help.js";

/** A key whose row has no control on any page, and how its value is changed instead. */
export interface ShownOnly {
  readonly how: (fields: readonly ConfigField[]) => string;
  /** The value for the `klyro config set` command the row ends with. */
  readonly command?: string;
  /** When the row is only shown; always, without it. */
  readonly when?: (field: ConfigField) => boolean;
}

/** A block in a section: its heading, the line that says what it is for, its keys, and which of them are only shown. */
export interface SettingGroup {
  readonly title: string;
  readonly about: string;
  readonly keys: readonly string[];
  readonly shown?: Readonly<Record<string, ShownOnly>>;
}

/** The group of Safety that holds every runtime (Runtimes.tsx): its keys here are those of the built-in one, and another's follow its id. */
export const RUNTIMES_GROUP = "Runtimes";

/** The Safety section's keys, in the groups it shows them in. */
export const SAFETY_GROUPS = [
  { title: "Sandbox", about: "What sessions may read, and which folders and hosts a worker's commands may use.", keys: ["sessions.sandbox.enabled", "sessions.sandbox.whenUnavailable", "sessions.sandbox.writable", "sessions.network.allow", "sessions.network.egressProxy"] },
  { title: RUNTIMES_GROUP, about: "The AI programs Klyro runs, and how each one starts.", keys: ["runtimes.claude-code.plugin", "runtimes.claude-code.permissionMode", "runtimes.claude-code.command"] },
  {
    title: "What Klyro asks you first",
    about: "What waits for your answer, and what may go ahead without it.",
    keys: ["gates.autoMerge", "gates.holdNewDependencies", "gates.requireSignature", "gates.acceptResults", "gates.upheldFindings", "gates.messagePeople", "gates.breakingChanges", "gates.folderTrust"],
  },
  { title: "Before a merge", about: "What a pull request must pass, and which files make Klyro ask you.", keys: ["qualityGate.requiredScanners", "qualityGate.semgrepConfig", "github.checksApp.id", "sensitivePaths", "gates.sensitiveExcept", "github.acceptedBypass"] },
] as const satisfies readonly SettingGroup[];

/** The Housekeeping section's keys: what Klyro cleans, keeps, updates and watches on its own, and what the daily triage does with logged friction. */
export const HOUSEKEEPING_GROUPS = [
  { title: "Janitor", about: "Cleans up what finished tickets leave behind.", keys: ["janitor.enabled", "janitor.intervalMinutes", "janitor.docker", "janitor.disposableIgnored", "janitor.reportKeptAfterDays", "janitor.warnGb", "janitor.findingDays"] },
  { title: "Memory digest", about: "A regular look at what sessions noted.", keys: ["memoryDigest.enabled", "memoryDigest.at", "memoryDigest.minActivity"] },
  { title: "Snapshots", about: "Copies of Klyro's state, and how long they are kept.", keys: ["snapshots.dir", "snapshots.keepDays"] },
  { title: "Updates", about: "How Klyro itself stays up to date.", keys: ["updates.channel", "updates.auto", "updates.intervalMinutes"] },
  { title: "Release reminder", about: "When Klyro reminds you that a release is due.", keys: ["releaseReminder.repo", "releaseReminder.afterDays", "releaseReminder.versionPullRequest"] },
  { title: "Lookout", about: "Asks a model for the likely cause of a new or worse signal on System > Health.", keys: ["lookout.enabled"] },
  { title: "Stalled sessions", about: "What Klyro does when a session stops making progress.", keys: ["watchdog.autoFix", "watchdog.thresholdMinutes", "watchdog.capPerHour", "watchdog.stopAfter"] },
  { title: "GitHub reads", about: "How Klyro stays within your GitHub limit.", keys: ["github.budgetGuardPercent", "github.searchSpacingMs"] },
  { title: "Daily triage", about: "The daily session that works on logged problems with Klyro, and the weekly scorecard.", keys: ["selfImprovement.enabled", "selfImprovement.triageStopAfter", "selfImprovement.fixes", "selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.qualityGate", "selfImprovement.repo"] },
] as const satisfies readonly SettingGroup[];

const holds = (fields: readonly ConfigField[], key: string, value: string): boolean => fields.some((f) => f.key === key && f.value === value);

/** Set up and turn off write these two together with the route in tailscale serve. */
const REMOTE_SHOWN = {
  "remote.enabled": {
    how: (fields) =>
      holds(fields, "remote.enabled", "true") && holds(fields, "remote.login", "null")
        ? "Set up is not finished: no Tailscale login is recorded, so Klyro serves nothing over Tailscale. Press Set up under Remote access above."
        : "Set up and Turn off, under Remote access above, change this together with the route in tailscale serve.",
  },
  "remote.login": { how: () => "Set up, under Remote access above, records the Tailscale login of Klyro's Mac. Turn off keeps it." },
} as const satisfies Readonly<Record<string, ShownOnly>>;

const PROVIDERS_SHOWN = {
  "providers.codeHost": {
    how: () => "There is only one choice today, so there is nothing to change.",
    // A saved value that is not the one choice keeps its control, so that it can be reset.
    when: ({ choices, value }) => choices?.length === 1 && value === JSON.stringify(choices[0]),
  },
} as const satisfies Readonly<Record<string, ShownOnly>>;

/** The groups of Access, below its cards: remote access, and the two pages' own port and sign-in. */
export const ACCESS_GROUPS = [
  { title: "Remote access", about: "How Klyro is served over Tailscale.", keys: ["remote.enabled", "remote.login", "remote.full", "remote.port", "remote.httpsPort"], shown: REMOTE_SHOWN },
  { title: "This Mac", about: "The port of the page on Klyro's Mac, and the passkey sign-in of that page and the Tailscale page.", keys: ["inbox.port", "identity.signIn"] },
] as const satisfies readonly SettingGroup[];

/** The groups of General built on the config view, below its other rows. */
export const GENERAL_GROUPS = [
  { title: "Runner", about: "How often Klyro looks for tickets to start.", keys: ["runner.intervalMinutes"] },
  { title: "Providers", about: "Where your tickets and your code live.", keys: ["providers.tracker", "providers.linear", "providers.codeHost", "providers.repoCodeHosts"], shown: PROVIDERS_SHOWN },
  { title: "Push notifications", about: "What sends a push to your phone, and when it stays quiet.", keys: ["push.decisions", "push.merges", "push.questions", "push.failedChecks", "push.quietHours"] },
] as const satisfies readonly SettingGroup[];

const keysOf = (groups: readonly SettingGroup[]): readonly string[] => groups.flatMap((group) => group.keys);

/**
 * The settings areas this page shows row by row, each with what a phone's list says of it (`holds`) and the catalogue keys
 * (src/web/shared-settings-help.ts) it has.
 * The keys in an area's `groups` are built on the config view (ConfigSection.tsx), an area's
 * other keys on the page's own settings. A key in no area is in WITHOUT_ROW.
 */
export const AREAS = [
  { id: "general", label: "General", holds: "Theme, workers at once, time zone, away hours, providers, push notifications", groups: GENERAL_GROUPS, keys: ["maxWorkingSessions", "timeZone", "awayHours", ...keysOf(GENERAL_GROUPS)] },
  {
    id: "roles",
    label: "Roles",
    holds: "Runtime, model, effort and instructions of each role",
    keys: [
      "defaultRuntime",
      ...SESSION_ROLES.flatMap((role) => ["model", "effort", "autoCompactPercent", "remoteControl"].map((name) => `sessions.${role}.${name}`)),
      "sessions.worker.small.model",
      "sessions.worker.small.effort",
      "sessions.agents",
      ...SESSION_ROLES.map((role) => `sessions.${role}.runtime`),
      "sessions.worker.allowPreviewRuntime",
      "inbox.blindPickRuntime",
      "inbox.blindPickModel",
      ...Object.keys(SETTINGS_HELP).filter((key) => key.startsWith("sessions.agentRuntimes.")),
    ],
  },
  { id: "tracks", label: "Tracks", holds: "The switches of each track", keys: SWITCHES.map((name) => `track.${name}`) },
  { id: "safety", label: "Safety", holds: "Sandbox, AI runtimes, what Klyro asks you first", groups: SAFETY_GROUPS, keys: keysOf(SAFETY_GROUPS) },
  { id: "housekeeping", label: "Housekeeping", holds: "Clean-up, snapshots, updates, daily triage", groups: HOUSEKEEPING_GROUPS, keys: keysOf(HOUSEKEEPING_GROUPS) },
  { id: "access", label: "Access", holds: "Passkey, remote access, signed-in devices", groups: ACCESS_GROUPS, keys: keysOf(ACCESS_GROUPS) },
] as const satisfies ReadonlyArray<{ id: string; label: string; holds: string; keys: readonly string[]; groups?: readonly SettingGroup[] }>;

/** The part at the end of General that a key with no row leads to, and the `?section=` that opens it. */
export const CONFIG_FILE_PART = "config-file";
export const CONFIG_FILE_ADDRESS = "advanced";

/** The page shows one section at a time, under its tab or on a phone as a screen of its own, named in its address (`?section=`, or by the setting `?setting=` names). */
export const SECTIONS = [
  ...AREAS.map(({ id, label, holds }) => ({ id, label, holds })),
  { id: "history", label: "History", holds: "What changed, and from where" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

export const sectionHref = (id: string) => `/settings?section=${id}`;

/** Every key that has a row with no control, from the groups above. */
export const SHOWN_ONLY: ReadonlyMap<string, ShownOnly> = new Map(
  AREAS.flatMap((area): readonly SettingGroup[] => ("groups" in area ? area.groups : [])).flatMap((group) => Object.entries(group.shown ?? {})),
);

/** How a field's value is changed when its row has no control; undefined when it has one. */
export function shownOnly(field: ConfigField): ShownOnly | undefined {
  const shown = SHOWN_ONLY.get(field.key);
  return shown?.when === undefined || shown.when(field) ? shown : undefined;
}

/** Every config key with no row on the page, and how each is changed: the config file part of General lists them. */
export const WITHOUT_ROW: Readonly<Record<string, ShownOnly>> = {
  runtimes: {
    how: () => "Safety has a row for each setting of each runtime, and adds and removes a runtime. To set them all at once, run this in a terminal on Klyro's Mac:",
    command: '{"<id>":{"kind":"<kind>"}}',
  },
};

export type AreaId = (typeof AREAS)[number]["id"];

/** Whether the key is a setting of a runtime other than the built-in one, configured or not. */
const ofOtherRuntime = (key: string): boolean => (runtimeSetting(key)?.id ?? DEFAULT_RUNTIME_ID) !== DEFAULT_RUNTIME_ID;

/** Whether a key's value is a runtime's id: the default, a role's, the blind pick's or a helper agent's. */
export function namesRuntime(key: string): boolean {
  return /(?:^defaultRuntime|\.runtime|\.blindPickRuntime|\.agentRuntimes\.[^.]+)$/.test(key);
}

/** The section with the config file part, which lists the keys with no row. */
export const CONFIG_FILE_SECTION: AreaId = "general";

/** The area a setting belongs to, or undefined when no area on this page shows it. */
export function areaOf(key: string): AreaId | undefined {
  if (ofOtherRuntime(key)) return "safety";
  return AREAS.find((area) => (area.keys as readonly string[]).includes(key))?.id;
}

/** The name of the section a setting's address opens. */
export const sectionLabelOf = (key: string): string | undefined => AREAS.find((area) => area.id === (areaOf(key) ?? CONFIG_FILE_SECTION))?.label;

/** A setting's own address, or that of General's config file part for a key with no row on this page. `scope` is the row's track ref or helper agent name. */
export function settingHref(key: string, scope?: string): string {
  if (areaOf(key) === undefined) return sectionHref(CONFIG_FILE_ADDRESS);
  return `/settings?setting=${encodeURIComponent(key)}${scope === undefined ? "" : `&in=${encodeURIComponent(scope)}`}`;
}

/** The catalogue with the settings of the other runtimes the config view lists, which it has no entry for. */
export function withRuntimes(fields: readonly Pick<ConfigField, "key">[]): SettingsHelp {
  const others = fields.flatMap(({ key }) => {
    const help = ofOtherRuntime(key) ? settingHelp(key) : undefined;
    return help === undefined ? [] : [[key, help] as const];
  });
  return { ...SETTINGS_HELP, ...Object.fromEntries(others) };
}

/** The keys of `help`, in its order, whose key, title or help holds every word of the query. */
export function searchSettings(query: string, help: SettingsHelp = SETTINGS_HELP): string[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return [];
  return Object.entries(help)
    .filter(([key, { title, what, when }]) => {
      const text = [key, title, what, when].join("\n").toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .map(([key]) => key);
}
