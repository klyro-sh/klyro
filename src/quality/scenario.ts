import { createHash } from "node:crypto";
import { z } from "zod";
import { CHECK_CONTEXT, inline } from "./report.js";
import type { CommitStatus } from "../github/pulls.js";

/**
 * The scenario gate (SPEC "Scenario before merge"): a fresh helper of the
 * worker runs the brief's `## Scenario`, `klyro check report --kind scenario`
 * records what it saw, and the clerk reads the status. Everything here is code.
 */

const stepSchema = z.strictObject({
  /** The step as the scenario has it, short enough to recognise. */
  step: z.string().trim().min(1).max(500),
  /** not-run: the helper could not run it, so it proves nothing and the scenario has not passed. */
  result: z.enum(["passed", "failed", "not-run"]),
  /** What the helper saw: the output, the screen, the error. */
  observed: z.string().trim().min(1, "say what the helper saw").max(2000),
});

export const scenarioFileSchema = z.strictObject({
  version: z.literal(1),
  /** The commit the helper ran the scenario on. A pass counts for no other one. */
  head: z.string().regex(/^[0-9a-f]{40}$/, "must be a full 40-character commit sha"),
  steps: z.array(stepSchema).min(1, "list every step of the scenario").max(100),
});

export type ScenarioFile = z.infer<typeof scenarioFileSchema>;

/** Parses a scenario result file, listing every problem at once. */
export function parseScenarioFile(text: string): { file?: ScenarioFile; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problems: [`not valid JSON (${(error as Error).message})`] };
  }
  const result = scenarioFileSchema.safeParse(raw);
  if (!result.success) return { problems: [z.prettifyError(result.error)] };
  return { file: result.data, problems: [] };
}

/**
 * A short hash of the brief's `## Scenario` text. The commit status carries
 * it, so a scenario edited after the run does not pass on the old result.
 */
export function scenarioDigest(scenario: string): string {
  return createHash("sha256").update(scenario.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 12);
}

/** The scenario's numbered steps at the left margin, code blocks aside; 0 when it is written as prose or bullets. */
export function numberedSteps(scenario: string): number {
  return scenario.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, "").match(/^\d+[.)]\s/gm)?.length ?? 0;
}

/** For a brief whose scenario was taken out after a failed run: clears the red status that run left on the head. */
export const NO_SCENARIO: ScenarioOutcome = { state: "success", description: "The brief has no scenario", problems: [] };

export interface ScenarioOutcome {
  readonly state: "success" | "failure";
  /** For the commit status: the counts, and which scenario text ran. */
  readonly description: string;
  readonly problems: readonly string[];
}

/** The scenario passed only when every step did. */
export function settleScenario(file: ScenarioFile, scenario: string): ScenarioOutcome {
  const open = file.steps.filter((s) => s.result !== "passed");
  const count = `${file.steps.length - open.length} of ${file.steps.length} steps passed`;
  return {
    state: open.length === 0 ? "success" : "failure",
    description: `${count}; scenario ${scenarioDigest(scenario)}`,
    problems: open.map((s) => `${s.result === "failed" ? "failed" : "not run"}: ${s.step} (${s.observed})`),
  };
}

/**
 * Quoted text as a code span: program output such as "Fixes #12" in plain
 * text would make GitHub link the PR to another issue.
 */
const quoted = (text: string) => `\`${inline(text.replaceAll("`", "'"), 300)}\``;

/** The scenario's block in the PR body. */
export function renderScenarioBlock(file: ScenarioFile, outcome: ScenarioOutcome): string {
  const label = { passed: "Passed", failed: "Failed", "not-run": "Not run" } as const;
  return [
    `### Scenario: ${outcome.state === "success" ? "passed" : "not passed"} on ${file.head.slice(0, 7)}`,
    "",
    ...file.steps.map((s) => `- ${label[s.result]}: ${quoted(s.step)} Saw: ${quoted(s.observed)}`),
  ].join("\n");
}

/**
 * Why a PR's head has not passed this scenario, or undefined when it has.
 * Only a status the owner's login set counts, as for the quality gate.
 */
export function scenarioGap(statuses: readonly CommitStatus[], viewer: string, scenario: string): string | undefined {
  const context = CHECK_CONTEXT.scenario;
  if (viewer.trim() === "") return `${context} cannot be checked: the GitHub login is unknown`;
  const status = statuses.find((s) => s.context === context);
  if (status === undefined) return `${context} not reported`;
  if (status.creator.toLowerCase() !== viewer.toLowerCase()) return `${context} was set by ${status.creator || "an unknown account"}, not ${viewer}`;
  if (status.state !== "success") return `${context} is ${status.state}`;
  if (!status.description.endsWith(`; scenario ${scenarioDigest(scenario)}`)) return "the brief's scenario changed after it was run";
  return undefined;
}
