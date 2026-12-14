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
import { readYamlSubset, scalar, type YamlMap, type YamlNode, YamlSubsetError } from "./yaml-subset.js";

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/** The events the zuke-build/zuke action lets pass a `ref` (its action.yml:98-112). */
const SAFE_EVENTS = new Set(["pull_request", "push", "merge_group", "workflow_dispatch", "schedule", "release"]);

/** The only `write` grants a job token may hold, per workflow file and job (ai-review.yml:18-20,48-50,75-77). */
const WRITE_ALLOWLIST: Record<string, Record<string, readonly string[]>> = {
  "ai-review.yml": {
    review: ["pull-requests"],
    commandPreflight: ["pull-requests"],
    commandReview: ["pull-requests"],
  },
};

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
  return errors;
}

// ---------------------------------------------------------------------------
// The repository's workflows
// ---------------------------------------------------------------------------

const WORKFLOWS = new URL("../.github/workflows/", import.meta.url);
const workflowFiles = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

describe("the repository's workflows", () => {
  it("finds both generated workflows", () => {
    expect(workflowFiles).toEqual(expect.arrayContaining(["ai-review.yml", "ci.yml"]));
  });

  it.each(workflowFiles)("%s passes every rule", (file) => {
    expect(checkWorkflow(file, readFileSync(new URL(file, WORKFLOWS), "utf8"))).toEqual([]);
  });

  it("reads ai-review.yml as the audit describes it", () => {
    const root = readYamlSubset(readFileSync(new URL("ai-review.yml", WORKFLOWS), "utf8"));
    expect(triggersOf(root.entries.get("on"))).toEqual(["pull_request_target", "issue_comment"]);
    const jobs = asMap(root.entries.get("jobs"));
    expect([...(jobs?.entries.keys() ?? [])]).toEqual(["review", "commandPreflight", "commandReview"]);
    const steps = asMap(jobs?.entries.get("review"))?.entries.get("steps");
    const first = steps?.kind === "seq" ? asMap(steps.items[0]) : undefined;
    expect(first?.entries.get("uses")).toEqual(
      scalar("zuke-build/zuke@7a62523bb4569e4d90e972dee74bf9cf09cd436f", "v1.0.1"),
    );
    expect(asMap(first?.entries.get("with"))?.entries.has("ref")).toBe(false);
  });

  it("reads ci.yml's check job with its own read-only permissions", () => {
    const root = readYamlSubset(readFileSync(new URL("ci.yml", WORKFLOWS), "utf8"));
    expect(triggersOf(root.entries.get("on"))).toEqual(["push", "pull_request"]);
    const check = asMap(asMap(root.entries.get("jobs"))?.entries.get("check"));
    const permissions = asMap(check?.entries.get("permissions"));
    expect([...(permissions?.entries ?? [])]).toEqual([["contents", scalar("read")]]);
  });
});

// ---------------------------------------------------------------------------
// One bad input per rule
// ---------------------------------------------------------------------------

const SHA = "7a62523bb4569e4d90e972dee74bf9cf09cd436f";
const ZUKE = `zuke-build/zuke@${SHA} # v1.0.1`;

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
    expect(checkWorkflow("ai-review.yml", text)).toEqual(['ai-review.yml: job review: grants "contents: write" outside the allowlist']);
  });

  it("refuses issues: write on review", () => {
    const text = workflow(PUSH, `      - uses: ${ZUKE}`, grant("        issues: write")).replace("  build:", "  review:");
    expect(checkWorkflow("ai-review.yml", text)).toEqual(['ai-review.yml: job review: grants "issues: write" outside the allowlist']);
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
