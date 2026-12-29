# Changelog entries

Every pull request adds one file here, named after its branch: `changes/<branch-name>.md`. The `changelog` target fails a pull request that adds none, except one Dependabot opened, and the test suite checks each entry's format.

```
---
type: feature
---
What changed for the owner, in a sentence or two.
```

- `type` is `feature` (something new), `fix` (something that was broken works) or `change` (something works differently).
- Add the line `security: true` under `type` when the pull request fixes a security problem, so users should get it without waiting for the next planned release. It takes no other value; leave it out otherwise. With the [release reminder](../docs/releasing.md#let-klyro-remind-you) on, such an entry makes a release due at once. The text is public: say what is fixed, not how to use the problem.
- Write the text for the owner who decides whether to update, not for a reviewer: what they will notice, not how it was built. Keep it under 600 characters.
- Never edit or delete another PR's entry. System > Updates in the web app lists the entries an update would bring, credited to each PR's merge commit.
