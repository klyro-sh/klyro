---
type: fix
---
Workers that answer a review without pushing a commit now always ask for a new review. Before, a PR could sit in "changes requested" for hours after a worker replied to a finding or resolved its thread.
