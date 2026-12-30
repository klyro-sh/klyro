/** How bad a finding is, for every scanner and reviewer. */

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The worse of the two. */
export function higherSeverity(a: Severity, b: Severity): Severity {
  return SEVERITIES.indexOf(a) <= SEVERITIES.indexOf(b) ? a : b;
}

/** A CVSS score as a severity; GitHub's advisory label when no score is given; medium when neither is. */
export function severityOfScore(score: string | undefined, label: string | undefined): Severity {
  const value = score !== undefined && score !== "" ? Number(score) : Number.NaN;
  if (Number.isFinite(value)) return value >= 9 ? "critical" : value >= 7 ? "high" : value >= 4 ? "medium" : "low";
  switch (label?.toUpperCase()) {
    case "CRITICAL":
      return "critical";
    case "HIGH":
      return "high";
    case "LOW":
      return "low";
    default:
      return "medium";
  }
}
