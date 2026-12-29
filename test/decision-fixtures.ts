/** A complete decision for tests; override any field. */
export function sampleDecision(overrides: Record<string, unknown> = {}) {
  return {
    track: "o/r#1",
    ticket: "o/r#2",
    session: "klyro-manager-o-r-1",
    question: "Which cache should the CLI use?",
    why: "It changes what every user sees offline; the brief does not say.",
    evidence: [{ fact: "The CLI reads GitHub on every command", source: "src/cli.ts:40" }],
    options: [
      { id: "disk", label: "Cache on disk", effect: "Works offline", example: "`klyro track show` works on a plane" },
      { id: "none", label: "No cache", effect: "Always fresh", example: "Every command calls GitHub" },
    ],
    recommended: "disk",
    recommendedBecause: "Offline use was asked for in o/r#2.",
    meanwhile: "I keep working on the parser.",
    ...overrides,
  };
}

/** A complete trust-folder decision, as Klyro's clerk posts it; override any field. */
export function sampleTrustDecision(overrides: Record<string, unknown> = {}) {
  return sampleDecision({
    id: "trust-w-1",
    session: "clerk",
    kind: "approval",
    askFirst: "trust-folder",
    question: "Trust the folder of the worker for o/r#2?",
    options: [
      { id: "trust", label: "Trust this folder", effect: "Klyro answers Claude Code's prompt with trust", example: "The worker starts on o/r#2" },
      { id: "stop", label: "Do not trust it", effect: "The session stays at the prompt", example: "You answer it in a terminal" },
    ],
    recommended: "trust",
    trust: { session: "klyro-worker-o-r-2-abcdef", role: "worker", folder: "/work/o/r/2", startedAt: "2026-12-10T11:00:00.000Z" },
    ...overrides,
  });
}

/** The merge question about a pull request of the triage, as Klyro's clerk posts it; override any field. */
export function sampleTriageDecision(overrides: Record<string, unknown> = {}) {
  return sampleDecision({
    id: "merge-triage-10-x",
    track: "o/r#10",
    ticket: undefined,
    pr: "o/r#10",
    session: "clerk",
    kind: "approval",
    askFirst: "merge",
    triage: true,
    question: "Merge o/r#10 of the triage?",
    options: [
      { id: "merge", label: "Merge it", effect: "The clerk merges o/r#10", example: "It is merged within ten minutes" },
      { id: "hold", label: "Hold it", effect: "o/r#10 stays open", example: "You look at it yourself first" },
    ],
    recommended: "merge",
    ...overrides,
  });
}
