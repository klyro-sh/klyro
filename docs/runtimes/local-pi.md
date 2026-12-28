# The Local Pi runtime

`local-pi` sends one-shot prompts through [Pi](https://pi.dev) to a model on your own machine. It answers `klyro local-ask` and, when you choose it, the decision inbox's blind pick. To run a read-only helper on a local model, use [Codex CLI with a model on your own machine](codex.md#use-a-model-on-your-own-machine). `local-pi` cannot run a manager, worker or triage session or a helper agent, and it has no capability [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) lists.

## What it needs

One of these, with no sign-in:

- **Rec with Flint** (`"server": "rec"`). Set Pi up once through Rec and start Flint. Rec manages the credentials and picks its own Pi version.
- **Pi and an OpenAI-compatible server** (`"server": "openai-compatible"`), such as Ollama or LM Studio, that listens on the loopback without authentication.

The compatible server is known to work with Pi 1.10.0. Klyro reads Pi's event stream strictly, so a later Pi may print something it refuses. Doctor shows the Pi version it found next to the versions known to work, and does not fail on another one.

Use only a server you control that runs the model locally. Klyro cannot see whether a server forwards prompts, and the server may keep logs.

## Settings

A `local-pi` runtime is an entry of `runtimes` in `~/.config/klyro/config.json`, under an id you choose other than `claude-code`. Its only setting is `local`:

```json
{
  "runtimes": {
    "flint": { "kind": "local-pi", "local": { "server": "rec", "model": "flint" } },
    "desk": { "kind": "local-pi", "local": { "server": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen2.5-coder:7b" } }
  },
  "inbox": { "blindPickRuntime": "desk" }
}
```

- `baseUrl` is `http://127.0.0.1:<port>/v1` or `http://[::1]:<port>/v1`. Any other host is refused.
- `model` is an id the server lists. With Rec it is `flint`.

The config does not load when `defaultRuntime` or a session role names a `local-pi` runtime, or when `inbox.blindPickModel` differs from its model. Leave `inbox.blindPickModel` at null.

## Ask it

```bash
printf '%s\n' 'Summarize this test failure ...' | klyro local-ask desk
```

The answer is one line of JSON with the reply, the model, the input, output and cache tokens, and a billed cost of 0. Each prompt gets a fresh Pi process in a temporary folder, without tools, extensions, skills, context files or a saved session, and without your tokens in its environment. The whole request has 5 minutes.

Two limits apply to its length:

- **The prompt** may hold at most 160,000 bytes. With Rec it is two bytes per token of the model's context when that is less. Klyro does not read a compatible server's context, so there the limit is always 160,000 bytes, and the server may cut a longer prompt to its own context without an error. Ollama does so by default, and its default context is 4,096 tokens on a machine with less than 24 GiB of video memory. Set `OLLAMA_CONTEXT_LENGTH` to fit your prompts.
- **The reply** may hold about 3,900 tokens with Rec, some 15,000 characters of English. Rec's Pi prints the whole reply again for every token, and Klyro reads at most 64 MB of that. Text with many quotes, line breaks or non-English letters reaches the limit sooner. A compatible server's reply has a 16 MB output limit, which Pi 1.10.0 does not reach in practice.

When a request nearly fills the model's context, Pi also summarizes its session after the reply. Klyro does not use the summary, but the time it takes counts towards the 5 minutes.

Check an answer against its source: how well a small model decides is not established. Nothing falls back to a hosted model.

## Doctor

`klyro doctor` shows one `runtime <id>` check per `local-pi` runtime. It reads `rec status`, or Pi's version and the server's model list, and runs no inference. A listed model may still need loading.

A runtime that is stopped or not installed fails the check only when the blind pick uses it. Otherwise the check stays `ok` and says what it found.

## When a request fails

The error names the step and never holds the model's output or a program's own text.

| Error | What to do |
| --- | --- |
| `pi` or `rec` not found or not working | Install it, or put it on PATH. |
| `pi --version` exited with a code, or did not answer in time | Pi is installed but does not run: run `pi --version` yourself to see why. |
| no model server answers | Start the server, or correct `baseUrl`. |
| the server does not list the model | Load or download the model, or correct `model`. |
| Rec says Flint is not ready | Start Flint in Rec. |
| timed out | Try a shorter prompt or a faster model. |
| the reply is too long | Ask for a shorter answer. |
| `pi` or `rec` exited with a code | Run Pi against the same server yourself to see why. |
| the reply was incomplete or in a form Klyro cannot read | Compare the Pi version in the error with the ones known to work, then try again. |

## How it is built

The implementation is in `src/runtimes/local-pi/`. Pi keeps API keys and tokens in `~/.pi/agent/auth.json`, and the Pi that Rec runs keeps them in `~/.local/share/rec/clients/pi/user/auth.json`. Every session is denied both files. As with the other credential files Klyro protects, the deny rules name the default location: if you move Rec's data with `XDG_DATA_HOME`, only the guard on file tools and commands covers its login. A run for a compatible server gets an empty agent folder of its own. A run through Rec uses the folder Rec keeps for you, without its `SYSTEM.md` and `APPEND_SYSTEM.md`. [Adding an AI runtime](../runtimes.md) says how a runtime is put together.
