---
type: feature
---
Your own MCP client on this machine can now take back an open decision, with the new tool `decision_withdraw`. Your client shows you a dialog with the question, the reason and a code, and only typing the code withdraws the decision; the model does not get the code. A client that cannot show such a dialog, and any client over HTTP, does not get the tool. Decisions that need your signature, and the clerk's own questions, stay on the Decisions page.
