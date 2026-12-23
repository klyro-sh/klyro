# Adding a provider

Klyro reaches trackers and code hosts only through interfaces, and adding a provider means implementing them and passing their contract suites. GitHub Issues is the default tracker. [Linear](../README.md#linear-tracker-adapter) is an optional tracker for one mapped team. GitHub hosts the code and pull requests for both. AI runtimes have their own guide, [docs/runtimes.md](runtimes.md).

## The interfaces

- `Tracker` in `src/tracker/tracker.ts`: where tracks and tickets live, and the one way Klyro reads and writes them.
- `CodeHost` in `src/codehost/codehost.ts`: where a ticket's changes live, are reviewed, checked and merged.
- `RepoAccess` in `src/codehost/access.ts`: how Klyro reaches a code host's repos outside its API: the host's CLI, git credentials and URLs for clones and fetches, the push-access check and the CLI's sign-in.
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

Call each from the provider's own test file with a world that seeds tickets and changes. Fake the provider's transport as `test/fake-github.ts` fakes GitHub's, so no case reaches the network. `test/tracker-contract.test.ts` and `test/codehost-contract.test.ts` are the GitHub runs to copy. Run the suites with:

```
./zuke test
```

The code host suite covers reads only for now: the owner, the changes that close a ticket, one change, its files and its CI run.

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
