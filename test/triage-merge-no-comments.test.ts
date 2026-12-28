// selfImprovement.autoMerge on a code host that cannot comment (src/pipeline/triage-changes.ts):
// the record of a merge is a comment, so without one nothing merges.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { trackRegistry } from "../src/context.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { SETTLE_MS } from "../src/pipeline/merge-rules.js";
import { emptyState } from "../src/pipeline/state.js";
import { followTriageChanges, type TriageChangesDeps } from "../src/pipeline/triage-changes.js";
import { TriageTrouble } from "../src/triage-trouble.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, tempPaths } from "./helpers.js";

const PR = "o/k#7";

/** Follows a ready pull request of the triage until it has settled, on a host that comments or not. */
async function follow(comments: boolean) {
  const gh = new FakeGitHub();
  gh.addPull(PR, { headRefName: "fix/cause" });
  gh.addIssue(PR);
  const paths = await tempPaths();
  const { stateDir } = paths;
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "triage-changes.json"), JSON.stringify({ version: 1, changes: [{ change: PR, at: "2026-12-10T11:00:00.000Z", by: "triage" }] }));
  const clock = new FakeClock();
  const host = new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} }));
  const registry = trackRegistry(paths);
  const store = new DecisionStore({ dir: join(stateDir, "decisions"), clock });
  const passkeys = new PasskeyStore(join(stateDir, "passkey.json"));
  const events = new EventBus({ dir: join(stateDir, "events"), clock });
  const pulls: TriageChangesDeps["pulls"] = {
    linked: (ticket) => host.changesClosing(ticket),
    body: async () => "",
    merge: (pull, sha) => host.merge(pull, sha),
    closeIssue: async () => {},
    files: (pull) => host.changeFiles(pull),
    origin: (pull, read) => host.changeOrigin(pull, read),
    inFull: (pull) => host.changeInFull(pull),
    viewer: () => host.owner(),
    ...(comments ? { comment: (pull, body) => host.commentOnChange(pull, body) } : {}),
  };
  const deps: TriageChangesDeps = {
    pulls,
    registry,
    inbox: new Inbox({ store, passkeys, registry, events, blindPick: async () => ({ state: "failed", error: "off" }), url: "http://localhost/inbox", now: () => clock.now() }),
    stateDir,
    clock,
    triageRepo: "o/k",
    triageMergeRules: async () => ({ autoMerge: true, updatesFromBranch: false }),
  };
  const state = emptyState();
  const notes: string[] = [];
  const viewer = await host.owner();
  for (const wait of [0, SETTLE_MS]) {
    clock.advance(wait);
    await followTriageChanges(deps, { state, trouble: await TriageTrouble.open(deps), viewer, fresh: new Set(), act: () => {}, note: (line) => notes.push(line), save: async () => {} });
  }
  return { merges: gh.merges.length, comments: gh.issue(PR).comments.length, notes: notes.join("\n") };
}

it("a code host that cannot comment stops the merge, and one that can does not", async () => {
  const without = await follow(false);
  expect(without).toMatchObject({ merges: 0, comments: 0 });
  expect(without.notes).toContain("this code host cannot post comments");
  expect(await follow(true)).toMatchObject({ merges: 1, comments: 1 });
});
