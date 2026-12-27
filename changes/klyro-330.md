---
type: feature
---
Klyro no longer sends anything to GitHub or Linear that holds a value of your secret store, as it is or encoded. It refuses the whole issue, comment, pull request text, status or check run, and the error names the secret; revoke it where it was made and store the new one with `klyro secret set`. While you have stored secrets and the store cannot be read, such as with a locked keychain, Klyro changes nothing on GitHub or Linear, merges and ticket statuses included, and says so. With no stored secrets nothing changes.
