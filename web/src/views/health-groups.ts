// Where each check of `klyro doctor` stands on the Health tab, and what the page calls it.

/** The groups of passing checks, in the page's order. */
export const HEALTH_GROUPS = ["Tools", "AI runtime", "Jobs", "Safety", "GitHub", "Storage", "Other"] as const;
export type HealthGroup = (typeof HEALTH_GROUPS)[number];

interface Known {
  readonly group: HealthGroup;
  readonly label: string;
}

/** Each check's name, as `klyro doctor` prints it, with its group and label. A Map, so a name such as `constructor` finds nothing. */
const CHECKS: ReadonlyMap<string, Known> = new Map<string, Known>([
  ["node", { group: "Tools", label: "Node" }],
  ["platform", { group: "Tools", label: "Platform" }],
  ["git", { group: "Tools", label: "git" }],
  ["gh", { group: "Tools", label: "GitHub CLI" }],
  ["tmux", { group: "Tools", label: "tmux" }],
  ["klyro", { group: "Tools", label: "Klyro's own version" }],
  ["klyro command", { group: "Tools", label: "Klyro command" }],
  ["jobs", { group: "Jobs", label: "Scheduled jobs" }],
  ["job steps", { group: "Jobs", label: "Job steps" }],
  ["auto update", { group: "Jobs", label: "Auto update" }],
  ["triage", { group: "Jobs", label: "Triage" }],
  ["sessions", { group: "Jobs", label: "Session restore" }],
  ["stalls", { group: "Jobs", label: "Stalled sessions" }],
  ["gates", { group: "Safety", label: "Gates" }],
  ["scanners", { group: "Safety", label: "Scanners" }],
  ["verify", { group: "Safety", label: "Installed packages" }],
  ["sandbox", { group: "Safety", label: "Sandbox" }],
  ["environments", { group: "Safety", label: "Environments" }],
  ["secret store", { group: "Safety", label: "Secret store" }],
  ["egress proxy", { group: "Safety", label: "Egress proxy" }],
  ["remote", { group: "Safety", label: "Remote access" }],
  ["identity", { group: "Safety", label: "Identity" }],
  ["key exchange", { group: "Safety", label: "Key exchange" }],
  ["push", { group: "Safety", label: "Push notifications" }],
  ["branch protection", { group: "Safety", label: "Branch protection" }],
  ["checks app", { group: "Safety", label: "Checks App" }],
  ["providers", { group: "GitHub", label: "Providers" }],
  ["github", { group: "GitHub", label: "GitHub sign-in" }],
  ["github budget", { group: "GitHub", label: "GitHub request budget" }],
  ["session sign-in", { group: "GitHub", label: "Sign-in for sessions" }],
  ["config", { group: "Storage", label: "Config" }],
  ["state dir", { group: "Storage", label: "State folder" }],
  ["snapshots", { group: "Storage", label: "Snapshots" }],
  ["disk", { group: "Storage", label: "Disk" }],
  // Runs only with a Linear tracker configured, and fits none of the groups above.
  ["linear", { group: "Other", label: "Linear" }],
  // What the server sends when the checks themselves fail.
  ["setup checks", { group: "Other", label: "Setup checks" }],
]);

const RUNTIME = "runtime ";

/** A check's group and label. A name the table lacks is in Other and shows as it is. */
export function checkPlace(name: string): Known {
  if (name.startsWith(RUNTIME)) return { group: "AI runtime", label: `AI runtime ${name.slice(RUNTIME.length)}` };
  return CHECKS.get(name) ?? { group: "Other", label: name };
}
