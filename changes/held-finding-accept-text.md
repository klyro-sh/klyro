---
type: fix
---
When Klyro asks whether to accept a finding the AI review kept, "Accept as intended" now says what follows. The AI reviewer never approves a pull request with an accepted finding, so Klyro does not merge it by itself: another account with write access must approve it, or you merge it on GitHub. The question used to say that it could merge once the reviewer approves. What Klyro does after your answer is the same as before.
