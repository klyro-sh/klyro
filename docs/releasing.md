# Releasing Klyro

For the owner. A release is a tag `vX.Y.Z` on `main`, signed with an SSH key that [`.github/allowed_signers`](../.github/allowed_signers) lists. Nobody else can make one, and no session or job does it for you. Pushing the tag starts the workflow that checks it and publishes the release ([after the push](#after-the-push)).

An install moves only to these releases unless it set `updates.channel` to `branch`: a tag you push reaches it at its next check. So a fix on `main` reaches installs only with a release, and one that matters needs a release soon. An install on `branch` follows the branch its clone tracks, where a release tag changes nothing.

## Let Klyro remind you

Klyro can tell you when a release is due. It is off until you name the repository, on the machine whose Klyro runs from a clone of it:

```bash
klyro config set releaseReminder.repo klyro-sh/klyro
klyro config set releaseReminder.afterDays 14     # the default
klyro config set releaseReminder.versionPullRequest true     # off by default
```

All three are also in Settings > Housekeeping. The hourly `daily` job then fetches the branch and the tags, and the Inbox shows one item while a release is due:

- no release signed by a key that `.github/allowed_signers` lists now was found;
- a merged changelog entry says `security: true` ([changes/README.md](../changes/README.md)) and is in no release;
- `afterDays` days have passed since the last release, and something has merged.

Under its buttons the item also shows what the release would bring, as of the last hourly check:

- the version to use, by the rule [below](#choose-the-commit-and-the-version), and whether `package.json` on `main` has it or a pull request must set it first, with a link to the one [Klyro opened](#let-klyro-open-the-version-pull-request);
- once `main` has that version, the newest commit to tag: one of the newest 20 on `main` that follows the last release, has the version and has green CI, macOS included. The item says how many later changes are not in it, and whether they add a security fix. Without such a commit it says how the full checks stand on the newest one. Klyro reads CI from GitHub with your sign-in; when it cannot, the item says so;
- the commands to get `main`, sign the tag, check it and push it, as below, with the version and the commit filled in and a Copy button on each. They show only with a commit to tag. Run them in a clone of your own, with the path of your own public key;
- a tag that is in Klyro's clone and not on GitHub, when it has the highest number: that number counts as used until you delete the tag there;
- the changelog entries merged since the last release, security fixes first. It lists 20 and counts the others.

The commands do not show while GitHub has a newer release tag on `main` that does not pass the check now, for example because its key left the list: an install may run that release, and checks the next one with its signers file. [Change who may sign](#change-who-may-sign) has the steps.

The item goes once the tag you pushed is found. "Not now" hides it for 7 days, or until another security fix merges. Klyro signs, creates and pushes no tag, and it writes nothing to GitHub unless you let it open the pull request below. When the check fails, for example because the clone tracks another repository, the item stays as it was, and System > Health names a step that keeps failing.

To turn it off: `klyro config set releaseReminder.repo null`.

### Let Klyro open the version pull request

With `releaseReminder.versionPullRequest` on, the hourly job opens the pull request that sets the version, while a release is due and `main` does not have its version yet. It does so with your sign-in, so the pull request is yours. It is off by default, and Settings asks for your passkey to change it.

- It comes from a new branch `version-X.Y.Z` with one commit on `main`, which is not signed. It sets the version in `package.json` and `package-lock.json` and adds `changes/version-X.Y.Z.md`; nothing else changes.
- The Inbox item links to it and says that it still has to merge. Look at its files and merge it on GitHub once its review and checks pass. Merging it releases nothing: you still sign and push the tag.
- Klyro opens one at a time, and never changes, closes or merges it. When the suggested version changes, close the open one, and the next check opens one for the new version.
- Klyro never writes to a branch that exists. When `version-X.Y.Z` is there without an open pull request of yours, the item says so: delete the branch so that Klyro makes a new one, or open a pull request from it. When you closed one and do not want another, leave its branch, press "Not now" or turn the setting off.
- When Klyro cannot set the version in the files, for example because the version in `package.json` is a pre-release, or when `main` moved or GitHub cannot be read, it opens none. The item says what you have to do, or the next check looks again.

## Before the first tag: limit who may create one

Do this once. The signature decides what is a release; this rule keeps anyone else with write access from starting the workflow or taking a version number.

1. On GitHub, open the repository's Settings > Rules > Rulesets and choose New ruleset > New tag ruleset.
2. Name it, set its enforcement to Active, and add the target pattern `v*`.
3. Turn on "Restrict creations" and "Restrict updates".
4. In the bypass list, add only the role or team that may cut a release, such as the repository's admins.

## Choose the commit and the version

- Before every tag, see that CI on that commit of `main` is green, macOS included: `gh run list --repo klyro-sh/klyro --branch main --commit <commit>`. The workflow of a release builds the commit but does not run its tests.
- Tag a commit that is on `main` on GitHub and that is later than the last release's commit. A tag on another branch, or on a commit that does not follow the installed one, is refused.
- The version is `vX.Y.Z`: three numbers, no leading zeros, nothing after them. `v1.0.0-rc.1` is not a release.
- The commit you tag has the new version, without the `v`, in its `package.json`: the pull request that sets it merges first. The release's SBOM and CBOM carry that version, and the check of a pushed tag (`./zuke releaseCheck`) refuses a tag whose commit has another. With `releaseReminder.versionPullRequest` on, [Klyro opens that pull request](#let-klyro-open-the-version-pull-request).
- Always take a new number, higher than every release cut before, deleted ones included. An install looks at the highest version only, and a release with a lower number than one it already has brings nothing.
- The reminder suggests the version in `package.json` on `main` when it is higher than every tag. Otherwise it raises the highest tag: the minor number when a merged changelog entry is a `feature` or a `change`, else the patch number. It never raises the major number. To choose that, or any other higher version, set it in `package.json`.

```bash
git fetch origin main
git log --oneline -5 origin/main
git ls-remote --tags origin 'v*'     # the versions on GitHub; a deleted one stays taken
```

## Check that the key can sign

The signing key is on a hardware card, and `ssh-keygen` reaches it through the SSH agent. Only the public key is a file on disk. The examples call it `~/.ssh/release.pub`; use your own path.

1. Connect the card and see that the agent offers the key:

   ```bash
   ssh-add -l
   ```

   One line must show the fingerprint of the key in `.github/allowed_signers`, today `SHA256:JlUUjtBl1HUj9VvGC3Kndl5uQhgOMBfFdyLfa+BJbL4` (RSA, 4096 bits). `ssh-keygen -lf ~/.ssh/release.pub` must show the same one.
2. See that it can sign. The card may ask for its PIN or a touch:

   ```bash
   ssh-add -T ~/.ssh/release.pub
   ```

   No output and exit code 0 means that it can.

## Sign the tag

Give the settings to this one command. Do not change your global git config or the clone's.

```bash
git -c gpg.format=ssh -c user.signingkey="$HOME/.ssh/release.pub" \
  tag -s v1.2.3 -m 'Klyro v1.2.3' <commit>
```

`user.signingkey` takes one of two forms:

- the path of the public key file, as above, which works from git 2.34;
- the key itself after `key::`, such as `-c user.signingkey='key::ssh-rsa AAAA...'`, which needs git 2.35.

## Check the tag before you push it

Check it against the signers file as committed in the last release, since that is the file an install checks it with. For the first release, take the file from the commit you tagged. A signers file of your own, or one with changes that are not committed, proves nothing here.

```bash
signers="$(mktemp)"
git show v1.2.2:.github/allowed_signers > "$signers"    # the last release; for the first one, v1.2.3 itself
git -c gpg.ssh.allowedSignersFile="$signers" verify-tag v1.2.3
git cat-file tag v1.2.3 | head -4
git merge-base --is-ancestor v1.2.3 origin/main && echo 'on main'
git merge-base --is-ancestor v1.2.2 v1.2.3 && echo 'follows v1.2.2'
rm "$signers"
```

- `verify-tag` must say `Good "git" signature for totollygeek` with the fingerprint above.
- The four lines must be `object` with the commit you chose, `type commit`, `tag v1.2.3` and `tagger`.
- The last two checks must print their lines. The first release has no `v1.2.2` to follow.

If anything differs, delete the local tag and start again. Nothing was pushed, so the number is still free:

```bash
git tag -d v1.2.3
```

## Push that one tag

```bash
git push origin refs/tags/v1.2.3
```

Never use `git push --tags`: it would push every tag in your clone.

## After the push

The push starts the [`release.yml`](../.github/workflows/release.yml) workflow of the tagged commit. Watch it under [Actions > Release](https://github.com/klyro-sh/klyro/actions/workflows/release.yml). It has three jobs:

1. **Check the tag:** `./zuke releaseCheck` checks the name, the signature against the signers file on `main`, that the commit is on `main`, and the version. A tag that fails publishes nothing.
2. **Build the release's files:** `./zuke releaseAssets` builds the commit and writes the files.
3. **Publish the release:** it makes sure that the tag is still the one that was checked and has no release yet, signs the build provenance, and publishes the release. Only this job may write, and it runs no code of the repository.

The release `v1.2.3` then holds four files:

| File | What it is |
| --- | --- |
| `klyro-v1.2.3-dist.sha256` | The SHA-256 of every file of the build. |
| `klyro-v1.2.3-sbom.cdx.json` | The packages it was built with (SBOM, CycloneDX). |
| `klyro-v1.2.3-cbom.cdx.json` | The cryptography Klyro uses (CBOM, CycloneDX). |
| `klyro-v1.2.3-provenance.sigstore.json` | The signed statement of which workflow built the other three, from which commit. GitHub's attestations API holds the same one. |

A tag on a commit from before `release.yml` came to `main` starts no workflow.

### When the workflow fails

Read the failed job first; its log names the reason.

- **An outside cause**, such as GitHub or the npm registry not answering: re-run the failed jobs.
- **"The tag already has a release or a draft":** a broken upload can leave a draft, and the workflow never deletes one. If it is a draft, delete it on the Releases page and re-run the failed jobs.
- **"The releases could not be listed":** GitHub did not answer, or its answer was not a list of releases. Nothing was published: re-run the failed jobs. If it fails again, the line above it is what `gh` said; fix the cause on `main` and tag a higher version.
- **Anything else:** fix it on `main` and tag a higher version.

A published release and its tag cannot be changed or replaced. Follow a bad one with a higher version. A tag without a release can still be deleted, as the next section says.

## When a pushed tag is wrong

Never move a pushed tag and never use its number again: a clone that fetched it keeps the old one, and its next fetch fails because the two differ.

1. If the tag has no release, delete it on GitHub: `git push origin --delete refs/tags/v1.2.3`. If it has one, both stay: go on with step 3.
2. Delete your own copy: `git tag -d v1.2.3`.
3. Release again with a higher version, such as `v1.2.4`.

A clone that already fetched the bad tag keeps it. A higher good version takes its place; without one, its owner runs `git tag -d v1.2.3` in that clone.

## Change who may sign

The list changes only by a pull request to `.github/allowed_signers`, which waits for the owner's approval as every file under `.github/` does. Each line is one key:

```
<name> namespaces="git" <key type> <key>
```

Anything else on a line, such as a wildcard, another option or a certificate, makes the whole file unusable. Compare the fingerprint of a new key (`ssh-keygen -lf <file>`) with the one its holder tells you in person or by phone.

An install checks a release with the file of the version it runs. So the release that brings a change is always signed by a key that was trusted before it.

The workflow checks a tag against the file on `main` instead, which may already list a key that installs do not know. So a green workflow does not prove that every install accepts the release: check the tag against the last release's file yourself, as [above](#check-the-tag-before-you-push-it).

- **Add a signer:** merge the pull request with the new line, then cut a release signed by a key already listed. After that release, the new key can sign.
- **Replace a signer's key:** two pull requests, each followed by a release.
  1. The first adds the new key beside the old one. Sign its release with the old key, the only one that installs trust so far.
  2. The second removes the old key. Sign its release with the new key, which installs of the first release trust and the file on `main` still lists.

  An install that skipped the first release does not know the new key and refuses the second, so leave time between the two.
  An install that did skip it catches up by hand, as "An install that skipped a release" says.
- **Remove a signer:** merge the pull request without the line, then cut a release signed by a key that stays. An install trusts the removed key until it moves to that release. If the key was stolen, release at once.

### An install that skipped a release

Such an install says that the newest release is signed by a key that its list lacks. It moves to the release that brought the key first, which a key it already trusts signed. In the clone, with `v1.2.3` as that release:

```bash
git fetch origin main
git fetch origin refs/tags/v1.2.3:refs/tags/v1.2.3
signers="$(mktemp)"
git show HEAD:.github/allowed_signers > "$signers"
git -c gpg.ssh.allowedSignersFile="$signers" verify-tag v1.2.3    # must say: Good "git" signature
git cat-file tag v1.2.3 | head -4    # must be: object, type commit, tag v1.2.3, tagger
rm "$signers"
git merge --ff-only 'v1.2.3^{commit}'
./zuke smoke
klyro install    # only if its jobs are scheduled
```

If `verify-tag` does not accept the tag, stop: compare the key's fingerprint with its holder first. Stop too if the four lines differ: another name after `tag` means that this is another signed tag, such as an older release, under the name `v1.2.3`. After this, `klyro update` accepts the newest release. The same steps help an install whose own list cannot be used.

### When no trusted key can sign any more

If every listed key is lost, no release can reach an install by itself, and nothing in the repo can change that. What is left:

1. Merge a pull request that lists a new key, and cut a release signed with it.
2. Tell each person who runs Klyro, by a way other than the repo, the new key's fingerprint and that release's commit.
3. In their clone, each of them compares both, moves to that commit by hand (`git fetch origin main`, then `git merge --ff-only <commit>`) and runs `./zuke smoke`. The clone then holds the new list, and later releases verify again.

## Check a release

For anyone who wants to know that a release is the owner's and was built from its tag. On an install that is at a release, `klyro verify` makes these checks on the tag, on the provenance of the manifest and on the files of `dist/` ([README.md](../README.md#verify-your-install)). It is part of the install it checks; the steps here need only git, `gh` and a clone of your own. Keep this order. The tag's signature comes first, because a pushed tag runs the workflow file of its own commit: the provenance says which commit and workflow made the files, and only the signature says that the owner chose that commit.

1. **The tag**, in a clone of klyro-sh/klyro. Compare the fingerprint it prints with the one [above](#check-that-the-key-can-sign), or better, with one you got from the owner another way:

   ```bash
   git fetch origin main refs/tags/v1.2.3:refs/tags/v1.2.3
   signers="$(mktemp)"
   git show origin/main:.github/allowed_signers > "$signers"
   git -c gpg.ssh.allowedSignersFile="$signers" verify-tag v1.2.3
   git cat-file tag v1.2.3 | head -4    # must be: object, type commit, tag v1.2.3, tagger
   commit="$(git rev-parse 'v1.2.3^{commit}')"
   ```

2. **The provenance** of each file, in the same shell. Every call must succeed:

   ```bash
   files="$(mktemp -d)"
   gh release download v1.2.3 --repo klyro-sh/klyro --dir "$files"
   for name in dist.sha256 sbom.cdx.json cbom.cdx.json; do
     gh attestation verify "$files/klyro-v1.2.3-$name" \
       --repo klyro-sh/klyro \
       --signer-workflow klyro-sh/klyro/.github/workflows/release.yml \
       --source-ref refs/tags/v1.2.3 \
       --source-digest "$commit" \
       --deny-self-hosted-runners || echo "NOT VERIFIED: $name"
   done
   ```

3. **A build of your own**, compared with the manifest, in the same shell. Take a fresh clone, so that nothing else is in `dist/`:

   ```bash
   manifest="$files/klyro-v1.2.3-dist.sha256"
   git clone --branch v1.2.3 https://github.com/klyro-sh/klyro.git "$files/klyro"
   cd "$files/klyro"
   ./zuke smoke
   cd dist
   shasum -a 256 -c "$manifest"
   ```

   `shasum` does not report a file that the manifest lacks, so compare the two lists of files as well. The manifest leaves out `dist/release/`, `dist/webshots/` and `dist/cbom.cdx.json`, which are no part of an install. No output means that the lists are the same:

   ```bash
   cut -c 67- "$manifest" | LC_ALL=C sort > "$files/listed"
   find . -type f ! -path './release/*' ! -path './webshots/*' ! -path './cbom.cdx.json' |
     cut -c 3- | LC_ALL=C sort | diff "$files/listed" -
   ```

   The same commit does not have to give the same bytes on another platform or another version of Node. The release is built on Linux x64, and the SBOM names its Node version. So a difference is a reason to look, not proof of a change.
