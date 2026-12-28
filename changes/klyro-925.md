---
type: fix
---
Proofs no longer pile up on a busy machine. `klyro prove` now runs one after the other in the order they came, and says how many are ahead. Before, a proof that had waited 60 minutes went on beside the others, so a long line made all of them slower. Now a proof goes on beside another only when that one keeps the turn for 60 minutes. With many ahead a proof can wait for hours, so a worker with a background command counts as waiting for up to 12 hours instead of 4.
