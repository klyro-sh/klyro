// The files whose change makes a pull request of the triage ask while selfImprovement.autoMerge is on:
// TRIAGE_ALWAYS_ASK in src/pipeline/sensitive-paths.ts, pinned here, and that no file git tracks here slips past it unnoticed.
// This file is on that list itself, so a pull request that adds its own new file to MAY_MERGE asks.
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../src/exec.js";
import { KLYRO_REPO, mayReachInstalls, NO_INSTALL_RUNS, TRIAGE_ALWAYS_ASK, isSensitive, matchesAny } from "../src/pipeline/sensitive-paths.js";

const ROOT = join(import.meta.dirname, "..");

/**
 * Files on neither list: a pull request of the triage that changes only these
 * merges without asking. An entry that ends in a slash is a whole folder, in
 * which nothing is on a list, but for this file in test/. Under src/ each entry
 * is a file, so a new one there always needs a decision. The web app's tests
 * may merge too (`WEB_TEST`). The clerk never reads this list: it asks about a
 * file on one of its own lists, whatever stands here.
 */
const MAY_MERGE: readonly string[] = [
  "src/away.ts",
  "src/batch.ts",
  "src/changelog.ts",
  "src/chat-questions.ts",
  "src/clock.ts",
  "src/commands/admin.ts",
  "src/commands/io.ts",
  "src/commands/janitor.ts",
  "src/commands/local-ask.ts",
  "src/commands/verify.ts",
  "src/comments.ts",
  "src/confirm.ts",
  "src/friction.ts",
  "src/helper-runs.ts",
  "src/job-failures.ts",
  "src/local-time.ts",
  "src/markdown-lines.ts",
  "src/memory-digest-types.ts",
  "src/memory-digest.ts",
  "src/once.ts",
  "src/refusal.ts",
  "src/role-error.ts",
  "src/root.ts",
  "src/scorecard.ts",
  "src/session-runtimes.ts",
  "src/sessions/activity-states.ts",
  "src/sessions/activity.ts",
  "src/sessions/api-errors.ts",
  "src/sessions/launched-with.ts",
  "src/sessions/slots.ts",
  "src/sessions/tmux-control.ts",
  "src/sessions/triage-hold-reasons.ts",
  "src/sessions/within-time.ts",
  "src/settings-explain.ts",
  "src/setup/main.ts",
  "src/setup/terminal.ts",
  "src/stderr.ts",
  "src/stdin.ts",
  "src/token-cost.ts",
  "src/triage-cost.ts",
  "src/triage-held.ts",
  "src/triage-standing.ts",
  "src/version.ts",
  "src/web/feed.ts",
  "src/web/needs.ts",
  "src/web/open-sessions.ts",
  "src/web/pages.ts",
  "src/web/schema-checks.ts",
  "src/web/shared-activity.ts",
  "src/web/shared-linear-connect.ts",
  "src/web/shared-role-help.ts",
  "src/web/shared-runtime-status.ts",
  "web/src/App.tsx",
  "web/src/Navigation.tsx",
  "web/src/action-button.tsx",
  "web/src/assets.d.ts",
  "web/src/away.tsx",
  "web/src/bar-place.ts",
  "web/src/by-day.ts",
  "web/src/by-time.ts",
  "web/src/client-name.ts",
  "web/src/command-text.tsx",
  "web/src/components/",
  "web/src/counts.tsx",
  "web/src/day.ts",
  "web/src/decision-groups.ts",
  "web/src/design-tokens.ts",
  "web/src/failed.ts",
  "web/src/focus-keeper.tsx",
  "web/src/fonts.css",
  "web/src/fonts/",
  "web/src/link-target.ts",
  "web/src/main.tsx",
  "web/src/narrow.ts",
  "web/src/places.ts",
  "web/src/related.css",
  "web/src/related.tsx",
  "web/src/styles.css",
  "web/src/test-board.ts",
  "web/src/test-fetch.ts",
  "web/src/test-media.ts",
  "web/src/test-passkey.ts",
  "web/src/test-select.ts",
  "web/src/theme.ts",
  "web/src/tokens.css",
  "web/src/track-choices.ts",
  "web/src/track-names.tsx",
  "web/src/unsaved.ts",
  "web/src/usePoll.ts",
  "web/src/views/Activity.tsx",
  "web/src/views/Design.tsx",
  "web/src/views/Improve.tsx",
  "web/src/views/More.tsx",
  "web/src/views/Now.tsx",
  "web/src/views/Shipped.tsx",
  "web/src/views/System.tsx",
  "web/src/views/ThemeRow.tsx",
  "web/src/views/activity.css",
  "web/src/views/authorize.css",
  "web/src/views/design-components.tsx",
  "web/src/views/design.css",
  "web/src/views/health-groups.ts",
  "web/src/views/health.css",
  "web/src/views/health/",
  "web/src/views/improve.css",
  "web/src/views/improve/",
  "web/src/views/inbox.css",
  "web/src/views/memory.css",
  "web/src/views/more.css",
  "web/src/views/now/",
  "web/src/views/sessions.css",
  "web/src/views/shipped.css",
  "web/src/views/updates.css",
  "docs/",
  "changes/",
  "api/",
  "test/",
  "web/e2e/",
  "README.md",
  "SPEC.md",
  "SECURITY.md",
  "LICENSE",
];

/** The web app keeps its tests beside its code; one in a folder that always asks still asks. Their helpers are sorted like any other file. */
const WEB_TEST = /^web\/src\/.*\.test\.tsx?$/;

/** Every file git tracks in the repo, as a path from its top folder. */
async function tracked(): Promise<string[]> {
  const listed = await runProcess("git", ["-C", ROOT, "ls-files", "-z"]);
  expect(listed.code, listed.stderr).toBe(0);
  return listed.stdout.split("\0").filter((path) => path !== "");
}

const asks = (path: string) => matchesAny(path, TRIAGE_ALWAYS_ASK) || isSensitive(KLYRO_REPO, path, []);
const covers = (entry: string, path: string) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry);
const mayMerge = (path: string) => WEB_TEST.test(path) || MAY_MERGE.some((entry) => covers(entry, path));

describe("the files that always ask in a pull request of the triage", () => {
  it("are exactly these, and each entry names a file that is there", async () => {
    expect(TRIAGE_ALWAYS_ASK).toEqual([
      "src/pipeline/**",
      "src/decisions/**",
      "src/codehost/**",
      "src/github/**",
      "src/identity/**",
      "src/crypto/**",
      "src/quality/**",
      "src/tracker/**",
      "src/tracks/**",
      "src/commands/checks.ts",
      "src/commands/decisions.ts",
      "src/gates.ts",
      "src/config.ts",
      "src/settings.ts",
      "src/owner-only.ts",
      "src/cli.ts",
      "src/context.ts",
      "src/sessions/triage-change.ts",
      "src/plugin/**",
      "plugin/**",
      "src/web/server.ts",
      "src/web/remote.ts",
      "src/web/signing-keys.ts",
      "src/web/shared-admin.ts",
      "src/web/admin.ts",
      "src/web/api.ts",
      "src/web/actions.ts",
      "src/secret-store/**",
      "src/egress/**",
      "src/remote/**",
      "src/key-relay/**",
      "src/janitor/**",
      "src/install.ts",
      "src/sessions/service.ts",
      "src/web/signin.ts",
      "src/web/oauth.ts",
      "src/web/mcp.ts",
      "src/web/terminal.ts",
      "src/mcp/**",
      "src/environments/**",
      "src/platform/**",
      "src/sessions/credential-files.ts",
      "src/sessions/safe-read.ts",
      "src/linear/**",
      "src/autoupdate.ts",
      "src/exec.ts",
      "src/bin.ts",
      "src/secrets.ts",
      "src/no-echo.ts",
      "src/fsutil.ts",
      "src/paths.ts",
      "src/paths-inside.ts",
      "src/verify.ts",
      "src/updates.ts",
      "src/drafts/**",
      "src/commands/secret.ts",
      "src/commands/env.ts",
      "src/commands/identity.ts",
      "src/commands/remote.ts",
      "src/commands/repo-trust.ts",
      "src/commands/linear.ts",
      "src/commands/mcp.ts",
      "src/commands/egress.ts",
      "src/commands/runtimes.ts",
      "src/commands/pipeline.ts",
      "src/commands/sessions.ts",
      "src/sessions/own-change.ts",
      "src/sessions/own-artifact.ts",
      "src/sessions/worker-self.ts",
      "src/sessions/new-file.ts",
      "src/sessions/follow-up.ts",
      "src/sessions/report.ts",
      "src/sessions/git.ts",
      "src/sessions/registry.ts",
      "src/sessions/restore.ts",
      "src/sessions/launch-record.ts",
      "src/sessions/screen-redact.ts",
      "src/sessions/triage-issue.ts",
      "src/web/merge-answer.ts",
      "src/commands/session-texts.ts",
      "src/sessions/tmux.ts",
      "src/commands/tracks.ts",
      "src/commands/extras.ts",
      "src/refs.ts",
      "src/memory.ts",
      "web/src/session.ts",
      "web/src/signed-config.ts",
      "src/sessions/brief-checkout.ts",
      "src/commands/briefs.ts",
      "web/src/passkey.ts",
      "web/src/run-action.ts",
      "web/src/action-dialog.tsx",
      "web/src/action-specs.tsx",
      "web/src/identity.tsx",
      "web/src/api.ts",
      "web/src/views/SignIn.tsx",
      "web/src/views/Authorize.tsx",
      "web/src/views/PasskeyNotice.tsx",
      "web/src/views/Inbox.tsx",
      "web/src/views/inbox/**",
      "web/src/views/settings/**",
      "web/src/views/Admin.tsx",
      "web/src/views/Settings.tsx",
      "web/src/views/Roles.tsx",
      "web/src/views/Memory.tsx",
      "web/src/views/Health.tsx",
      "web/src/views/Updates.tsx",
      "web/src/live.ts",
      "web/src/views/terminal/**",
      "web/*",
      "web/public/**",
      "website/**",
      "vitest.config.ts",
      "tsconfig.json",
      "tsconfig.build.json",
      ".klyro/**",
      ".nvmrc",
      ".gitignore",
      "AGENTS.md",
      "src/text.ts",
      "src/shown.ts",
      "src/commands/comment-lines.ts",
      "src/commands/issue-text.ts",
      "src/commands/drafts.ts",
      "src/sessions/canary.ts",
      "src/web/schemas.ts",
      "src/web/schemas-admin.ts",
      "src/web/schemas-actions.ts",
      "src/web/schemas-terminal.ts",
      "src/web/schemas-drafts.ts",
      "src/web/shared-actions.ts",
      "src/patterns.ts",
      "src/tickets/**",
      "src/triage-start.ts",
      "src/roles.ts",
      "src/commands/roles.ts",
      "src/commands/findings.ts",
      "src/commands/changes.ts",
      "src/commands/memory.ts",
      "src/findings-promote.ts",
      "src/snapshot.ts",
      "src/sessions/handoff.ts",
      "src/reload.ts",
      "src/web/shared.ts",
      "src/web/shared-key-label.ts",
      "src/web/shared-linear-key.ts",
      "src/sessions/wait-review.ts",
      "src/sessions/wait.ts",
      "src/sessions/failures.ts",
      "src/commands/job-log.ts",
      "src/findings.ts",
      "src/triage-trouble.ts",
      "src/agent-frontmatter.ts",
      "src/commands/overlaps.ts",
      "src/web/activity-view.ts",
      "src/run-folder.ts",
      "src/web/runtime-checks.ts",
      "src/web/schemas-environments.ts",
      "src/doctor.ts",
      "src/activity-log.ts",
      "src/terminal-activity.ts",
      "src/web/activity.ts",
      "src/lock.ts",
      "src/events/bus.ts",
      "src/setup/wizard.ts",
      "src/web/views.ts",
      "src/web/shared-settings-help.ts",
      "src/push/phones.ts",
      "src/web/shared-push.ts",
      "src/sessions/sign-in-terminal.ts",
      "src/web/runtime-sign-ins.ts",
      "web/src/views/studio/**",
      "web/src/draft-api.ts",
      "web/src/visible-text.ts",
      "src/sessions/author-commands.ts",
      "test/always-ask.test.ts",
    ]);
    const files = await tracked();
    const gone = TRIAGE_ALWAYS_ASK.filter((entry) => !files.some((path) => matchesAny(path, [entry])));
    expect(gone).toEqual([]);
  });

  it("leave no file git tracks that nobody decided about", async () => {
    const unknown = (await tracked()).filter((path) => !asks(path) && !mayMerge(path));
    expect(
      unknown,
      "With selfImprovement.autoMerge on, a triage pull request that changes only these files would merge without asking. If one guards the machine, a secret, a device or these merges, or decides what a session is told, what its commands refuse, what the web API accepts, what makes a brief count as ready or how the page has the owner sign, or shows or records what was loosened, keeps Klyro's state and events whole or sets up what a machine runs, add it to TRIAGE_ALWAYS_ASK in src/pipeline/sensitive-paths.ts and to the list pinned in this test. If not, add it to MAY_MERGE in this test.",
    ).toEqual([]);
  });

  it("are not named as what may merge, alone or in a whole folder, and nothing named so is gone", async () => {
    const files = (await tracked()).filter((path) => path !== "test/always-ask.test.ts");
    const wrong = MAY_MERGE.filter((entry) => {
      const covered = files.filter((path) => covers(entry, path));
      return covered.length === 0 || covered.some(asks);
    });
    expect(wrong, "Take these out of MAY_MERGE: the file is gone, or it asks. For a folder that holds one that asks, name its other files one by one.").toEqual([]);
  });

  it("are never a whole folder under src/ in what may merge, so a new file there needs a decision", () => {
    expect(MAY_MERGE.filter((entry) => entry.startsWith("src/") && entry.endsWith("/"))).toEqual([]);
  });
});

describe("the files of Klyro's repo that reach no other install", () => {
  it("are exactly these, read narrowly", () => {
    expect(NO_INSTALL_RUNS).toEqual(["test/**", "web/e2e/**", "web/src/**/*.test.ts", "web/src/**/*.test.tsx", "changes/**", "SPEC.md"]);
    for (const path of ["docs/a.md", "docs/assets/logo.png", "README.md", "spec.md", "Test/a.ts", "sub/SPEC.md", "test/.x", "src/a.test.ts", "web/src/a.ts"]) expect(mayReachInstalls(path), path).toBe(true);
  });

  it("are imported by nothing an install builds", async () => {
    const files = await tracked();
    const known = new Set(files);
    const built = files.filter((path) => /^(src|web\/src)\/.*\.(ts|tsx|css)$|^web\/[^/]+\.(ts|html)$/.test(path) && !WEB_TEST.test(path));
    const texts = await Promise.all(built.map(async (path) => [path, await readFile(join(ROOT, path), "utf8")] as const));
    const relative = texts.flatMap(([path, text]) =>
      [...text.matchAll(/["'(](\.{1,2}\/[^"'()\s?]+)/g)].flatMap(([, to = ""]) => {
        const at = posix.join(posix.dirname(path), to);
        return [at, at.replace(/\.js$/, ".ts"), at.replace(/\.js$/, ".tsx"), `${at}.ts`, `${at}.tsx`];
      }),
    );
    // The two targets an install runs name their files from the repo's top folder.
    const build = await readFile(join(ROOT, "build.ts"), "utf8");
    const targets = ["compile", "ui"].map((name) => new RegExp(`^  ${name} = target\\(\\)[^]*?^    \\}\\);$`, "m").exec(build)?.[0] ?? "");
    const named = targets.flatMap((text) => [...text.matchAll(/"(?:\.\/)?([^"\s]+)"/g)].map(([, path = ""]) => path));
    const used = [...new Set([...relative, ...named])].filter((path) => known.has(path));
    // The scan sees an image from outside the web app, and what each target names.
    expect(used).toEqual(expect.arrayContaining(["docs/assets/logo.png", "tsconfig.build.json", "web/vite.config.ts"]));
    expect(used.filter((path) => !mayReachInstalls(path))).toEqual([]);
  });
});
