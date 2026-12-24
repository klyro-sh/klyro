import { SWITCHES } from "../../../../src/web/shared.js";
import { SETTINGS_HELP, type SettingsHelp } from "../../../../src/web/shared-settings-help.js";

/** A heading in a section, and the keys under it. */
export interface SettingGroup {
  readonly title: string;
  readonly keys: readonly string[];
}

/** The Safety section's keys, in the groups it shows them in. */
export const SAFETY_GROUPS = [
  { title: "Sandbox", keys: ["sessions.sandbox.enabled", "sessions.sandbox.whenUnavailable", "sessions.sandbox.writable", "sessions.network.allow"] },
  { title: "Claude Code", keys: ["runtimes.claude-code.plugin", "runtimes.claude-code.permissionMode", "runtimes.claude-code.command"] },
  { title: "Before a merge", keys: ["qualityGate.requiredScanners", "qualityGate.semgrepConfig", "github.checksApp.id", "sensitivePaths", "gates.sensitiveExcept", "github.acceptedBypass"] },
] as const satisfies readonly SettingGroup[];

/** The Housekeeping section's keys: what Klyro cleans, keeps, updates and watches on its own. */
export const HOUSEKEEPING_GROUPS = [
  { title: "Janitor", keys: ["janitor.enabled", "janitor.intervalMinutes", "janitor.docker", "janitor.disposableIgnored", "janitor.reportKeptAfterDays", "janitor.warnGb"] },
  { title: "Memory digest", keys: ["memoryDigest.enabled", "memoryDigest.at", "memoryDigest.minActivity"] },
  { title: "Snapshots", keys: ["snapshots.dir", "snapshots.keepDays"] },
  { title: "Updates", keys: ["updates.auto", "updates.intervalMinutes"] },
  { title: "Stalled sessions", keys: ["watchdog.autoFix", "watchdog.thresholdMinutes", "watchdog.capPerHour", "watchdog.stopAfter"] },
  { title: "GitHub reads", keys: ["github.budgetGuardPercent", "github.searchSpacingMs"] },
] as const satisfies readonly SettingGroup[];

/** The Feedback section's keys: what the daily triage does with logged friction. */
export const FEEDBACK_GROUPS = [
  { title: "Daily triage", keys: ["selfImprovement.enabled", "selfImprovement.triageStopAfter", "selfImprovement.fixes", "selfImprovement.repo", "selfImprovement.track"] },
] as const satisfies readonly SettingGroup[];

/** The groups of Access, below its cards: remote access, and the two pages' own port and sign-in. */
export const ACCESS_GROUPS = [
  { title: "Remote access", keys: ["remote.enabled", "remote.login", "remote.full", "remote.port", "remote.httpsPort"] },
  { title: "This Mac", keys: ["inbox.port", "identity.signIn"] },
] as const satisfies readonly SettingGroup[];

/** The groups of General built on the config view, below its other rows. */
export const GENERAL_GROUPS = [
  { title: "Runner", keys: ["runner.intervalMinutes"] },
  { title: "Providers", keys: ["providers.tracker", "providers.codeHost", "providers.repoCodeHosts"] },
] as const satisfies readonly SettingGroup[];

const keysOf = (groups: readonly SettingGroup[]): readonly string[] => groups.flatMap((group) => group.keys);

/**
 * The settings areas this page shows row by row, each with the catalogue keys (src/web/shared-settings-help.ts) it holds.
 * The keys in an area's `groups` are built on the config view (ConfigSection.tsx), so All settings leaves them out;
 * an area's other keys are in both places.
 */
export const AREAS = [
  { id: "general", label: "General", groups: GENERAL_GROUPS, keys: ["maxWorkingSessions", "timeZone", "awayHours", ...keysOf(GENERAL_GROUPS)] },
  {
    id: "roles",
    label: "Sessions & roles",
    keys: [
      ...(["manager", "worker", "triage"] as const).flatMap((role) => ["model", "effort", "autoCompactPercent", "remoteControl"].map((name) => `sessions.${role}.${name}`)),
      "sessions.worker.small.model",
      "sessions.worker.small.effort",
      "sessions.agents",
      ...(["manager", "worker", "triage"] as const).map((role) => `sessions.${role}.runtime`),
      "inbox.blindPickRuntime",
      ...Object.keys(SETTINGS_HELP).filter((key) => key.startsWith("sessions.agentRuntimes.")),
    ],
  },
  { id: "tracks", label: "Tracks", keys: SWITCHES.map((name) => `track.${name}`) },
  { id: "safety", label: "Safety", groups: SAFETY_GROUPS, keys: keysOf(SAFETY_GROUPS) },
  { id: "housekeeping", label: "Housekeeping", groups: HOUSEKEEPING_GROUPS, keys: keysOf(HOUSEKEEPING_GROUPS) },
  { id: "feedback", label: "Feedback", groups: FEEDBACK_GROUPS, keys: keysOf(FEEDBACK_GROUPS) },
  { id: "access", label: "Access", groups: ACCESS_GROUPS, keys: keysOf(ACCESS_GROUPS) },
] as const satisfies ReadonlyArray<{ id: string; label: string; keys: readonly string[]; groups?: readonly SettingGroup[] }>;

export type AreaId = (typeof AREAS)[number]["id"];

/** The area a catalogue key belongs to, or undefined when no area on this page shows it. */
export function areaOf(key: string): AreaId | undefined {
  return AREAS.find((area) => (area.keys as readonly string[]).includes(key))?.id;
}

/** Whether a group built on the config view shows the key, so All settings does not. */
export function inConfigSection(key: string): boolean {
  return AREAS.some((area) => "groups" in area && keysOf(area.groups).includes(key));
}

/** A setting's own address, or All settings for a key with no row on this page. `scope` is the row's track ref or helper agent name. */
export function settingHref(key: string, scope?: string): string {
  if (areaOf(key) === undefined) return "/settings?section=advanced";
  return `/settings?setting=${encodeURIComponent(key)}${scope === undefined ? "" : `&in=${encodeURIComponent(scope)}`}`;
}

/** The catalogue keys, in its order, whose key, title or help holds every word of the query. */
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
