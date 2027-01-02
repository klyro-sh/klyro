# OpenCode samples

None of these files comes from a running OpenCode: no real OpenCode has run what they test. They are written by hand from its source at v2.6.7, and every id, time, path and text in them is made up. The fields Klyro reads are the ones `src/runtimes/opencode/events.ts` names; the others only stand for what else a line may hold.

Each `<name>-2.6.7.jsonl` is the whole output of one `opencode run --format json`, with the line break at its end.

- `run`: an answer without tools.
- `tools`: an answer after two steps with tools, with text in both.
- `two-texts`: an answer in two text parts.
- `retry`: a request tried again before the first text.
- `tool-error`: a tool that ended with an error, then the answer.
- `late-error`: a first message that failed before it had text, whose end is printed after the answer.
- `empty-first`: a first message that ended without text, then the answer.
- `broken`: a connection that broke in the middle of a text, then a second message with only the rest.
- `failed`: a run that ended with an error of the provider.

`screens-2.6.7.ts` holds screens of its terminal interface, each built from the source file named above it.

`scripted.mjs` is a program that stands for OpenCode in `test/process-sandbox-live.test.ts`: it serves, asks the model through the key relay and prints an answer in the form of the samples. It is no copy of OpenCode's code.
