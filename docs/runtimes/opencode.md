# The OpenCode runtime

`opencode` answers the decision inbox's blind pick and runs the read-only helpers bound to it through [OpenCode](https://opencode.ai), with your own API key of Anthropic or OpenAI. It is written from the source of OpenCode v2.6.7, and no real OpenCode has run it: no real OpenCode has answered a blind pick, and no real OpenCode has run a helper. No session runs on it. Of the capabilities [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) lists it has `tool-limits` and `helper-confinement`.

## What it needs

- **OpenCode 2.6.7 or newer, below 3.0.0**, in a folder no Klyro session can write. Klyro runs no other version, because another one may behave differently from the source Klyro was written from.
- **An API key** of Anthropic or OpenAI, kept in Klyro's secret store. Store it with `klyro secret set <name>`. OpenCode's own sign-ins and subscriptions are not used.
- **On Linux, bubblewrap** (`bwrap`), for the sandbox OpenCode runs in. macOS brings its own.
- **For a helper, ripgrep** (`rg`) on `PATH`, in a folder no session can write, such as your system's package manager installs it. OpenCode's search tools need it. Klyro tries it in the sandbox before each run.

## Settings

An `opencode` runtime is an entry of `runtimes` in `~/.config/klyro/config.json`, under an id you choose other than `claude-code`:

```json
{
  "runtimes": {
    "oc": { "kind": "opencode", "provider": { "api": "anthropic", "model": "your-model-id", "secret": "opencode-key" } }
  },
  "inbox": { "blindPickRuntime": "oc" }
}
```

- `provider` is required. `api` is `anthropic` or `openai`. `model` is the model's id at that provider. `secret` is the name of the key in the secret store, never the key. A name that starts with `klyro-` is refused, since those are Klyro's own secrets.
- `command` is optional: OpenCode's program, a name on `PATH` or an absolute path. Without it, Klyro looks for `opencode`.

Store the key first, in a terminal. No page asks for a key, shows one or sends one:

```bash
klyro secret set opencode-key
```

Then add the runtime on the localhost page, in Settings > Safety > Runtimes, under "Add a runtime": pick the kind `opencode`, the provider and the key by its name, and type the model's id. The page signs the change with your Mac's passkey. If you store a key while the page is open, press "Read the names again". Pick the runtime for the blind pick in Settings > Roles. The runtime's card under Runtimes changes its provider, model and key later.

Or do it all in a terminal, with your model's id in place of `your-model-id`:

```bash
klyro secret set opencode-key
klyro config set runtimes.oc '{"kind":"opencode","provider":{"api":"anthropic","model":"your-model-id","secret":"opencode-key"}}'
klyro config set inbox.blindPickRuntime oc
klyro doctor
```

To go back, first take the blind pick and every helper off it, then remove the entry, on the same page or in a terminal:

```bash
klyro config set inbox.blindPickRuntime null
klyro config set sessions.agentRuntimes.klyro-code-reviewer null
klyro config set runtimes.oc null
```

The page refuses a model or a name that starts with `sk-`, since that looks like an API key. On the Tailscale page the runtime is only shown. The config does not load when `defaultRuntime` or a session role names an `opencode` runtime, or when `inbox.blindPickModel`, or `sessions.agents.<name>` of a helper bound to it, differs from its model. Leave `inbox.blindPickModel` at null. For two models, make two entries.

## Let it run a helper

Four helpers can run on it: `klyro-brief-reviewer`, `klyro-code-reviewer`, `klyro-premise-checker` and `klyro-security-reviewer`. Bind one in Settings > Roles, or in a terminal:

```bash
klyro role set klyro-code-reviewer model default
klyro config set sessions.agentRuntimes.klyro-code-reviewer oc
klyro doctor
```

The first command takes away a model you chose for the helper, since the runtime runs only its own. Sessions started afterwards run the helper with `klyro helper`. This puts it back in its session:

```bash
klyro config set sessions.agentRuntimes.klyro-code-reviewer null
```

A helper reads the files of its session's folder with OpenCode's `read`, `glob` and `grep`. The sandbox refuses it every other file of yours, every write outside the run's own folders, and every address but the key relay's. `glob` and `grep` leave out what the folder's ignore files name; `read` still opens such a file.

## What leaves your machine, and what it costs

Each run of a helper sends the provider the helper's prompt, the path of the session's folder and whatever the helper reads in that folder. That can be a `.env` file or another file with a secret: Klyro does not keep those from it.

Each run costs money. It may make up to 200 requests and take 30 minutes, and a session may start any number of runs. Klyro sets no limit in money: set a spending limit for the key at the provider. `klyro stats` shows the tokens of these runs as unknown.

Each blind pick sends the text of the question, with its facts and options, to the provider you named, and nowhere else. The provider bills it to your key. Klyro makes a blind pick only for a decision marked important, and sets no limit in money: set a spending limit for the key at the provider.

While `lookout.enabled` is on (it is off by default), the lookout uses the same runtime and key. It asks at most 4 times in 24 hours, and sends the refs, states, counts and times of slow tickets, with no text of a ticket, a decision or a session.

`klyro stats --cost` counts these picks under "One-shot calls". It shows their tokens as `unknown`, because Klyro does not know what OpenCode used: look at the provider for what they cost.

OpenCode itself never gets the key. It runs in a sandbox Klyro supplies, without tools for a blind pick and with the three reading tools for a helper, and reaches the provider only through Klyro's key relay, which adds the key outside the sandbox.

## Doctor

`klyro doctor` shows one `runtime <id>` check while the blind pick or a helper uses the runtime. It reads OpenCode's version, looks for the key by its name without opening it, checks that no managed configuration of OpenCode exists, and tries the sandbox. While a helper is bound to the runtime, it also looks for `rg` and starts it in the sandbox. It sends nothing to the provider, so it does not notice a wrong key or a model that does not exist there. `klyro runtime list` shows the runtime also while nothing uses it.

## When a blind pick or a helper fails

An error is in Klyro's own words and never holds the key.

| Error | What to do |
| --- | --- |
| `opencode` is not on PATH outside the folders a session can write | Install OpenCode elsewhere, or set `command` to its full path. |
| it is in a folder a session can write | Move it out of the temp folders, the package caches and the folders in `sessions.sandbox.writable`. |
| the version is not one Klyro can use, or could not be read | Install OpenCode 2.6.7 or newer, below 3.0.0. |
| no secret has that name | Store the key with `klyro secret set <name>`, or correct `provider.secret`. |
| Klyro could not read its secret store | Run `klyro secret list`, and unlock the keychain. |
| a managed configuration of OpenCode exists | Klyro cannot turn it off, so it does not run OpenCode beside one. |
| OpenCode's server did not start in the sandbox | `command` must be OpenCode's own program file. A script around it fails in the sandbox. |
| it runs only its configured model | Set `inbox.blindPickModel` to null, or for a helper run `klyro role set <name> model default`. |
| `rg` (ripgrep) was not found, or did not start in the sandbox | Install ripgrep from your system's package manager or its own release, in a folder no session can write. |
| Klyro's sandbox did not pass its check | Run `klyro doctor`, which names the step or, on Linux, what to install. |
| `read.folder` must not hold `*`, `?` or a backslash | OpenCode cannot read such a folder. Bind the helper to another runtime. |
| Klyro could not make a folder of its own | Look at the folder the error names: it must be a real folder you can write. |
| the time limit passed | Try again. If it stays so, choose a faster model. |

## How it is built

The implementation is in `src/runtimes/opencode/`: `src/runtimes/opencode/index.ts` finds the program and the key and makes the checks before a run, `src/runtimes/opencode/ripgrep.ts` finds `rg`, and `src/runtimes/opencode/run.ts` makes the run. [SPEC.md "The key relay"](../../SPEC.md#the-key-relay) and [SPEC.md "A sandbox Klyro supplies"](../../SPEC.md#a-sandbox-klyro-supplies) describe the two parts around it. OpenCode's own sign-ins and settings, in `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.config/opencode` and `~/.local/share/opentunnel`, are denied to every session. [Adding an AI runtime](../runtimes.md) says how a runtime is put together.
