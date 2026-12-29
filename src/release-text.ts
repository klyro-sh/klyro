import type { FetchResult, ReleaseResult } from "./release.js";
import { quoted, type UnavailableCode } from "./release-git.js";

/**
 * What the owner reads about a result of the release check: one sentence per
 * result, the same in every reader, which ends with a next step.
 */

/** Where a sentence's next step takes place. */
export interface SentenceContext {
  readonly root: string;
  /** The installed commit. */
  readonly head: string;
  /** The tracked branch, such as `origin/main`. */
  readonly upstream: string;
}

/** What a sentence can be about: a result of the resolver, or a fetch that failed. */
export type Told = ReleaseResult | Extract<FetchResult, { readonly fetched: false }>;

/**
 * The one sentence for a result on the channel `release`, which every reader
 * shows. It ends with a next step that can work for its reason.
 */
export function releaseSentence(result: Told, context: SentenceContext): string {
  if ("fetched" in result) return fetchSentence(result, context);
  switch (result.kind) {
    case "target":
      return `the signed release ${releaseName(result)}, signed by ${result.principal} (${result.fingerprint}), is ready; install it in System > Updates or with \`klyro update\``;
    case "none":
      return `no signed release newer than ${shortId(context.head)}; wait for the next one, or follow ${context.upstream}, where Klyro checks no signatures: klyro config set updates.channel branch`;
    case "refused":
      return `the release ${result.tag} is refused: ${result.reason}; ${refusedStep(result, context)}`;
    case "untrusted":
      return `the release ${releaseName(result)} is signed, but the installed version lists no key to trust; run \`klyro update\` in a terminal, which shows the fingerprints of its keys and asks whether to trust them`;
    case "unavailable":
      return `the releases cannot be checked: ${result.reason}; ${UNAVAILABLE_STEP[result.code]}`;
  }
}

/** `v1.2.3 (abc1234)`. */
export function releaseName({ tag, commit }: { readonly tag: string; readonly commit: string }): string {
  return `${tag} (${shortId(commit)})`;
}

function shortId(commit: string): string {
  return commit.slice(0, 7);
}

function refusedStep({ tag, code }: Extract<ReleaseResult, { readonly kind: "refused" }>, context: SentenceContext): string {
  switch (code) {
    case "bad-tag":
      return `a higher good release takes its place; or ${compareStep(tag, context)}`;
    case "unlisted-key":
      return "this install may have skipped the release that brought the key: docs/releasing.md says how to catch up by hand";
    case "not-on-branch":
      return `the clone tracks ${quoted(context.upstream)}, and must track the branch the releases are cut from: check out that branch, then check again`;
    case "not-ahead":
      return "wait for a higher release";
  }
}

const UNAVAILABLE_STEP: Readonly<Record<UnavailableCode, string>> = {
  tools: "install or update both, then check again",
  "no-answer": "see that git and ssh-keygen run and answer on this machine, then check again",
  shallow: "then check again",
  "no-upstream": "check out main, then check again",
  "installed-signers": "docs/releasing.md says how to move by hand to a version whose list can be used",
  "release-signers": "wait for a higher release",
  "temp-file": "make room in Klyro's state folder or let Klyro write there, then check again",
  "git-failed": "run `git fsck` in the clone, repair what it names, then check again",
};

/** Such a name can stand in a command as it is: nothing in it means anything to a shell, and it is no option. */
const PLAIN_TAG = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** How to tell which of two tags is the real one, and to drop the clone's. The command is shown only for a plain name. */
function compareStep(tag: string, { root }: SentenceContext): string {
  const remove = PLAIN_TAG.test(tag) ? `run \`git tag -d ${tag}\` in ${root}` : `delete it in ${root}`;
  return `compare it with the releases on GitHub, and if it is gone or differs there, ${remove} and check again`;
}

function fetchSentence(result: Extract<FetchResult, { readonly fetched: false }>, context: SentenceContext): string {
  const { rejectedTag, offline, reason } = result;
  // The fetch fails for as long as the two differ, so a higher release helps only once the remote's tag is gone.
  if (rejectedTag !== undefined) {
    return `the tag ${quoted(rejectedTag)} in this clone differs from the remote's; a higher good release takes its place once the remote's is deleted; or ${compareStep(rejectedTag, context)}`;
  }
  return `${reason}; ${offline === true ? "check the connection" : "fix what git reports"}, then check again`;
}
