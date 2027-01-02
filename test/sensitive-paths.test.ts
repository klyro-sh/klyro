import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { configSchema, parseConfig } from "../src/config.js";
import { dependencyChanges, isDependencyFile } from "../src/pipeline/dependencies.js";
import { sensitiveFacts } from "../src/pipeline/clerk.js";
import { fileNames, isExcepted, KLYRO_EXTRAS, MAX_PULL_FILES, SENSITIVE_DEFAULTS, sensitiveFiles } from "../src/pipeline/sensitive-paths.js";
import { MAX_FACT } from "../src/decisions/model.js";

const OTHER = "o/r";
const sensitive = (path: string, repo = OTHER, extra: readonly string[] = []) => sensitiveFiles(repo, [path], extra).length === 1;

/** For each default glob: a file at the top and, where the glob allows one, a nested file. */
const DEFAULT_SAMPLES: Readonly<Record<string, readonly string[]>> = {
  ".github/**": [".github/workflows/ci.yml", ".github/dependabot.yml", ".github/ISSUE_TEMPLATE/bug.md"],
  "**/.github/**": ["tools/.github/workflows/x.yml"],
  "build.ts": ["build.ts"],
  zuke: ["zuke"],
  "zuke.ps1": ["zuke.ps1"],
  "zuke.json": ["zuke.json"],
  "**/GNUmakefile": ["GNUmakefile", "native/GNUmakefile"],
  "**/makefile": ["makefile", "native/makefile"],
  "**/Makefile": ["Makefile", "native/Makefile", ".devcontainer/Makefile"],
  "**/Dockerfile": ["Dockerfile", "docker/api/Dockerfile", ".devcontainer/Dockerfile"],
  CODEOWNERS: ["CODEOWNERS"],
  ".github/CODEOWNERS": [".github/CODEOWNERS"],
  "docs/CODEOWNERS": ["docs/CODEOWNERS"],
  ".claude/**": [".claude/settings.json", ".claude/agents/x.md", ".claude/.hidden"],
  ".mcp.json": [".mcp.json"],
  "**/CLAUDE.md": ["CLAUDE.md", "web/CLAUDE.md"],
};

/**
 * Sample names for each dependency detector, in DETECTORS' order
 * (src/pipeline/dependencies.ts). Each one must be read as a dependency file
 * and be sensitive, so the two lists stay in step.
 */
const DETECTOR_SAMPLES: readonly (readonly string[])[] = [
  ["package.json", "web/package.json", ".config/package.json"],
  ["package-lock.json", "web/package-lock.json", "npm-shrinkwrap.json"],
  ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "Cargo.lock", "Gemfile.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "go.sum", "composer.lock", "a/b/go.sum"],
  [".npmrc", "web/.npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", ".pnpmfile.cjs", "bunfig.toml"],
  ["requirements.txt", "requirements-dev.txt", "py/constraints.txt"],
  ["pyproject.toml", "py/pyproject.toml"],
  ["go.mod", "svc/go.mod"],
  ["Cargo.toml", "crates/x/Cargo.toml"],
  ["Gemfile", "app/Gemfile"],
  [".github/workflows/ci.yml", ".github/workflows/x.yaml", "action.yml", "action.yaml", "actions/setup/action.yml"],
];

describe("sensitiveFiles", () => {
  it("covers every default glob, at the top and nested where it allows", () => {
    expect(Object.keys(DEFAULT_SAMPLES).sort()).toEqual([...SENSITIVE_DEFAULTS].sort());
    for (const [glob, paths] of Object.entries(DEFAULT_SAMPLES)) for (const path of paths) expect(sensitive(path), `${glob}: ${path}`).toBe(true);
  });

  it("covers every file a dependency detector reads", () => {
    // One sample list per detector: a new detector fails here until it has samples.
    for (const [i, names] of DETECTOR_SAMPLES.entries()) {
      for (const name of names) {
        expect(isDependencyFile(name), `detector ${i}: ${name}`).toBe(true);
        expect(sensitive(name), `detector ${i}: ${name}`).toBe(true);
      }
    }
    // Each sample list hits its own detector: removing one changes what dependencyChanges reads.
    expect(dependencyChanges(DETECTOR_SAMPLES.flat().map((filename) => ({ filename, status: "modified" }))).length).toBe(DETECTOR_SAMPLES.flat().length);
  });

  it("adds Klyro's own extras on klyro-sh/klyro only, whatever the case of the repo", () => {
    const samples: Readonly<Record<string, string>> = {
      "src/update.ts": "src/update.ts",
      "src/release.ts": "src/release.ts",
      "src/release-git.ts": "src/release-git.ts",
      "src/update-survey.ts": "src/update-survey.ts",
      "src/release-steps.ts": "src/release-steps.ts",
      "src/release-pull.ts": "src/release-pull.ts",
      "src/release-text.ts": "src/release-text.ts",
      "src/plugin/**": "src/plugin/hooks.ts",
      "src/sessions/sandbox.ts": "src/sessions/sandbox.ts",
      "src/sessions/author-commands.ts": "src/sessions/author-commands.ts",
      "src/sessions/protected-paths.ts": "src/sessions/protected-paths.ts",
      "src/sessions/os-sandbox.ts": "src/sessions/os-sandbox.ts",
      "src/runtimes/**": "src/runtimes/claude-code/hooks.ts",
      "src/helper.ts": "src/helper.ts",
      "src/commands/helper.ts": "src/commands/helper.ts",
      "src/outside-commands.ts": "src/outside-commands.ts",
      "src/commands/outside-commands.ts": "src/commands/outside-commands.ts",
      "src/broker.ts": "src/broker.ts",
      "src/program-starter.ts": "src/program-starter.ts",
      "src/runtime-command.ts": "src/runtime-command.ts",
      "src/sessions/safe-git.ts": "src/sessions/safe-git.ts",
      "plugin/hooks/**": "plugin/hooks/hooks.json",
      "plugin/bin/**": "plugin/bin/klyro",
      "src/pipeline/sensitive-paths.ts": "src/pipeline/sensitive-paths.ts",
      "src/pipeline/dependencies.ts": "src/pipeline/dependencies.ts",
    };
    expect(Object.keys(samples).sort()).toEqual([...KLYRO_EXTRAS].sort());
    for (const path of Object.values(samples)) {
      expect(sensitive(path, "klyro-sh/klyro"), path).toBe(true);
      expect(sensitive(path, "Klyro-sh/Klyro"), path).toBe(true);
      expect(sensitive(path, OTHER), path).toBe(false);
    }
    expect(sensitive("src/plugin/.x/y.ts", "klyro-sh/klyro")).toBe(true);
    expect(sensitive("plugin/hooks/nested/deep.sh", "klyro-sh/klyro")).toBe(true);
  });

  it("covers every AI runtime file on Klyro's own repo only, a new kind's included", () => {
    const root = join(import.meta.dirname, "..");
    const onDisk = readdirSync(join(root, "src/runtimes"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
    // Guards the listing itself: it reaches into the folders, so the loop below checks more than the top files.
    expect(onDisk).toContain("src/runtimes/claude-code/hooks.ts");
    const named = [
      "src/runtimes/claude-code/plugin.ts",
      "src/runtimes/claude-code/argv.ts",
      "src/runtimes/claude-code/index.ts",
      "src/runtimes/claude-code/settings.ts",
      "src/runtimes/claude-code/sandbox.ts",
      "src/runtimes/claude-code/credentials.ts",
      "src/runtimes/capabilities.ts",
      "src/runtimes/credentials.ts",
      "src/runtimes/index.ts",
      "src/runtimes/other-kind/hooks.ts",
    ];
    for (const path of [...onDisk, ...named]) {
      expect(sensitive(path, "klyro-sh/klyro"), path).toBe(true);
      expect(sensitive(path, OTHER), path).toBe(false);
    }
    for (const path of ["src/clock.ts", "src/runtimes.ts", "docs/runtimes.md"]) expect(sensitive(path, "klyro-sh/klyro"), path).toBe(false);
  });

  it("leaves out files not on the list", () => {
    for (const path of ["src/web/server.ts", "README.md", "docs/build.ts", "zuke.md", "src/CLAUDE.md.bak"]) {
      expect(sensitive(path), path).toBe(false);
    }
  });

  it("flags a file that differs only in case, as a case-insensitive checkout opens it", () => {
    const variants = ["claude.md", "src/Claude.MD", "ZUKE", "Zuke.json", "BUILD.ts", ".GitHub/workflows/x.yml", ".CLAUDE/settings.json", "dockerfile", "web/MAKEFILE", "Package.json", "CARGO.toml", "gemfile", "docs/codeowners", "Action.yml"];
    for (const path of variants) expect(sensitive(path), path).toBe(true);
    expect(sensitive("src/PLUGIN/hooks.ts", "klyro-sh/klyro")).toBe(true);
    expect(sensitive("Deploy/Run.sh", OTHER, ["deploy/**"])).toBe(true);
    expect(sensitive("deploy/run.sh", OTHER, ["Deploy/**"])).toBe(true);
  });

  it("counts a renamed file under its old name, and lists each name once in file order", () => {
    const files = [
      { filename: "src/a.ts" },
      { filename: "docs/ci.yml", previousFilename: ".github/workflows/ci.yml" },
      { filename: "Makefile" },
      { filename: "Makefile" },
    ];
    expect(fileNames(files)).toEqual(["src/a.ts", "docs/ci.yml", ".github/workflows/ci.yml", "Makefile"]);
    expect(sensitiveFiles(OTHER, fileNames(files), [])).toEqual([".github/workflows/ci.yml", "Makefile"]);
  });

  it("adds the owner's globs, which never take a built-in one away", () => {
    expect(sensitive("deploy/run.sh", OTHER, ["deploy/**"])).toBe(true);
    expect(sensitive("keys/.secret.pem", OTHER, ["**/*.pem"])).toBe(true);
    expect(sensitive("deploy/run.sh", OTHER, [])).toBe(false);
    // A dot name inside braces, a class or an extglob matches too, also under a dot folder.
    for (const [glob, path] of [
      ["{.env,.env.*}", ".env"],
      ["{.env,.env.*}", ".env.local"],
      ["config/{.npmrc,x}", "config/.npmrc"],
      ["[.]env", ".env"],
      ["@(.env)", ".env"],
      ["**/{.env,x}", "a/.b/.env"],
      ["**/!(x).pem", "a/.b/.key.pem"],
      ["foo{.bak,}", "foo.bak"],
      ["*.{js,.ts}", "x.js"],
    ] as const) {
      expect(sensitive(path, OTHER, [glob]), `${glob}: ${path}`).toBe(true);
    }
    expect(sensitive("a/.b/.env.example", OTHER, ["**/{.env,x}"])).toBe(false);
    expect(sensitive(".github/workflows/ci.yml", OTHER, ["deploy/**"])).toBe(true);
  });
});

describe("sensitiveFacts", () => {
  it("lists each file as a fact while they fit, then lists the rest with a count", () => {
    expect(sensitiveFacts([], false, 5)).toEqual([]);
    expect(sensitiveFacts(["a", "b"], false, 5)).toEqual(["Sensitive file: a", "Sensitive file: b"]);
    expect(sensitiveFacts(["a", "b", "c", "d"], false, 3)).toEqual(["Sensitive file: a", "Sensitive file: b", "Sensitive files: c; d"]);
    const many = Array.from({ length: 500 }, (_, i) => `src/generated/a-rather-long-file-name-${i}.ts`);
    const facts = sensitiveFacts(many, false, 3);
    expect(facts).toHaveLength(3);
    expect(facts[2]).toMatch(/\+\d+ more$/);
    for (const fact of facts) expect(fact.length).toBeLessThanOrEqual(MAX_FACT);
  });

  it("says first that the list may be cut off, and refuses to hide files for lack of room", () => {
    expect(sensitiveFacts([], true, 1)).toEqual([`GitHub lists ${MAX_PULL_FILES} files or more for this PR, so its file list may be cut off and a sensitive file may not be shown`]);
    expect(sensitiveFacts(["a"], true, 2)[1]).toBe("Sensitive file: a");
    expect(() => sensitiveFacts(["a"], true, 1)).toThrow(/no room/);
    expect(() => sensitiveFacts(["a"], false, 0)).toThrow(/no room/);
  });

  it("cuts a long name and escapes control characters", () => {
    const [long] = sensitiveFacts([`${"x".repeat(2000)}.yml`], false, 1);
    expect(long?.length).toBe(MAX_FACT);
    expect(long?.endsWith("…")).toBe(true);
    const [escaped] = sensitiveFacts(["a\u001b[31m.yml"], false, 1);
    expect(escaped).not.toContain("\u001b");
  });
});

describe("isExcepted", () => {
  const excepted = (path: string, except: readonly string[], repo = OTHER, extra: readonly string[] = []) => isExcepted(repo, path, extra, except);

  it("takes the files its globs name off the list, and no other", () => {
    expect(excepted("src/plugin/hooks.ts", ["src/plugin/**"])).toBe(true);
    expect(excepted("src/plugin/hooks.ts", [])).toBe(false);
    expect(excepted("src/update.ts", ["src/plugin/**"])).toBe(false);
    expect(excepted("web/build.ts", ["build.ts"])).toBe(false);
  });

  it("holds an owner/repo: entry to that repo, in any case", () => {
    expect(excepted("build.ts", ["o/r:build.ts"])).toBe(true);
    expect(excepted("build.ts", ["O/R:build.ts"])).toBe(true);
    expect(excepted("build.ts", ["o/other:build.ts"])).toBe(false);
  });

  it("ignores case in the path and the glob, on every OS", () => {
    expect(excepted("BUILD.ts", ["build.ts"])).toBe(true);
    expect(excepted("build.ts", ["o/r:Build.*"])).toBe(true);
    expect(excepted("web/MAKEFILE", ["**/Makefile"])).toBe(true);
  });

  it("takes Klyro's own guard and update code off only for an entry that names Klyro's repo", () => {
    const klyro = "klyro-sh/klyro";
    for (const path of ["src/plugin/hooks.ts", "src/PLUGIN/hooks.ts", "src/update.ts", "src/pipeline/sensitive-paths.ts"]) {
      expect(excepted(path, ["**", "src/**"], klyro), path).toBe(false);
      expect(excepted(path, ["klyro-sh/klyro:src/**"], klyro), path).toBe(true);
    }
    expect(excepted("build.ts", ["build.ts"], klyro)).toBe(true);
  });

  it("matches no dot name with a wildcard, only when the glob names the dot", () => {
    expect(excepted(".github/workflows/ci.yml", ["**"])).toBe(false);
    expect(excepted("src/plugin/.x", ["src/plugin/**"])).toBe(false);
    // No negation: `!build.ts` is a name, not every other file.
    expect(excepted("zuke", ["!build.ts"])).toBe(false);
    expect(excepted(".github/workflows/ci.yml", [".github/**"])).toBe(true);
  });

  it("never takes off a file the owner's own sensitivePaths name", () => {
    expect(excepted("build.ts", ["build.ts"], OTHER, ["build.ts"])).toBe(false);
    expect(excepted("BUILD.ts", ["*.ts"], OTHER, ["build.ts"])).toBe(false);
  });
});

describe("the sensitivePaths config key", () => {
  it("defaults to an empty list and takes relative globs only", () => {
    expect(parseConfig({}).sensitivePaths).toEqual([]);
    expect(parseConfig({ sensitivePaths: ["deploy/**"] }).sensitivePaths).toEqual(["deploy/**"]);
    for (const bad of ["/etc/**", "./deploy/**", "../x", ""]) expect(configSchema.safeParse({ sensitivePaths: [bad] }).success, bad).toBe(false);
  });
});
