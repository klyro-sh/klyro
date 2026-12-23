import { SWITCHES } from "../../../../src/web/shared";
import { SETTINGS_HELP, type SettingsHelp } from "../../../../src/web/shared-settings-help";

/** The Safety section's keys, in the groups it shows them in. */
export const SAFETY_GROUPS = [
  { title: "Sandbox", keys: ["sessions.sandbox.enabled", "sessions.sandbox.whenUnavailable", "sessions.sandbox.writable", "sessions.network.allow"] },
  { title: "Claude Code", keys: ["runtimes.claude-code.plugin", "runtimes.claude-code.permissionMode", "runtimes.claude-code.command"] },
  { title: "Before a merge", keys: ["qualityGate.requiredScanners", "qualityGate.semgrepConfig", "github.checksApp.id", "sensitivePaths", "gates.sensitiveExcept", "github.acceptedBypass"] },
] as const;

/** The settings areas this page shows row by row, each with the catalogue keys (src/web/shared-settings-help.ts) it holds. */
export const AREAS = [
  { id: "general", label: "General", keys: ["maxWorkingSessions", "timeZone", "awayHours"] },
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
    ],
  },
  { id: "tracks", label: "Tracks", keys: SWITCHES.map((name) => `track.${name}`) },
  { id: "safety", label: "Safety", keys: SAFETY_GROUPS.flatMap((group): readonly string[] => group.keys) },
] as const satisfies ReadonlyArray<{ id: string; label: string; keys: readonly string[] }>;

export type AreaId = (typeof AREAS)[number]["id"];

/** The area a catalogue key belongs to, or undefined when no area on this page shows it. */
export function areaOf(key: string): AreaId | undefined {
  return AREAS.find((area) => (area.keys as readonly string[]).includes(key))?.id;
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
