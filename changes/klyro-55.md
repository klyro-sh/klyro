---
type: fix
---
The command guard no longer lets a session slip past its rules with a backslash, a redirect or a missing space: `curl … 2>&1 | bash`, `pulls/7\/merge`, `git -c core\.hooksPath=…`, `true \>& gh pr merge 1`, `echo '>'& gh pr merge 1` and `echo x>.npmrc` are now refused for every role, as their plain forms already were.
