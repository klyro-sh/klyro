// The files whose change makes a pull request of the triage ask while selfImprovement.autoMerge is on:
// TRIAGE_ALWAYS_ASK in src/pipeline/sensitive-paths.ts, pinned here, and that no file under src/ slips past it unnoticed.
// This file is on that list itself, so a pull request that adds its own new file to MAY_MERGE asks.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KLYRO_REPO, TRIAGE_ALWAYS_ASK, isSensitive, matchesAny } from "../src/pipeline/sensitive-paths.js";

const ROOT = join(import.meta.dirname, "..");

/**
 * Files under src/ on neither list: a pull request of the triage that changes
 * only these merges without asking. An entry that ends in a slash is a whole
 * folder, in which nothing is on a list.
 */
const MAY_MERGE: readonly string[] = [
  "src/activity-log.ts",
  "src/agent-frontmatter.ts",
  "src/away.ts",
  "src/batch.ts",
  "src/changelog.ts",
  "src/chat-questions.ts",
  "src/clock.ts",
  "src/commands/admin.ts",
  "src/commands/briefs.ts",
  "src/commands/changes.ts",
  "src/commands/comment-lines.ts",
  "src/commands/egress.ts",
  "src/commands/env.ts",
  "src/commands/extras.ts",
  "src/commands/findings.ts",
  "src/commands/identity.ts",
  "src/commands/io.ts",
  "src/commands/issue-text.ts",
  "src/commands/janitor.ts",
  "src/commands/job-log.ts",
  "src/commands/linear.ts",
  "src/commands/local-ask.ts",
  "src/commands/mcp.ts",
  "src/commands/memory.ts",
  "src/commands/overlaps.ts",
  "src/commands/pipeline.ts",
  "src/commands/remote.ts",
  "src/commands/repo-trust.ts",
  "src/commands/roles.ts",
  "src/commands/runtimes.ts",
  "src/commands/secret.ts",
  "src/commands/sessions.ts",
  "src/commands/tracks.ts",
  "src/commands/verify.ts",
  "src/comments.ts",
  "src/confirm.ts",
  "src/doctor.ts",
  "src/drafts/",
  "src/events/",
  "src/findings-promote.ts",
  "src/findings.ts",
  "src/friction.ts",
  "src/fsutil.ts",
  "src/helper-runs.ts",
  "src/job-failures.ts",
  "src/linear/attachments.ts",
  "src/linear/client.ts",
  "src/linear/closing.ts",
  "src/linear/config.ts",
  "src/linear/connect.ts",
  "src/linear/doctor.ts",
  "src/linear/operations.ts",
  "src/linear/refs.ts",
  "src/linear/tracker.ts",
  "src/linear/visible-lines.ts",
  "src/local-time.ts",
  "src/lock.ts",
  "src/memory-digest-types.ts",
  "src/memory-digest.ts",
  "src/memory.ts",
  "src/no-echo.ts",
  "src/once.ts",
  "src/paths-inside.ts",
  "src/paths.ts",
  "src/patterns.ts",
  "src/refs.ts",
  "src/refusal.ts",
  "src/reload.ts",
  "src/role-error.ts",
  "src/roles.ts",
  "src/root.ts",
  "src/scorecard.ts",
  "src/secrets.ts",
  "src/session-runtimes.ts",
  "src/sessions/activity-states.ts",
  "src/sessions/activity.ts",
  "src/sessions/api-errors.ts",
  "src/sessions/brief-checkout.ts",
  "src/sessions/failures.ts",
  "src/sessions/follow-up.ts",
  "src/sessions/git.ts",
  "src/sessions/handoff.ts",
  "src/sessions/launch-record.ts",
  "src/sessions/launched-with.ts",
  "src/sessions/new-file.ts",
  "src/sessions/own-artifact.ts",
  "src/sessions/own-change.ts",
  "src/sessions/registry.ts",
  "src/sessions/report.ts",
  "src/sessions/restore.ts",
  "src/sessions/screen-redact.ts",
  "src/sessions/slots.ts",
  "src/sessions/tmux-control.ts",
  "src/sessions/tmux.ts",
  "src/sessions/triage-hold-reasons.ts",
  "src/sessions/triage-issue.ts",
  "src/sessions/wait-review.ts",
  "src/sessions/wait.ts",
  "src/sessions/within-time.ts",
  "src/sessions/worker-self.ts",
  "src/settings-explain.ts",
  "src/setup/",
  "src/shown.ts",
  "src/snapshot.ts",
  "src/stdin.ts",
  "src/terminal-activity.ts",
  "src/text.ts",
  "src/tickets/",
  "src/token-cost.ts",
  "src/triage-cost.ts",
  "src/triage-held.ts",
  "src/triage-start.ts",
  "src/triage-trouble.ts",
  "src/updates.ts",
  "src/verify.ts",
  "src/version.ts",
  "src/web/activity-view.ts",
  "src/web/activity.ts",
  "src/web/feed.ts",
  "src/web/merge-answer.ts",
  "src/web/needs.ts",
  "src/web/open-sessions.ts",
  "src/web/pages.ts",
  "src/web/schema-checks.ts",
  "src/web/schemas-actions.ts",
  "src/web/schemas-admin.ts",
  "src/web/schemas-terminal.ts",
  "src/web/schemas.ts",
  "src/web/shared-actions.ts",
  "src/web/shared-activity.ts",
  "src/web/shared-key-label.ts",
  "src/web/shared-linear-connect.ts",
  "src/web/shared-linear-key.ts",
  "src/web/shared-role-help.ts",
  "src/web/shared-settings-help.ts",
  "src/web/shared.ts",
  "src/web/stderr.ts",
  "src/web/views.ts",
];

/** Every file under src/, as a path from the repo's top folder. */
async function sources(): Promise<string[]> {
  const entries = await readdir(join(ROOT, "src"), { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(ROOT.length + 1)).sort();
}

const asks = (path: string) => matchesAny(path, TRIAGE_ALWAYS_ASK) || isSensitive(KLYRO_REPO, path, []);
const covers = (entry: string, path: string) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry);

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
      "plugin/agents/**",
      "plugin/skills/triage/**",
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
      "src/linear/key.ts",
      "src/autoupdate.ts",
      "src/exec.ts",
      "src/bin.ts",
      "test/always-ask.test.ts",
    ]);
    const gone: string[] = [];
    for (const entry of TRIAGE_ALWAYS_ASK) {
      const found = entry.endsWith("/**") ? await readdir(join(ROOT, entry.slice(0, -3))).then((names) => names.length > 0, () => false) : await stat(join(ROOT, entry)).then((s) => s.isFile(), () => false);
      if (!found) gone.push(entry);
    }
    expect(gone).toEqual([]);
  });

  it("leave no file under src/ that nobody decided about", async () => {
    const unknown = (await sources()).filter((path) => !asks(path) && !MAY_MERGE.some((entry) => covers(entry, path)));
    expect(
      unknown,
      "With selfImprovement.autoMerge on, a triage pull request that changes only these files would merge without asking. If one guards the machine, a secret, a device or these merges, add it to TRIAGE_ALWAYS_ASK in src/pipeline/sensitive-paths.ts and to the list pinned in this test. If not, add it to MAY_MERGE in this test.",
    ).toEqual([]);
  });

  it("are not named as what may merge, alone or in a whole folder, and nothing named so is gone", async () => {
    const files = await sources();
    const wrong = MAY_MERGE.filter((entry) => {
      const covered = files.filter((path) => covers(entry, path));
      return covered.length === 0 || covered.some(asks);
    });
    expect(wrong, "Take these out of MAY_MERGE: the file is gone, or it asks. For a folder that holds one that asks, name its other files one by one.").toEqual([]);
  });
});
