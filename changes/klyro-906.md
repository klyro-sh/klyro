---
type: feature
---
Updates can follow signed releases only. Set it with `klyro config set updates.channel release`, or in Settings > Housekeeping with your passkey. Then `klyro update`, System > Updates, auto update and doctor move only to the newest release its owner signed, and show who signed it. A release that fails a check installs nothing, and the message says what to do next. The default is still `branch`: your clone follows the branch it tracks, as before.
