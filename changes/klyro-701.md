---
type: feature
---
`klyro ticket signatures <ticket>` says whether the branch a ticket's pull requests go to requires signed commits. When GitHub does not say, for example because your sign-in may not read the branch's protection, it answers "not known" with the reason, never "not required". A manager can ask it before its workers commit unsigned; a worker cannot run it.
