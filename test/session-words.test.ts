import { expect, it } from "vitest";
import { ACTIVITY_STATES } from "../src/sessions/activity.js";
import type { SessionRow } from "../src/web/shared.js";

// Vite reads the web app's sources; tsc for this folder does not, so the path is not one it follows.
const { sessionState } = (await import("../web/src/views/terminal/protocol" + ".ts")) as { sessionState: (row: SessionRow, now: number) => { words: string } };

// The Sessions page has words of its own, beside the shared activityText. A state without them shows as its raw id.
it.each(ACTIVITY_STATES)("the Sessions page has words for the activity state %s", (state) => {
  for (const role of ["worker", "manager"]) {
    const row: SessionRow = { name: "s", role, ref: "o/r#5", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a", activity: { state } };
    expect(sessionState(row, Date.parse("2026-12-10T12:00:00Z")).words).not.toBe(state);
  }
});
