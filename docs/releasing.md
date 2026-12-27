# Releasing Klyro

For the owner. A release is a tag `vX.Y.Z` on `main`, signed with an SSH key that [`.github/allowed_signers`](../.github/allowed_signers) lists. Nobody else can make one, and no session or job does it for you.

An install that set `updates.channel` to `release` moves only to these releases: a tag you push reaches it at its next check. Every other install still follows the branch its clone tracks, where a release tag changes nothing. Following releases becomes the default in a later change.

## Choose the commit and the version

- Tag a commit that is on `main` on GitHub, whose checks passed, and that is later than the last release's commit. A tag on another branch, or on a commit that does not follow the installed one, is refused.
- The version is `vX.Y.Z`: three numbers, no leading zeros, nothing after them. `v1.0.0-rc.1` is not a release.
- The commit you tag has the new version, without the `v`, in its `package.json`: the pull request that sets it merges first. The release's SBOM and CBOM carry that version, and the check of a pushed tag (`./zuke releaseCheck`) refuses a tag whose commit has another.
- Always take a new number, higher than every release cut before, deleted ones included. An install looks at the highest version only, and a release with a lower number than one it already has brings nothing.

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

## When a pushed tag is wrong

Never move a pushed tag and never use its number again: a clone that fetched it keeps the old one, and its next fetch fails because the two differ.

1. Delete it on GitHub: `git push origin --delete refs/tags/v1.2.3`.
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

- **Add a signer:** merge the pull request with the new line, then cut a release signed by a key already listed. After that release, the new key can sign.
- **Replace a signer's key:** two pull requests, each followed by a release.
  1. The first adds the new key beside the old one. Sign its release with the old key.
  2. The second removes the old key. Sign its release with the new key.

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
rm "$signers"
git merge --ff-only 'v1.2.3^{commit}'
./zuke smoke
klyro install    # only if its jobs are scheduled
```

If `verify-tag` does not accept the tag, stop: compare the key's fingerprint with its holder first. After this, `klyro update` accepts the newest release. The same steps help an install whose own list cannot be used.

### When no trusted key can sign any more

If every listed key is lost, no release can reach an install by itself, and nothing in the repo can change that. What is left:

1. Merge a pull request that lists a new key, and cut a release signed with it.
2. Tell each person who runs Klyro, by a way other than the repo, the new key's fingerprint and that release's commit.
3. In their clone, each of them compares both, moves to that commit by hand (`git fetch origin main`, then `git merge --ff-only <commit>`) and runs `./zuke smoke`. The clone then holds the new list, and later releases verify again.
