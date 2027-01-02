/**
 * Keeps every GitHub workflow pinned and least-privileged, and keeps the
 * pull request's own code out of every job that holds a secret.
 * docs/security/ci-audit.md records the audit these rules pin.
 *
 * The files are read with test/yaml-subset.ts, which refuses anything outside
 * the YAML subset the workflows use, so a rule can never pass on a file it
 * misread: such a file fails here with "cannot read it".
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CI_PROOF_FILE } from "../src/quality/ci-proof.js";
import { readYamlSubset, scalar, type YamlMap, type YamlNode, YamlSubsetError } from "./yaml-subset.js";

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/** The events the zuke-build/zuke action lets pass a `ref` (its action.yml:106-120). */
const SAFE_EVENTS = new Set(["pull_request", "push", "merge_group", "workflow_dispatch", "schedule", "release"]);

/**
 * The only `write` grants a job token may hold, per workflow file and job
 * (ai-review.yml:18-20,48-50,75-77; scorecard.yml's analysis job signs the
 * result it publishes with an OIDC token).
 */
const WRITE_ALLOWLIST: Record<string, Record<string, readonly string[]>> = {
  "ai-review.yml": {
    review: ["pull-requests"],
    commandPreflight: ["pull-requests"],
    commandReview: ["pull-requests"],
  },
  "scorecard.yml": { analysis: ["id-token"] },
  // Files the issue for a failed main; it runs on a push to main only.
  "ci.yml": { reportFailure: ["issues"] },
  // Publishes a release and its signed provenance; rule (g) keeps the repository's code out of it.
  "release.yml": { publish: ["contents", "id-token", "attestations"] },
};

/** The action that hands a workflow's files from one job to another. */
const DOWNLOAD_ARTIFACT = "actions/download-artifact";

/** The inputs that make it take files of another run or repository. */
const OTHER_RUN_INPUTS = new Set(["run-id", "github-token", "repository"]);

/** The scopes with which a job can change what the project publishes: rule (g) applies to a job that may write one. */
const PUBLISHING_SCOPES = ["contents", "attestations"];

/** The only actions a publishing job may use: neither brings the repository into the job. */
const PUBLISHING_ACTIONS = new Set([DOWNLOAD_ARTIFACT, "actions/attest"]);

/** The only commands a script of a publishing job may call, beside its own functions: `gh`, `cp` and the shell's own. */
const PUBLISHING_COMMANDS = new Set(["gh api", "gh release", "cp", "echo", "printf", "[", "set", "local", "exit"]);

/** The only variables a step of a publishing job may set: another, such as BASH_ENV, can make it run other code. */
const PUBLISHING_VARIABLES = new Set(["GH_TOKEN", "TAG_OBJECT", "BUNDLE"]);

/**
 * What a script of a publishing job may not hold, wherever it stands: the files
 * with which a step sets variables, the search path or outputs of later steps,
 * an expression, whose value would be read as shell text, and an assignment to
 * a variable in capitals, such as PATH.
 */
const PUBLISHING_REFUSED = [
  /GITHUB_(?:ENV|PATH|OUTPUT)/g,
  /\$\{\{/g,
  /(?<![\w$])[A-Z_][A-Z0-9_]*\+?=/g,
  /\bprintf\s+-v/g,
];

/** Words before a command that are not its name. */
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "fi", "!", "{", "}"]);

/** The action rule (f) applies to. */
const SCORECARD_ACTION = "ossf/scorecard-action";

/**
 * The only actions a Scorecard job may use: with publish_results on, the
 * Scorecard API refuses a result from a job that uses anything else.
 */
const SCORECARD_APPROVED = new Set([
  "actions/checkout",
  "actions/upload-artifact",
  "github/codeql-action/upload-sarif",
  "step-security/harden-runner",
  SCORECARD_ACTION,
]);

/** Text in a `run:` step that checks out or fetches the pull request's head. */
const HEAD_CHECKOUT = [
  "pull/",
  "gh pr checkout",
  "head.sha",
  "head.ref",
  "git checkout",
  "git switch",
  "git reset",
  "git worktree",
  "git fetch",
  "FETCH_HEAD",
];

const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
const VERSION_COMMENT = /^v\d+(?:\.\d+)*\S*$/;

function asMap(node: YamlNode | undefined): YamlMap | undefined {
  return node?.kind === "map" ? node : undefined;
}

function scalarValue(node: YamlNode | undefined): string | undefined {
  return node?.kind === "scalar" ? node.value : undefined;
}

function triggersOf(on: YamlNode | undefined): string[] {
  if (on === undefined) return [];
  if (on.kind === "scalar") return [on.value];
  if (on.kind === "seq") return on.items.flatMap((i) => (i.kind === "scalar" ? [i.value] : []));
  return [...on.entries.keys()];
}

function referencesSecret(node: YamlNode): boolean {
  // Any use of the secrets context inside an expression: secrets.X, secrets['X'],
  // and the whole object, as in toJSON(secrets).
  if (node.kind === "scalar") return /\$\{\{(?:(?!\}\}).)*\bsecrets\b/s.test(node.value);
  if (node.kind === "seq") return node.items.some(referencesSecret);
  for (const [key, value] of node.entries) {
    if (key === "secrets" && scalarValue(value) === "inherit") return true;
    if (referencesSecret(value)) return true;
  }
  return false;
}

/** The text of a step's `uses` before `@`, or undefined when the step has none. */
function actionName(step: YamlMap): string | undefined {
  const uses = scalarValue(step.entries.get("uses"));
  return uses === undefined ? undefined : uses.split("@")[0];
}

function stepsOf(job: YamlMap): YamlMap[] {
  const steps = job.entries.get("steps");
  return steps?.kind === "seq" ? steps.items.flatMap((s) => (s.kind === "map" ? [s] : [])) : [];
}

/** Whether a step uses `action`, in any case, as GitHub reads the name. */
function usesAction(step: YamlMap, action: string): boolean {
  const name = actionName(step)?.toLowerCase();
  return name === action || (name?.startsWith(`${action}/`) ?? false);
}

/** Whether the workflow starts on a push of tags and on nothing else. */
function onlyOnTags(on: YamlNode | undefined): boolean {
  const triggers = asMap(on)?.entries;
  const push = asMap(triggers?.get("push"))?.entries;
  return triggers?.size === 1 && push?.size === 1 && push.has("tags");
}

/**
 * An artifact may hold what a pull request's code wrote. So only a workflow
 * that starts on a push of tags takes one, and only from its own run.
 */
function checkDownload(at: string, step: YamlMap, on: YamlNode | undefined, errors: string[]): void {
  if (!usesAction(step, DOWNLOAD_ARTIFACT)) return;
  if (!onlyOnTags(on)) errors.push(`${at}: uses ${DOWNLOAD_ARTIFACT} in a workflow that starts on more than a push of tags`);
  for (const input of asMap(step.entries.get("with"))?.entries.keys() ?? []) {
    if (OTHER_RUN_INPUTS.has(input.toLowerCase())) errors.push(`${at}: ${DOWNLOAD_ARTIFACT} has "${input}", which takes files of another run`);
  }
}

/**
 * The first word of every command in a shell script, those in `$(...)` too,
 * without the functions the script defines. A quoted part of a word reads as
 * `""`, so a command named by a string or a variable is never an allowed one.
 * `gh` comes with its subcommand, and a redirection to a file as `>`.
 * It reads the plain scripts the workflows have and is no shell parser: what
 * it does not know, such as a backtick, a comment or a `case`, comes out as a command
 * that no list allows.
 */
function commandsIn(script: string): string[] {
  const own = new Set<string>();
  const text = script
    .replace(/\\\n/g, " ")
    .replace(/\d?>&\d/g, " ")
    .replace(/^[ \t]*(\w+)\(\) \{$/gm, (_, name: string) => {
      own.add(name);
      return "";
    });
  const commands: string[] = [];
  /** The commands being read, the innermost last; `quoted` while inside its double quotes. */
  const open = [{ words: "", quoted: false }];
  const end = (words: string): void => {
    const all = words.split(/\s+/).filter((word) => word !== "");
    const at = all.findIndex((word) => !SHELL_KEYWORDS.has(word) && !/^\w+=/.test(word));
    const name = all[at];
    if (name !== undefined && !own.has(name)) commands.push(name === "gh" ? `gh ${all[at + 1] ?? ""}` : name);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    const current = open.at(-1) ?? { words: "", quoted: false };
    if (c === "$" && text[i + 1] === "(") {
      open.push({ words: "", quoted: false });
      i++;
    } else if (c === "\\") {
      if (!current.quoted) current.words += text.slice(i, i + 2);
      i++;
    } else if (c === '"') {
      if (!current.quoted) current.words += '""';
      current.quoted = !current.quoted;
    } else if (c === "`") {
      commands.push(c);
    } else if (current.quoted) {
      continue;
    } else if (c === "#" && /(?:^|\s)$/.test(current.words)) {
      // A comment, whose quotes are text: refused, and not read any further.
      commands.push(c);
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) commands.push("an unclosed quote");
      current.words += '""';
      i = close === -1 ? text.length : close;
    } else if (c === ">") {
      commands.push(c);
      current.words += " ";
    } else if (";&|()\n".includes(c)) {
      end(current.words);
      current.words = "";
      if (c === ")" && open.length > 1) open.pop();
    } else {
      current.words += c;
    }
  }
  for (const { words, quoted } of open) {
    if (quoted) commands.push("an unclosed quote");
    end(words);
  }
  return [...new Set(commands)];
}

/** (g): a job that can change what the project publishes has no checkout and runs no code of the repository or of a package. */
function checkPublishing(where: string, root: YamlMap, job: YamlMap, errors: string[]): void {
  const permissions = asMap(job.entries.get("permissions"));
  const scope = PUBLISHING_SCOPES.find((s) => scalarValue(permissions?.entries.get(s)) === "write");
  if (scope === undefined) return;
  // Each can bring other code into every step: another shell, an image, or a variable such as BASH_ENV.
  for (const key of ["defaults", "env"]) {
    if (root.entries.has(key)) errors.push(`${where}: (g) a job with ${scope}: write is in a workflow with ${key}`);
  }
  for (const key of ["defaults", "env", "container", "services"]) {
    if (job.entries.has(key)) errors.push(`${where}: (g) a job with ${scope}: write has ${key}`);
  }
  if (job.entries.has("uses")) errors.push(`${where}: (g) a job with ${scope}: write calls another workflow`);
  stepsOf(job).forEach((step, index) => {
    const at = `${where} step ${index + 1}`;
    const action = actionName(step)?.toLowerCase();
    if (action !== undefined && !PUBLISHING_ACTIONS.has(action)) errors.push(`${at}: (g) a job with ${scope}: write uses ${action}`);
    const script = scalarValue(step.entries.get("run")) ?? "";
    for (const command of commandsIn(script)) {
      if (!PUBLISHING_COMMANDS.has(command)) errors.push(`${at}: (g) a job with ${scope}: write runs ${command}`);
    }
    for (const text of new Set(PUBLISHING_REFUSED.flatMap((refused) => script.match(refused) ?? []))) {
      errors.push(`${at}: (g) a job with ${scope}: write has ${text} in a script`);
    }
    if (step.entries.has("env") && asMap(step.entries.get("env")) === undefined) {
      errors.push(`${at}: (g) a job with ${scope}: write has an env that is not a map`);
    }
    for (const name of asMap(step.entries.get("env"))?.entries.keys() ?? []) {
      if (!PUBLISHING_VARIABLES.has(name)) errors.push(`${at}: (g) a job with ${scope}: write sets ${name}`);
    }
    const shell = scalarValue(step.entries.get("shell")) ?? "bash";
    if (shell !== "bash") errors.push(`${at}: (g) a job with ${scope}: write has the shell "${shell}"`);
  });
}

/**
 * (f): a job that runs the OpenSSF Scorecard runs it alone, as the Scorecard
 * API requires of a published result: approved actions only, no shell, no
 * environment or container of its own, on a GitHub-hosted Ubuntu runner, and
 * the only job in its workflow that may mint an OIDC token.
 */
function checkScorecard(file: string, root: YamlMap, jobs: YamlMap, errors: string[]): void {
  const scorecardJobs = [...jobs.entries].flatMap(([name, node]) => {
    const job = asMap(node);
    return job && stepsOf(job).some((s) => actionName(s) === SCORECARD_ACTION) ? [[name, job] as const] : [];
  });
  if (scorecardJobs.length === 0) return;
  for (const key of ["env", "defaults"]) {
    if (root.entries.has(key)) errors.push(`${file}: (f) a Scorecard workflow has a top-level ${key}`);
  }
  for (const [name, job] of scorecardJobs) {
    const where = `job ${name}`;
    for (const key of ["env", "defaults", "container", "services"]) {
      if (job.entries.has(key)) errors.push(`${file}: ${where}: (f) a Scorecard job has ${key}`);
    }
    const runsOn = scalarValue(job.entries.get("runs-on")) ?? "";
    if (!runsOn.startsWith("ubuntu-")) errors.push(`${file}: ${where}: (f) a Scorecard job runs on "${runsOn}", not ubuntu-*`);
    stepsOf(job).forEach((step, index) => {
      const at = `${where} step ${index + 1}`;
      if (step.entries.has("run")) errors.push(`${file}: ${at}: (f) a Scorecard job has a run: step`);
      const action = actionName(step);
      if (action !== undefined && !SCORECARD_APPROVED.has(action)) {
        errors.push(`${file}: ${at}: (f) a Scorecard job uses "${action}", which the Scorecard API does not approve`);
      }
      if (action === SCORECARD_ACTION && scalarValue(asMap(step.entries.get("with"))?.entries.get("publish_results")) !== "true") {
        errors.push(`${file}: ${at}: (f) publish_results is not "true"`);
      }
    });
  }
  const scorecardNames = new Set(scorecardJobs.map(([name]) => name));
  for (const [name, node] of jobs.entries) {
    if (scorecardNames.has(name)) continue;
    if (scalarValue(asMap(asMap(node)?.entries.get("permissions"))?.entries.get("id-token")) === "write") {
      errors.push(`${file}: job ${name}: (f) holds id-token: write beside a Scorecard job`);
    }
  }
}

function checkUses(file: string, where: string, node: YamlNode | undefined, errors: string[]): void {
  if (node === undefined) return;
  if (node.kind !== "scalar") {
    errors.push(`${file}: ${where}: uses is not a plain value`);
    return;
  }
  const uses = node.value;
  if (uses.startsWith("./")) return;
  if (!PINNED_USES.test(uses)) {
    errors.push(`${file}: ${where}: uses "${uses}" is not pinned to a 40-character lowercase commit SHA`);
  } else if (node.comment === undefined || !VERSION_COMMENT.test(node.comment)) {
    errors.push(`${file}: ${where}: uses "${uses}" has no "# v<version>" comment`);
  }
}

function checkPermissions(file: string, where: string, job: string | undefined, node: YamlNode, errors: string[]): void {
  if (node.kind === "scalar") {
    if (node.value === "write-all") errors.push(`${file}: ${where}: permissions: write-all`);
    else if (node.value !== "read-all") errors.push(`${file}: ${where}: permissions "${node.value}" is not read-all or a map of scopes`);
    return;
  }
  if (node.kind !== "map") {
    errors.push(`${file}: ${where}: permissions is not a map of scopes`);
    return;
  }
  for (const [scope, value] of node.entries) {
    const level = scalarValue(value);
    if (level === "write") {
      const allowed = job !== undefined && (WRITE_ALLOWLIST[file]?.[job]?.includes(scope) ?? false);
      if (!allowed) errors.push(`${file}: ${where}: grants "${scope}: write" outside the allowlist`);
    } else if (level !== "read" && level !== "none") {
      errors.push(`${file}: ${where}: permission "${scope}" is not read, write or none`);
    }
  }
}

/** Where a workflow file lets a job write to an issue: its top level, and each job by name. */
function issueWriters(file: string, text: string): string[] {
  const root = readYamlSubset(text);
  const writes = (node: YamlNode | undefined): boolean => scalarValue(node) === "write-all" || scalarValue(asMap(node)?.entries.get("issues")) === "write";
  const jobs = [...(asMap(root.entries.get("jobs"))?.entries ?? [])];
  return [
    ...(writes(root.entries.get("permissions")) ? [`${file}: top level`] : []),
    ...jobs.filter(([, job]) => writes(asMap(job)?.entries.get("permissions"))).map(([name]) => `${file}: job ${name}`),
  ];
}

/** Every rule's failures for one workflow file, `file` being its name in .github/workflows. */
function checkWorkflow(file: string, text: string): string[] {
  let root: YamlMap;
  try {
    root = readYamlSubset(text);
  } catch (error) {
    if (error instanceof YamlSubsetError) return [`${file}: cannot read it: ${error.message}`];
    throw error;
  }
  const errors: string[] = [];
  const triggers = triggersOf(root.entries.get("on"));
  if (triggers.length === 0) errors.push(`${file}: has no on: trigger`);
  const untrusted = triggers.filter((t) => !SAFE_EVENTS.has(t));
  const onPullRequest = triggers.includes("pull_request");

  // (b), (c): the workflow's own permissions.
  const top = root.entries.get("permissions");
  if (top === undefined) errors.push(`${file}: has no top-level permissions`);
  else checkPermissions(file, "top-level", undefined, top, errors);

  // (e): a workflow-level env or defaults that names a secret reaches every job.
  for (const key of ["env", "defaults"]) {
    const node = root.entries.get(key);
    if (onPullRequest && node && referencesSecret(node)) {
      errors.push(`${file}: workflow ${key} references a secret on a pull_request trigger`);
    }
  }

  const jobs = asMap(root.entries.get("jobs"));
  if (!jobs || jobs.entries.size === 0) {
    errors.push(`${file}: has no jobs`);
    return errors;
  }
  for (const [name, node] of jobs.entries) {
    const job = asMap(node);
    const where = `job ${name}`;
    if (!job) {
      errors.push(`${file}: ${where}: is not a map`);
      continue;
    }
    const permissions = job.entries.get("permissions");
    if (permissions === undefined) errors.push(`${file}: ${where}: has no permissions block of its own`);
    else checkPermissions(file, where, name, permissions, errors);

    checkPublishing(`${file}: ${where}`, root, job, errors);

    checkUses(file, where, job.entries.get("uses"), errors);
    const steps = job.entries.get("steps");
    const stepList = steps?.kind === "seq" ? steps.items : [];
    if (steps !== undefined && steps.kind !== "seq") errors.push(`${file}: ${where}: steps is not a list`);

    if (untrusted.length > 0 && asMap(job.entries.get("with"))?.entries.has("ref")) {
      errors.push(`${file}: ${where}: passes a ref on ${untrusted.join(", ")}`);
    }
    stepList.forEach((stepNode, index) => {
      const step = asMap(stepNode);
      const at = `${where} step ${index + 1}`;
      if (!step) {
        errors.push(`${file}: ${at}: is not a map`);
        return;
      }
      checkUses(file, at, step.entries.get("uses"), errors);
      checkDownload(`${file}: ${at}`, step, root.entries.get("on"), errors);
      if (untrusted.length > 0) {
        const on = untrusted.join(", ");
        if (asMap(step.entries.get("with"))?.entries.has("ref")) errors.push(`${file}: ${at}: passes a ref on ${on}`);
        if (scalarValue(step.entries.get("uses"))?.startsWith("actions/checkout@")) {
          errors.push(`${file}: ${at}: uses actions/checkout directly on ${on}`);
        }
        const run = scalarValue(step.entries.get("run")) ?? "";
        for (const pattern of HEAD_CHECKOUT) {
          if (run.includes(pattern)) errors.push(`${file}: ${at}: run has "${pattern}" on ${on}`);
        }
      }
    });

    if (onPullRequest && referencesSecret(job)) {
      errors.push(`${file}: ${where}: references a secret on a pull_request trigger`);
    }
  }
  checkScorecard(file, root, jobs, errors);
  return errors;
}

// ---------------------------------------------------------------------------
// The repository's workflows
// ---------------------------------------------------------------------------

const WORKFLOWS = new URL("../.github/workflows/", import.meta.url);
const workflowFiles = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

describe("the repository's workflows", () => {
  it("finds every generated workflow", () => {
    expect(workflowFiles).toEqual(expect.arrayContaining(["ai-review.yml", "ci.yml", "release.yml", "scorecard.yml", "website.yml"]));
  });

  it.each(workflowFiles)("%s passes every rule", (file) => {
    expect(checkWorkflow(file, readFileSync(new URL(file, WORKFLOWS), "utf8"))).toEqual([]);
  });

  it("lets only the report of a failed main write to an issue", () => {
    const writers = workflowFiles.flatMap((file) => issueWriters(file, readFileSync(new URL(file, WORKFLOWS), "utf8")));
    expect(
      writers,
      "A triage session without a sandbox reads the failure reports of github-actions on an issue as trusted (klyro ticket text --trusted), so a workflow that writes others' text into an issue must not post as it",
    ).toEqual(["ci.yml: job reportFailure"]);
  });

  it("pins every use of the Zuke action to one version, the ZUKE constant below", () => {
    // @zuke/core's default is older, and its harden-runner drops allowed hosts on some runners: a workflow that misses build.ts's own pin falls back to it.
    const pins = workflowFiles.flatMap((file) => readFileSync(new URL(file, WORKFLOWS), "utf8").match(/zuke-build\/zuke@.*/g) ?? []);
    expect(pins.length).toBeGreaterThan(0);
    expect([...new Set(pins)]).toEqual([ZUKE]);
  });

  it("reads ai-review.yml as the audit describes it", () => {
    const root = readYamlSubset(readFileSync(new URL("ai-review.yml", WORKFLOWS), "utf8"));
    expect(triggersOf(root.entries.get("on"))).toEqual(["pull_request_target", "issue_comment"]);
    const jobs = asMap(root.entries.get("jobs"));
    expect([...(jobs?.entries.keys() ?? [])]).toEqual(["review", "commandPreflight", "commandReview"]);
    const steps = asMap(jobs?.entries.get("review"))?.entries.get("steps");
    const first = steps?.kind === "seq" ? asMap(steps.items[0]) : undefined;
    expect(first?.entries.get("uses")).toEqual(
      scalar("zuke-build/zuke@56412809d64582a6eaf4722ba54a35785a9808f6", "v1.0.13"),
    );
    expect(asMap(first?.entries.get("with"))?.entries.has("ref")).toBe(false);
  });

  it("runs website.yml, which holds the App's key, on a push to main only and with egress blocked", () => {
    const root = readYamlSubset(readFileSync(new URL("website.yml", WORKFLOWS), "utf8"));
    const on = asMap(root.entries.get("on"));
    expect([...(on?.entries.keys() ?? [])]).toEqual(["push"]);
    expect(asMap(on?.entries.get("push"))?.entries.get("branches")).toEqual({ kind: "seq", items: [scalar("main")] });
    const jobs = asMap(root.entries.get("jobs"));
    expect([...(jobs?.entries.keys() ?? [])]).toEqual(["sync"]);
    const job = asMap(jobs?.entries.get("sync")) ?? { kind: "map", entries: new Map() };
    expect(scalarValue(job.entries.get("if"))).toBe("github.repository == 'klyro-sh/klyro'");
    expect([...(asMap(job.entries.get("permissions"))?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    const [checkout, mint, sync] = stepsOf(job);
    expect(scalarValue(asMap(checkout?.entries.get("with"))?.entries.get("egress-policy"))).toBe("block");
    // The App's key goes to the step that mints the token and never to the build, which gets a token for the website alone.
    expect(scalarValue(mint?.entries.get("uses"))).toMatch(/^actions\/create-github-app-token@/);
    expect(Object.fromEntries([...(asMap(mint?.entries.get("with"))?.entries ?? [])].map(([key, value]) => [key, scalarValue(value)]))).toEqual({
      "app-id": "${{ secrets.WORKER_BEE_APP_ID }}",
      "private-key": "${{ secrets.WORKER_BEE_APP_KEY }}",
      owner: "klyro-sh",
      repositories: "klyro-sh.github.io",
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });
    expect(scalarValue(sync?.entries.get("run"))).toBe("./zuke syncWebsite");
    expect([...(asMap(sync?.entries.get("env"))?.entries ?? [])].map(([key, value]) => [key, scalarValue(value)])).toEqual([
      ["WEBSITE_TOKEN", "${{ steps.token.outputs.token }}"],
    ]);
  });

  it("reads ci.yml's check job with its own read-only permissions", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    expect(triggersOf(root.entries.get("on"))).toEqual(["push", "pull_request"]);
    const check = asMap(asMap(root.entries.get("jobs"))?.entries.get("check"));
    const permissions = asMap(check?.entries.get("permissions"));
    expect([...(permissions?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
  });

  it("runs ci.yml's macOS full check after the Ubuntu one, under main's required check names", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const jobs = asMap(root.entries.get("jobs"));
    const check = asMap(jobs?.entries.get("check"));
    const macos = asMap(jobs?.entries.get("checkMacos"));
    // main's ruleset requires both checks by these exact names.
    expect(scalarValue(check?.entries.get("name"))).toBe("Full check (ubuntu-latest)");
    expect(scalarValue(check?.entries.get("runs-on"))).toBe("ubuntu-latest");
    expect(check?.entries.has("strategy")).toBe(false);
    expect(scalarValue(check?.entries.get("timeout-minutes"))).toBe("20");
    expect(scalarValue(macos?.entries.get("name"))).toBe("Full check (macos-latest)");
    expect(scalarValue(macos?.entries.get("runs-on"))).toBe("macos-latest");
    expect(scalarValue(macos?.entries.get("timeout-minutes"))).toBe("30");
    const needs = macos?.entries.get("needs");
    const needed =
      needs?.kind === "seq" ? needs.items.map(scalarValue) : needs === undefined ? [] : [scalarValue(needs)];
    expect(needed).toEqual(["check"]);
    // Skipped on a pull request, which the ruleset counts as passed; Ubuntu's check has no `if`, so it always gates.
    expect(scalarValue(macos?.entries.get("if"))).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(check?.entries.has("if")).toBe(false);
    for (const job of [check, macos]) {
      const permissions = asMap(job?.entries.get("permissions"));
      expect([...(permissions?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    }
  });

  it("reports a failed main from a job that needs every other job, and never runs on a pull request", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const jobs = asMap(root.entries.get("jobs"));
    const report = asMap(jobs?.entries.get("reportFailure"));
    const needs = report?.entries.get("needs");
    const needed = needs?.kind === "seq" ? needs.items.map(scalarValue) : [];
    expect(needed).toEqual([...(jobs?.entries.keys() ?? [])].filter((id) => id !== "reportFailure"));
    expect(scalarValue(report?.entries.get("if"))).toContain("!cancelled() && github.repository == 'klyro-sh/klyro' && github.event_name == 'push' && github.ref == 'refs/heads/main' &&");
    expect([...(asMap(report?.entries.get("permissions"))?.entries ?? [])]).toEqual([
      ["actions", scalar("read")],
      ["contents", scalar("read")],
      ["issues", scalar("write")],
    ]);
  });

  it("gives each main commit its own ci.yml concurrency group, so merges never cancel each other", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const concurrency = asMap(root.entries.get("concurrency"));
    expect(scalarValue(concurrency?.entries.get("group"))).toBe(
      "ci-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}",
    );
    expect(scalarValue(concurrency?.entries.get("cancel-in-progress"))).toBe("true");
  });

  it("reads ci.yml's workflowLint job, which runs ./zuke lintWorkflows", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const lint = asMap(asMap(root.entries.get("jobs"))?.entries.get("workflowLint"));
    expect(scalarValue(lint?.entries.get("name"))).toBe("Workflow lint (zizmor)");
    expect(stepsOf(lint ?? { kind: "map", entries: new Map() }).map((s) => scalarValue(s.entries.get("run")))).toContain(
      "./zuke lintWorkflows",
    );
  });

  it("reads ci.yml's web job: ubuntu-latest, contents: read only, and ./zuke webcheck after the Zuke bootstrap", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const web = asMap(asMap(root.entries.get("jobs"))?.entries.get("web"));
    expect(scalarValue(web?.entries.get("name"))).toBe("Web checks (layout and accessibility)");
    expect(scalarValue(web?.entries.get("runs-on"))).toBe("ubuntu-latest");
    const permissions = asMap(web?.entries.get("permissions"));
    expect([...(permissions?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    const steps = stepsOf(web ?? { kind: "map", entries: new Map() });
    expect(scalarValue(steps[0]?.entries.get("uses"))?.startsWith("zuke-build/zuke@")).toBe(true);
    expect(steps.map((s) => scalarValue(s.entries.get("run")))).toContain("./zuke webcheck");
  });

  it("uploads ci.yml's web job screenshots last, on failure only, with a pinned upload-artifact and no write grant", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    expect(triggersOf(root.entries.get("on"))).toEqual(["push", "pull_request"]);
    const web = asMap(asMap(root.entries.get("jobs"))?.entries.get("web"));
    const permissions = asMap(web?.entries.get("permissions"));
    expect([...(permissions?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    const steps = stepsOf(web ?? { kind: "map", entries: new Map() });
    expect(steps).toHaveLength(3);
    expect(scalarValue(steps[0]?.entries.get("uses"))?.startsWith("zuke-build/zuke@")).toBe(true);
    expect(scalarValue(steps[1]?.entries.get("run"))).toBe("./zuke webcheck");
    const upload = steps[2];
    const uses = upload?.entries.get("uses");
    expect(uses?.kind).toBe("scalar");
    const ref = scalarValue(uses) ?? "";
    expect(ref.startsWith("actions/upload-artifact@")).toBe(true);
    expect(ref).toMatch(PINNED_USES);
    expect(uses?.kind === "scalar" ? uses.comment : undefined).toMatch(/^v/);
    expect(scalarValue(upload?.entries.get("if"))).toBe("failure()");
    const inputs = asMap(upload?.entries.get("with"));
    expect([...(inputs?.entries ?? [])].map(([k, v]) => [k, scalarValue(v)])).toEqual([
      ["name", "webshots"],
      ["path", "dist/webshots/"],
      ["if-no-files-found", "ignore"],
      ["retention-days", "7"],
      ["overwrite", "true"],
    ]);
    expect(inputs?.entries.has("ref")).toBe(false);
  });

  it("reads ci.yml's sandboxLinux job: it always runs, and only its last step requires a sandbox", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const job = asMap(asMap(root.entries.get("jobs"))?.entries.get("sandboxLinux"));
    expect(scalarValue(job?.entries.get("name"))).toBe("Sandbox on Linux");
    expect(scalarValue(job?.entries.get("runs-on"))).toBe("ubuntu-latest");
    expect(scalarValue(job?.entries.get("timeout-minutes"))).toBe("10");
    expect([...(asMap(job?.entries.get("permissions"))?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    // The whole job: no `if`, no `continue-on-error`, no `env` that every step would get.
    expect([...(job?.entries.keys() ?? [])]).toEqual(["name", "runs-on", "permissions", "timeout-minutes", "steps"]);
    const [zuke, ...steps] = stepsOf(job ?? { kind: "map", entries: new Map() });
    expect(scalarValue(zuke?.entries.get("uses"))?.startsWith("zuke-build/zuke@")).toBe(true);
    expect([...(zuke?.entries.keys() ?? [])]).toEqual(["name", "uses", "with"]);
    expect(steps.map((step) => scalarValue(step.entries.get("run"))?.trim())).toEqual([
      "sudo apt-get update\nsudo apt-get install --yes bubblewrap ripgrep",
      "./zuke sandboxLive",
    ]);
    expect(steps.map((step) => [...step.entries.keys()])).toEqual([["name", "run"], ["name", "run", "env"]]);
    expect([...(asMap(steps[1]?.entries.get("env"))?.entries ?? [])]).toEqual([["KLYRO_SANDBOX_LIVE", scalar("required")]]);
  });

  it("reads ci.yml's proof job: pull requests only, contents: read alone, no secret, and the pinned upload last", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    const job = asMap(asMap(root.entries.get("jobs"))?.entries.get("proof")) ?? { kind: "map", entries: new Map() };
    // The whole job: no `needs`, no `continue-on-error`, no `env`.
    expect([...job.entries.keys()]).toEqual(["name", "runs-on", "permissions", "if", "timeout-minutes", "steps"]);
    expect(scalarValue(job.entries.get("name"))).toBe("Proof (tests depend on the change)");
    expect(scalarValue(job.entries.get("runs-on"))).toBe("ubuntu-latest");
    expect(scalarValue(job.entries.get("if"))).toBe("github.event_name == 'pull_request'");
    expect(scalarValue(job.entries.get("timeout-minutes"))).toBe("50");
    expect([...(asMap(job.entries.get("permissions"))?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
    expect(referencesSecret(job)).toBe(false);
    expect(JSON.stringify([...job.entries.values()], (_, value: unknown) => (value instanceof Map ? [...value] : value))).not.toContain("github.token");
    const steps = stepsOf(job);
    expect(steps).toHaveLength(3);
    const [zuke, prove, upload] = steps;
    expect(scalarValue(zuke?.entries.get("uses"))?.startsWith("zuke-build/zuke@")).toBe(true);
    expect(scalarValue(asMap(zuke?.entries.get("with"))?.entries.get("persist-credentials"))).toBe("false");
    expect([...(prove?.entries ?? [])].map(([key, value]) => [key, scalarValue(value)])).toEqual([
      ["name", "Prove the change"],
      ["run", "./zuke proveInCi"],
    ]);
    // No `if`: with no result file the step before it already failed the job.
    expect([...(upload?.entries.keys() ?? [])]).toEqual(["name", "uses", "with"]);
    expect(scalarValue(upload?.entries.get("uses"))).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect([...(asMap(upload?.entries.get("with"))?.entries ?? [])].map(([key, value]) => [key, scalarValue(value)])).toEqual([
      ["name", "klyro-proof"],
      ["path", `\${{ runner.temp }}/${CI_PROOF_FILE}`],
      ["if-no-files-found", "error"],
      ["retention-days", "7"],
      ["overwrite", "true"],
    ]);
  });

  it("has no workflow that consumes a pull request's artifact with privilege", () => {
    for (const file of workflowFiles) {
      const root = readYamlSubset(readFileSync(new URL(file, WORKFLOWS), "utf8"));
      const triggers = triggersOf(root.entries.get("on"));
      expect(triggers, file).not.toContain("workflow_run");
      // workflow_run is refused outright above, so pull_request_target is the privileged trigger left.
      const privileged = triggers.includes("pull_request_target");
      const jobs = asMap(root.entries.get("jobs"));
      for (const [name, node] of jobs?.entries ?? []) {
        for (const step of stepsOf(asMap(node) ?? { kind: "map", entries: new Map() })) {
          const where = `${file} job ${name}`;
          const uses = scalarValue(step.entries.get("uses")) ?? "";
          const run = scalarValue(step.entries.get("run")) ?? "";
          expect(run, where).not.toContain("gh run download");
          expect(run, where).not.toContain("/actions/artifacts");
          if (privileged) expect(uses.startsWith("actions/github-script@"), where).toBe(false);
        }
      }
    }
  });

  it("reads scorecard.yml's analysis job: two pinned steps, contents: read and id-token: write", () => {
    const root = readYamlSubset(readFileSync(new URL("scorecard.yml", WORKFLOWS), "utf8"));
    const jobs = asMap(root.entries.get("jobs"));
    expect([...(jobs?.entries.keys() ?? [])]).toEqual(["analysis"]);
    const analysis = asMap(jobs?.entries.get("analysis"));
    const permissions = asMap(analysis?.entries.get("permissions"));
    expect([...(permissions?.entries ?? [])]).toEqual([
      ["contents", scalar("read")],
      ["id-token", scalar("write")],
    ]);
    expect(stepsOf(analysis ?? { kind: "map", entries: new Map() }).map((s) => s.entries.get("uses"))).toEqual([
      scalar("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "v7.0.1"),
      scalar("ossf/scorecard-action@23f22cd43608bae7a1f1fa2603d7314dee9538a5", "v2.6.0"),
    ]);
  });
});

// ---------------------------------------------------------------------------
// One bad input per rule
// ---------------------------------------------------------------------------

const SHA = "56412809d64582a6eaf4722ba54a35785a9808f6";
const ZUKE = `zuke-build/zuke@${SHA} # v1.0.13`;

/** A workflow with one job `build`, its trigger written as `on`, its steps as `steps`. */
function workflow(on: string, steps: string, jobExtra = "      permissions:\n        contents: read\n"): string {
  return [
    "name: T",
    `"on":${on}`,
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    jobExtra.replace(/^ {2}/gm, "").trimEnd(),
    "    steps:",
    steps.trimEnd(),
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

const PUSH = "\n  push:\n    branches:\n      - main";
const TAGS = "\n  push:\n    tags:\n      - v*";

describe("rule (a): every action is pinned to a commit with its version", () => {
  it("passes a pinned action and a local one", () => {
    expect(checkWorkflow("t.yml", workflow(PUSH, `      - uses: ${ZUKE}\n      - uses: ./.github/actions/local`))).toEqual([]);
  });

  it.each([
    ["a tag", "actions/checkout@v4", 'uses "actions/checkout@v4" is not pinned to a 40-character lowercase commit SHA'],
    ["a SHA without a version comment", `actions/checkout@${SHA}`, `uses "actions/checkout@${SHA}" has no "# v<version>" comment`],
    [
      "an uppercase SHA",
      `actions/checkout@${SHA.toUpperCase()} # v4.2.2`,
      `uses "actions/checkout@${SHA.toUpperCase()}" is not pinned to a 40-character lowercase commit SHA`,
    ],
    ["a short SHA", "a/b@1234567 # v1", 'uses "a/b@1234567" is not pinned to a 40-character lowercase commit SHA'],
  ])("refuses %s", (_, uses, message) => {
    expect(checkWorkflow("t.yml", workflow(PUSH, `      - uses: ${uses}`))).toEqual([`t.yml: job build step 1: ${message}`]);
  });
});

describe("rule (b): the workflow and every job declare permissions", () => {
  it("refuses a workflow without top-level permissions", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`).replace("permissions:\n  contents: read\njobs:", "jobs:");
    expect(checkWorkflow("t.yml", text)).toEqual(["t.yml: has no top-level permissions"]);
  });

  it("refuses a job without permissions of its own", () => {
    expect(checkWorkflow("t.yml", workflow(PUSH, `      - uses: ${ZUKE}`, ""))).toEqual([
      "t.yml: job build: has no permissions block of its own",
    ]);
  });
});

describe("rule (c): write grants stay inside the allowlist", () => {
  const grant = (perm: string): string => `      permissions:\n${perm}\n`;

  it("allows pull-requests: write on ai-review.yml's review jobs", () => {
    for (const job of ["review", "commandPreflight", "commandReview"]) {
      const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        pull-requests: write")).replace("  build:", `  ${job}:`);
      expect(checkWorkflow("ai-review.yml", text)).toEqual([]);
    }
  });

  it("refuses permissions: write-all", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, "      permissions: write-all\n");
    expect(checkWorkflow("t.yml", text)).toEqual(["t.yml: job build: permissions: write-all"]);
  });

  it("refuses contents: write on any job, even an allowlisted one", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        contents: write")).replace("  build:", "  review:");
    expect(checkWorkflow("ai-review.yml", text)).toEqual([
      'ai-review.yml: job review: grants "contents: write" outside the allowlist',
      "ai-review.yml: job review step 1: (g) a job with contents: write uses zuke-build/zuke",
    ]);
  });

  it("refuses issues: write on review", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        issues: write")).replace("  build:", "  review:");
    expect(checkWorkflow("ai-review.yml", text)).toEqual(['ai-review.yml: job review: grants "issues: write" outside the allowlist']);
  });

  it("finds a write to an issue at the top level and in a job, by scope or by write-all", () => {
    const steps = `      - uses: ${ZUKE}`;
    expect(issueWriters("t.yml", workflow(PUSH, steps, grant("        issues: write")))).toEqual(["t.yml: job build"]);
    expect(issueWriters("t.yml", workflow(PUSH, steps, "      permissions: write-all\n"))).toEqual(["t.yml: job build"]);
    expect(issueWriters("t.yml", workflow(PUSH, steps, grant("        pull-requests: write\n        issues: read")))).toEqual([]);
    expect(issueWriters("t.yml", "permissions: write-all\njobs:\n  build:\n    permissions:\n      contents: read\n")).toEqual(["t.yml: top level"]);
    expect(issueWriters("t.yml", "permissions:\n  issues: write\njobs:\n  build:\n    permissions:\n      contents: read\n")).toEqual(["t.yml: top level"]);
  });

  it("allows id-token: write on scorecard.yml's analysis job only", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        id-token: write")).replace("  build:", "  analysis:");
    expect(checkWorkflow("scorecard.yml", text)).toEqual([]);
  });

  it("refuses id-token: write on a job outside the allowlist", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        id-token: write"));
    expect(checkWorkflow("scorecard.yml", text)).toEqual(['scorecard.yml: job build: grants "id-token: write" outside the allowlist']);
    expect(checkWorkflow("ci.yml", text.replace("  build:", "  analysis:"))).toEqual([
      'ci.yml: job analysis: grants "id-token: write" outside the allowlist',
    ]);
  });

  it("refuses contents: write on release.yml's build job", () => {
    const text = workflow(TAGS, "      - run: echo hi", grant("        contents: write"));
    expect(checkWorkflow("release.yml", text)).toEqual(['release.yml: job build: grants "contents: write" outside the allowlist']);
  });

  it("refuses pull-requests: write on a job in a new workflow", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        pull-requests: write")).replace("  build:", "  review:");
    expect(checkWorkflow("new.yml", text)).toEqual(['new.yml: job review: grants "pull-requests: write" outside the allowlist']);
  });
});

describe("rule (d): no head checkout on a secret-bearing trigger", () => {
  const withRef = `      - uses: ${ZUKE}\n        with:\n          ref: refs/pull/1/head`;

  it("allows a ref on pull_request", () => {
    expect(checkWorkflow("t.yml", workflow("\n  pull_request:", withRef))).toEqual([]);
  });

  it("refuses workflow_run with a ref", () => {
    const on = "\n  workflow_run:\n    workflows:\n      - CI\n    types:\n      - completed";
    expect(checkWorkflow("t.yml", workflow(on, withRef))).toEqual(["t.yml: job build step 1: passes a ref on workflow_run"]);
  });

  it("refuses issue_comment with a direct actions/checkout", () => {
    const steps = `      - uses: actions/checkout@${SHA} # v4.2.2`;
    expect(checkWorkflow("t.yml", workflow("\n  issue_comment:", steps))).toEqual([
      "t.yml: job build step 1: uses actions/checkout directly on issue_comment",
    ]);
  });

  it.each([
    ["git switch", 'git switch "$BRANCH"'],
    ["git reset", "git reset --hard origin/x"],
    ["git worktree", "git worktree add ../head x"],
    ["git fetch", 'git fetch origin "$BRANCH"'],
    ["FETCH_HEAD", "cp -r FETCH_HEAD ."],
  ])("refuses a run step with %s on pull_request_target", (pattern, run) => {
    const steps = `      - uses: ${ZUKE}\n      - run: ${run}`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request_target:", steps))).toEqual([
      `t.yml: job build step 2: run has "${pattern}" on pull_request_target`,
    ]);
  });

  it("refuses pull_request_target with run: gh pr checkout", () => {
    const steps = `      - uses: ${ZUKE}\n      - run: gh pr checkout 1`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request_target:", steps))).toEqual([
      't.yml: job build step 2: run has "gh pr checkout" on pull_request_target',
    ]);
  });

  it("refuses on: pull_request_target written as a string", () => {
    expect(checkWorkflow("t.yml", workflow(" pull_request_target", withRef))).toEqual([
      "t.yml: job build step 1: passes a ref on pull_request_target",
    ]);
  });

  it("refuses on: [pull_request, pull_request_target] with a ref", () => {
    expect(checkWorkflow("t.yml", workflow(" [pull_request, pull_request_target]", withRef))).toEqual([
      "t.yml: job build step 1: passes a ref on pull_request_target",
    ]);
  });

  it("refuses head checkouts in a run block on a flow-map trigger", () => {
    const steps = `      - uses: ${ZUKE}\n      - run: |\n          git fetch origin pull/1/head\n          git checkout FETCH_HEAD`;
    expect(checkWorkflow("t.yml", workflow(" {pull_request_target: {types: [opened]}}", steps))).toEqual([
      't.yml: job build step 2: run has "pull/" on pull_request_target',
      't.yml: job build step 2: run has "git checkout" on pull_request_target',
      't.yml: job build step 2: run has "git fetch" on pull_request_target',
      't.yml: job build step 2: run has "FETCH_HEAD" on pull_request_target',
    ]);
  });

  it("allows the head ref as an env value, as ai-review.yml passes ZUKE_REVIEW_BRANCH", () => {
    const steps = `      - uses: ${ZUKE}\n      - run: ./zuke review\n        env:\n          ZUKE_REVIEW_BRANCH: "\${{ github.event.pull_request.head.ref }}"`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request_target:", steps))).toEqual([]);
  });
});

describe("rule (e): no secret on a pull_request trigger", () => {
  it.each([
    ["secrets.X", "${{ secrets.X }}"],
    ["secrets['X']", "${{ secrets['X'] }}"],
    ["toJSON(secrets)", "${{ toJSON(secrets) }}"],
    ["the whole secrets context", "${{ secrets }}"],
  ])("refuses %s", (_, value) => {
    const steps = `      - uses: ${ZUKE}\n      - run: ./zuke\n        env:\n          X: "${value}"`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request:", steps))).toEqual([
      "t.yml: job build: references a secret on a pull_request trigger",
    ]);
  });

  it("refuses secrets: inherit", () => {
    const text = [
      "name: T",
      '"on":',
      "  pull_request:",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  build:",
      "    permissions:",
      "      contents: read",
      "    uses: ./.github/workflows/reusable.yml",
      "    secrets: inherit",
    ].join("\n");
    expect(checkWorkflow("t.yml", text)).toEqual(["t.yml: job build: references a secret on a pull_request trigger"]);
  });

  it("allows the word secrets outside an expression", () => {
    const steps = `      - uses: ${ZUKE}\n      - run: echo no secrets here`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request:", steps))).toEqual([]);
  });

  it("allows a secret on pull_request_target, where rule (d) keeps the head out", () => {
    const steps = `      - uses: ${ZUKE}\n      - run: ./zuke review\n        env:\n          X: "\${{ secrets.X }}"`;
    expect(checkWorkflow("t.yml", workflow("\n  pull_request_target:", steps))).toEqual([]);
  });
});

describe("rule (f): a Scorecard job runs the Scorecard alone", () => {
  const CHECKOUT = `actions/checkout@${SHA} # v7.0.1`;
  const SCORECARD = `ossf/scorecard-action@${SHA} # v2.6.0`;
  const scorecardStep = (publish = '          publish_results: "true"\n'): string =>
    `      - uses: ${SCORECARD}\n        with:\n          results_format: sarif\n${publish}`;
  const good = `      - uses: ${CHECKOUT}\n${scorecardStep()}`;
  const job = (extra = ""): string => `      permissions:\n        contents: read\n        id-token: write\n${extra}`;
  /** A Scorecard workflow whose job is `analysis`, as scorecard.yml's is. */
  const scorecard = (steps: string, extra = ""): string => workflow(PUSH, steps, job(extra)).replace("  build:", "  analysis:");

  it("passes a job with a checkout and the Scorecard", () => {
    expect(checkWorkflow("scorecard.yml", scorecard(good))).toEqual([]);
  });

  it.each([
    ["a run: step", `${good}      - run: echo hi\n`, "scorecard.yml: job analysis step 3: (f) a Scorecard job has a run: step"],
    [
      "a zuke-build/zuke step",
      `      - uses: ${ZUKE}\n${scorecardStep()}`,
      'scorecard.yml: job analysis step 1: (f) a Scorecard job uses "zuke-build/zuke", which the Scorecard API does not approve',
    ],
    [
      "an actions/setup-node step",
      `      - uses: actions/setup-node@${SHA} # v4.0.0\n${scorecardStep()}`,
      'scorecard.yml: job analysis step 1: (f) a Scorecard job uses "actions/setup-node", which the Scorecard API does not approve',
    ],
    ["no publish_results", `      - uses: ${CHECKOUT}\n${scorecardStep("")}`, 'scorecard.yml: job analysis step 2: (f) publish_results is not "true"'],
  ])("refuses %s", (_, steps, message) => {
    expect(checkWorkflow("scorecard.yml", scorecard(steps))).toEqual([message]);
  });

  it.each([
    ["env", "      env:\n        X: y\n"],
    ["defaults", "      defaults:\n        run:\n          shell: bash\n"],
    ["container", "      container:\n        image: node\n"],
    ["services", "      services:\n        db:\n          image: postgres\n"],
  ])("refuses a job %s", (key, extra) => {
    expect(checkWorkflow("scorecard.yml", scorecard(good, extra))).toEqual([`scorecard.yml: job analysis: (f) a Scorecard job has ${key}`]);
  });

  it.each([
    ["env", "env:\n  X: y\njobs:"],
    ["defaults", "defaults:\n  run:\n    shell: bash\njobs:"],
  ])("refuses a top-level %s", (key, text) => {
    expect(checkWorkflow("scorecard.yml", scorecard(good).replace("jobs:", text))).toEqual([
      `scorecard.yml: (f) a Scorecard workflow has a top-level ${key}`,
    ]);
  });

  it("refuses runs-on: macos-latest", () => {
    expect(checkWorkflow("scorecard.yml", scorecard(good).replace("runs-on: ubuntu-latest", "runs-on: macos-latest"))).toEqual([
      'scorecard.yml: job analysis: (f) a Scorecard job runs on "macos-latest", not ubuntu-*',
    ]);
  });

  it("refuses id-token: write on a second job", () => {
    const second = ["  other:", "    runs-on: ubuntu-latest", "    permissions:", "      id-token: write", "    steps:", `      - uses: ${ZUKE}`].join("\n");
    expect(checkWorkflow("scorecard.yml", `${scorecard(good)}\n${second}\n`)).toEqual([
      'scorecard.yml: job other: grants "id-token: write" outside the allowlist',
      "scorecard.yml: job other: (f) holds id-token: write beside a Scorecard job",
    ]);
  });
});

describe("rule (g): a job that publishes runs no code of the repository", () => {
  const publish = (scope: string, steps: string): string =>
    workflow(TAGS, steps, `      permissions:\n        ${scope}: write\n`).replace("  build:", "  publish:");

  it("passes a job that only calls gh", () => {
    expect(checkWorkflow("release.yml", publish("contents", '      - run: gh release view "$GITHUB_REF_NAME"'))).toEqual([]);
  });

  it("passes the name of a runner in a text", () => {
    expect(checkWorkflow("release.yml", publish("contents", "      - run: echo \"node not found\" 'npm; npx' >&2"))).toEqual([]);
  });

  describe.each(["contents", "attestations"])("with %s: write", (scope) => {
    it.each([
      ["zuke-build/zuke", `uses: ${ZUKE}`, "uses zuke-build/zuke"],
      ["actions/checkout", `uses: actions/checkout@${SHA} # v7.0.1`, "uses actions/checkout"],
      ["actions/checkout in capitals", `uses: Actions/Checkout@${SHA} # v7.0.1`, "uses actions/checkout"],
      ["another pinned action", `uses: actions/github-script@${SHA} # v8.0.0`, "uses actions/github-script"],
      ["an action below an allowed one", `uses: actions/attest/x@${SHA} # v4.2.2`, "uses actions/attest/x"],
      ["a local action", "uses: ./.github/actions/x", "uses ./.github/actions/x"],
      ["./zuke", "run: ./zuke releaseAssets", "runs ./zuke"],
      ["npm", "run: echo hi && npm ci", "runs npm"],
      ["npx", "run: npx tsc", "runs npx"],
      ["node", "run: node build.ts", "runs node"],
      ["a script given to bash", "run: bash ./script.sh", "runs bash"],
      ["another package runner", "run: gh release list | pnpm dlx x", "runs pnpm"],
      ["a command in a substitution", `run: 'x="$(python3 "$(echo a)" b)"'`, "runs python3"],
      ["a command after an assignment", "run: a=b make", "runs make"],
      ["another subcommand of gh", "run: gh extension install x/y", "runs gh extension"],
      ["gh with an option first", "run: gh --repo x/y api z", "runs gh --repo"],
      ["GITHUB_ENV", `run: 'cp release/x "$GITHUB_ENV"'`, "has GITHUB_ENV in a script"],
      ["GITHUB_PATH", `run: 'echo release >> "$GITHUB_PATH"'`, "runs >", "has GITHUB_PATH in a script"],
      ["GITHUB_OUTPUT", `run: 'cp release/x "$GITHUB_OUTPUT"'`, "has GITHUB_OUTPUT in a script"],
      ["a file written under another name", `run: 'echo x > "$BUNDLE"'`, "runs >"],
      ["PATH set in the script", "run: PATH=release gh api x", "has PATH= in a script"],
      ["PATH set by printf", "run: printf -v PATH release", "has printf -v in a script"],
      ["an expression in the script", "run: gh api ${{ github.ref_name }}", "has ${{ in a script"],
      ["a command in a condition", "run: if ! deno run x; then exit 1; fi", "runs deno"],
      ["a command a variable names", "run: $TOOL x", "runs $TOOL"],
      ["a command a string names", `run: '"$HOME/x" y'`, 'runs ""'],
      ["a command in backticks", "run: echo `x`", "runs `"],
      ["a comment, whatever it quotes", "run: |\n          gh api x # don't\n          npm ci", "runs #", "runs npm"],
      ["an unclosed quote", `run: |\n          echo it's\n          npm ci`, "runs an unclosed quote"],
      ["a variable that runs a file first", "run: gh api x\n        env:\n          BASH_ENV: x.sh", "sets BASH_ENV"],
      ["variables from an expression", "run: gh api x\n        env: ${{ fromJSON(needs.build.outputs.vars) }}", "has an env that is not a map"],
      ["another PATH", "run: gh api x\n        env:\n          PATH: ./bin", "sets PATH"],
      ["a preloaded library", "run: gh api x\n        env:\n          LD_PRELOAD: ./x.so", "sets LD_PRELOAD"],
      ["a variable on an action", `uses: actions/attest@${SHA} # v4.2.2\n        env:\n          NODE_OPTIONS: --require ./x.js`, "sets NODE_OPTIONS"],
      ["another shell", 'run: gh api x\n        shell: "python {0}"', 'has the shell "python {0}"'],
    ])("refuses %s", (_, step, ...problems) => {
      expect(checkWorkflow("release.yml", publish(scope, `      - ${step}`))).toEqual(
        problems.map((problem) => `release.yml: job publish step 1: (g) a job with ${scope}: write ${problem}`),
      );
    });

    it("passes the two actions release.yml uses", () => {
      const steps = `      - uses: actions/download-artifact@${SHA} # v8.0.2\n      - uses: actions/attest@${SHA} # v4.2.2`;
      expect(checkWorkflow("release.yml", publish(scope, steps))).toEqual([]);
    });

    it("refuses a docker:// action", () => {
      expect(checkWorkflow("release.yml", publish(scope, "      - uses: docker://alpine"))).toContain(
        `release.yml: job publish step 1: (g) a job with ${scope}: write uses docker://alpine`,
      );
    });

    it("refuses a job that calls another workflow", () => {
      const text = publish(scope, "      - run: echo hi").replace("    steps:\n      - run: echo hi", "    uses: ./.github/workflows/x.yml");
      expect(checkWorkflow("release.yml", text)).toEqual([`release.yml: job publish: (g) a job with ${scope}: write calls another workflow`]);
    });

    it.each([
      ["defaults", "run:", '  shell: "npx x {0}"'],
      ["env", "BASH_ENV: x.sh"],
      ["container", "image: node"],
      ["services", "db:", "  image: postgres"],
    ])("refuses %s on the job", (key, ...lines) => {
      const block = [`    ${key}:`, ...lines.map((line) => `      ${line}`), "    steps:"].join("\n");
      expect(checkWorkflow("release.yml", publish(scope, "      - run: echo hi").replace("    steps:", block))).toEqual([
        `release.yml: job publish: (g) a job with ${scope}: write has ${key}`,
      ]);
    });

    it.each([
      ["defaults", "run:", '  shell: "npx x {0}"'],
      ["env", "BASH_ENV: x.sh"],
    ])("refuses %s on its workflow", (key, ...lines) => {
      const block = [`${key}:`, ...lines.map((line) => `  ${line}`), "jobs:"].join("\n");
      expect(checkWorkflow("release.yml", publish(scope, "      - run: echo hi").replace("jobs:", block))).toEqual([
        `release.yml: job publish: (g) a job with ${scope}: write is in a workflow with ${key}`,
      ]);
    });
  });
});

describe("the rule on actions/download-artifact", () => {
  const download = (input = ""): string =>
    `      - uses: actions/download-artifact@${SHA} # v8.0.2\n        with:\n          name: release\n${input}`;

  it("passes files of the same run on a push of tags", () => {
    expect(checkWorkflow("t.yml", workflow(TAGS, download()))).toEqual([]);
  });

  it.each([
    ["pull_request", "\n  pull_request:"],
    ["a push of branches", PUSH],
    ["any push", " push"],
    ["a push of tags and branches", `${TAGS}\n    branches:\n      - main`],
    ["tags and another trigger", `${TAGS}\n  workflow_dispatch:`],
  ])("refuses it on %s", (_, on) => {
    expect(checkWorkflow("t.yml", workflow(on, download()))).toEqual([
      "t.yml: job build step 1: uses actions/download-artifact in a workflow that starts on more than a push of tags",
    ]);
  });

  it.each(["run-id", "github-token", "repository", "Run-ID"])("refuses %s on a push of tags", (input) => {
    expect(checkWorkflow("t.yml", workflow(TAGS, download(`          ${input}: x\n`)))).toEqual([
      `t.yml: job build step 1: actions/download-artifact has "${input}", which takes files of another run`,
    ]);
  });
});

describe("files outside the YAML subset", () => {
  it("refuses an anchor, so no rule runs on a file it cannot read", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`).replace("permissions:\n  contents: read\njobs:", "permissions: &perms\n  contents: read\njobs:");
    expect(checkWorkflow("t.yml", text)).toEqual(["t.yml: cannot read it: line 6: anchors, aliases and tags are not supported"]);
  });

  it("reads on: as a string, a flow list and a map", () => {
    const on = (text: string): string[] => triggersOf(readYamlSubset(`name: T\non:${text}\n`).entries.get("on"));
    expect(on(" push")).toEqual(["push"]);
    expect(on(" [push, pull_request]")).toEqual(["push", "pull_request"]);
    expect(on("\n  push:\n    branches: [main]\n  pull_request:")).toEqual(["push", "pull_request"]);
    expect(on(" {push: {branches: [main]}, schedule: [{cron: '0 0 * * *'}]}")).toEqual(["push", "schedule"]);
  });
});
