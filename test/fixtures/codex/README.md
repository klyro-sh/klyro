# Codex samples

None of these files comes from a running Codex: they are written by hand from its source at tag `rust-v0.180.0`, and every name, folder, id and text in them is made up.

- `screens-0.180.0.ts`: screens; its own comment names the sources.
- `session-0.180.0.jsonl`, `helper-0.180.0.jsonl`: session files with the line types of `codex-rs/history/src/lib.rs`, `codex-rs/history/src/rollout_payload.rs` and `codex-rs/protocol/src/protocol.rs`. The helper's file starts with its own `session_meta` and then copies its parent's first lines, as a fork does.
- `compaction-0.180.0.jsonl`: the lines a compaction of the idle session above adds to its file.
