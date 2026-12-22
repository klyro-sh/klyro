# Adding a provider

Klyro reaches trackers and code hosts only through interfaces, and adding a provider means implementing them and passing their contract suites. GitHub Issues and GitHub are the only implementations today. AI runtimes have their own guide, [docs/runtimes.md](runtimes.md).

## The interfaces

- `Tracker` in `src/tracker/tracker.ts`: where tracks and tickets live, and the one way Klyro reads and writes them.
- `CodeHost` in `src/codehost/codehost.ts`: where a ticket's changes live, are reviewed, checked and merged.
- `RepoAccess` in `src/codehost/access.ts`: how Klyro reaches a code host's repos outside its API: the host's CLI, git credentials and URLs for clones and fetches, the push-access check and the CLI's sign-in.
- `RefCodec` in `src/refs.ts`: what a provider knows about its keys: parsing ticket and change text, identity, repository and links.

GitHub's implementations are `src/github/tracker.ts`, `src/github/codehost.ts`, `src/github/repo-access.ts` and `src/github/refs.ts`.

## Register it

- Add the id to `PROVIDER_IDS` and its codec to `CODECS` in `src/refs.ts`.
- Add the tracker to `createTrackers` in `src/tracker/registry.ts`.
- Add the code host to `createCodeHosts` in `src/codehost/registry.ts`.
- Add the repo access to `repoAccess` in `src/codehost/access.ts`.

Config's `providers.tracker`, `providers.codeHost` and `providers.repoCodeHosts` accept any id in `PROVIDER_IDS` (`src/config.ts`). Today both registries take a GitHub client, so the first provider added after GitHub must also change their signatures (klyro-sh/klyro#161).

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

1. Implement `Tracker`, `CodeHost`, `RepoAccess` and `RefCodec` for the provider.
2. Register it in `PROVIDER_IDS`, `CODECS`, `createTrackers`, `createCodeHosts` and `repoAccess`.
3. Run `trackerContract` and `codeHostContract` against it, with its transport faked.
4. Add a boundary test for its own modules, and keep the existing ones green.
5. Run `./zuke`.
