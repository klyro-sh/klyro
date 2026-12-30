# Adding a provider

Klyro reaches trackers and code hosts only through interfaces, and adding a provider means implementing them and passing their contract suites. GitHub Issues is the default tracker. [Linear](../README.md#linear-tracker-adapter) is an optional tracker for one mapped team. GitHub hosts the code and pull requests for both. AI runtimes have their own guide, [docs/runtimes.md](runtimes.md).

## The interfaces

- `Tracker` in `src/tracker/tracker.ts`: where tracks and tickets live, and the one way Klyro reads and writes them.
- `CodeHost` in `src/codehost/codehost.ts`: where a ticket's changes live, are reviewed, checked and merged.
- `RepoAccess` in `src/codehost/access.ts`: how Klyro reaches a code host's repos outside its API: the host's CLI, git credentials and URLs for clones and fetches, the read-only checkout behind `klyro brief checkout`, the push- and read-access checks and the CLI's sign-in.
- `RefCodec` in `src/refs.ts`: what a provider knows about its keys: parsing ticket and change text, identity, repository, links and the line that closes a ticket.

GitHub's implementations are `src/github/tracker.ts`, `src/github/codehost.ts`, `src/github/repo-access.ts` and `src/github/refs.ts`.

## Register it

- Add the id to `PROVIDER_IDS`, or to `TRACKER_IDS` when it only holds tickets, and its codec to `CODECS` in `src/refs.ts`.
- Add the tracker to `createTrackers` in `src/tracker/registry.ts`.
- Add the code host to `createCodeHosts` in `src/codehost/registry.ts`.
- Add the repo access to `repoAccess` in `src/codehost/access.ts`.

A tracker also gets an entry in each table keyed by tracker id. The type check fails until every one is there:

- `MARKS` in `src/tracker/marks.ts`: how it shows Klyro's state on a ticket.
- `TRAITS` in `src/tracker/traits.ts`: where Klyro works differently with it.
- `CLOSINGS` in `src/tracker/closings.ts`: which of its tickets a change's title and body close.
- `CODE_HOST_OF` in `src/codehost/registry.ts`: the code host its tickets' changes are on.
- `PROVIDER_CHECKS` in `src/doctor.ts`: the doctor check of its sign-in and settings.

For a tracker whose changes are on GitHub, implement `TicketLinks` (`src/github/pulls.ts`), which names the pull requests that may close a ticket and says which do, and pass it to the GitHub code host in `createCodeHosts`.

Config's `providers.tracker` also accepts `linear` with a `providers.linear` mapping. Both registries get the mapping and the owner-only key as a `LinearSetup` (`src/linear/config.ts`), read when a method is first called for a Linear ticket. The code host settings `providers.codeHost` and `providers.repoCodeHosts` still accept only GitHub. See `src/linear/tracker.ts` for issue operations. The GitHub code host reads pull requests by number and imports nothing from `src/linear`: `src/linear/attachments.ts` names the candidates and says which of them close an issue, by the words `src/linear/closing.ts` finds.

## Pass the contract suites

- `trackerContract` in `test/tracker-contract.ts`.
- `codeHostContract` in `test/codehost-contract.ts`.

Call each from the provider's own test file with a world that seeds tickets and changes. Fake the provider's transport as `test/fake-github.ts` fakes GitHub's, so no case reaches the network. `test/tracker-contract.test.ts` and `test/codehost-contract.test.ts` hold the GitHub runs to copy. Run the suites with:

```
./zuke test
```

`test/fake-codehost.ts` is a whole code host in memory, which passes the same suite. Read it as an example of all that a code host must give, without a transport. It is for tests only and is not registered.

The code host suite covers every method of `CodeHost`. The cases of an optional method pass on a host that lacks it.

A tracker's world must be able to put a comment on a ticket as another account, which `readConversation` then gives under that account's name.

It must also be able to change a ticket's body as another account, and to say whether the tracker gives the text of each edit. Where it does, `readBodyHistory` gives each text with its editor; where it does not, the list of edits is empty, and Klyro counts every change of an approved section as somebody's it does not know.

A code host's world must be able to lose the answer to the next write, which still takes effect, and to refuse the next write with a reason. A write that `CodeHost` says is sent once must then stand exactly once and fail with a `ChangeWriteUnconfirmedError`, or change nothing and fail with another error.

For the reads, the world must also be able to:

- give a change a review decision, a history of reviews, conversation comments that somebody edited, and review threads with replies or with more comments than the host gives;
- say whether the signed-in account may merge a change past the branch rules;
- hide a conversation comment or a review, and give a review a text;
- give an open change a title, the time it was opened, an author whose account is deleted, and a head in a fork or in a repo that is gone;
- say that a reviewer is a bot, has no write access or has a deleted account, and that the host has more reviewers than one read takes;
- name a repo's default branch, put rules on it, and make a part of those rules unreadable;
- make the changes of one ticket unreadable;
- for a host with the optional CI reads, put runs and artifacts in a repo, serve an artifact's bytes piece by piece, count the pieces taken, hold the rest back, and make a download fail before it starts, midway or with a refusal.

The suite itself sets rules that the interface's comments do not say:

- The error of a refused write holds the reason the host gave.
- A status description that is too long is cut to a beginning that ends with `…`, not refused.
- `findingThreads` leaves out a thread that has more comments than the host gives, as a later comment could change what the thread says.
- While a change's last commit is not its head, its combined checks read `pending` and its statuses are empty.
- Of several rules on a branch, the highest number of approvals and of status checks counts, not the sum. A part of the rules that cannot be read is reported in `classicUnreadable`, whatever its kind.
- Logins are compared without letter case where the change's author is left out.
- A change's link is `changeUrl` of its ref, and a CI run's link is one that `changeRunUrl` accepts, both in `src/refs.ts`.

## Keep the boundaries

- `test/tracker-boundary.test.ts`: only the GitHub tracker imports GitHub's issue calls, and callers reach a tracker through the registry.
- `test/codehost-boundary.test.ts`: only the GitHub code host imports GitHub's pull request and Actions calls, and it keeps their rules on merges, statuses, authors and approvals.
- `test/provider-boundary.test.ts`: only the GitHub code host and tracker import the token, branch protection and read cache modules, and only modules inside src/github import the client.
- `test/github-host-boundary.test.ts`: outside src/github, no source file names a github.com address.
- `test/gh-boundary.test.ts`: outside src/github, no source file starts `gh` or names its git credential helper.

A new provider's own modules get a boundary test like these.

## Before you open the PR

1. Implement the relevant interfaces. A tracker needs `Tracker` and a ref codec. A code host needs `CodeHost` and `RepoAccess`.
2. Register the codec and the supported roles. For a tracker using an existing code host, connect the tracker’s PR lookup to that host with a `TicketLinks`.
3. Run `trackerContract` for trackers and `codeHostContract` for code hosts, with the transport faked.
4. Add a boundary test for its own modules, and keep the existing ones green.
5. Run `./zuke`.
