import { SWITCHES } from "../../../../src/web/shared";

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
    ],
  },
  { id: "tracks", label: "Tracks", keys: SWITCHES.map((name) => `track.${name}`) },
] as const satisfies ReadonlyArray<{ id: string; label: string; keys: readonly string[] }>;

export type AreaId = (typeof AREAS)[number]["id"];

/** The area a catalogue key belongs to, or undefined when no area on this page shows it. */
export function areaOf(key: string): AreaId | undefined {
  return AREAS.find((area) => (area.keys as readonly string[]).includes(key))?.id;
}
