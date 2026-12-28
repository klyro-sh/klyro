---
type: change
---
Sessions that work on Klyro's own code no longer run the full test suite on your Mac before each push. They run the type check and the tests their change touches, and CI runs the full check on every pull request, as before. With many workers, this keeps the Mac free and stops their runs from slowing each other down. A test nobody thought of now fails in CI some minutes later, not on the Mac.
