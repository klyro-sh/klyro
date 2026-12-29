# Mix AI runtimes

Each session role, each read-only helper agent and the decision inbox's blind pick can run on an AI runtime of its own. This page shows one such mix from start to end: the settings, the order to make them in, what each runtime then sees, and the way back. `test/runtime-docs.test.ts` loads the example and applies the commands, so they work with the Klyro this page comes with.

## What the example does

| Who | Runtime | Why there |
| --- | --- | --- |
| Manager | `claude-code`, with Opus | It writes the briefs and keeps the track moving, and only Claude Code can run it. |
| Worker | `desk`: Codex CLI on a model server of your own machine | Workers take the most turns, and your own model does them. This part is a preview. |
| Triage | `claude-code`, the default | Only Claude Code can run it. |
| `klyro-brief-reviewer` | `cx`: Codex CLI with your OpenAI sign-in | A second vendor reads each brief the manager wrote. |
| `klyro-code-reviewer` | `claude-code` | A stronger model than the worker's reviews the worker's code. |
| `klyro-security-reviewer` | `claude-code` | The same, for security. |
| `klyro-premise-checker` | Not bound: the runtime of the session that calls it | For the manager, that is `claude-code`. |
| Blind pick | `claude-code`, the default | It stays as it is. |

## Before you start

**The worker part is a preview that nobody has tried with a real Codex or a real model server.** Read [Let a worker run on it](codex.md#let-a-worker-run-on-it) and [Let a worker run on your own model](codex.md#let-a-worker-run-on-your-own-model) before you turn it on. Klyro's hooks were never tried on a real Codex.

Each runtime's provider receives the briefs and the code its role or helper reads, so use such a mix only for repositories you can share with each of them.

You can stop after the first part of the steps: the helpers are no preview, and the workers then stay on Claude Code.

## The config

With both parts done, `~/.config/klyro/config.json` holds this beside your other settings. `cx` and `desk` are ids you choose, and `my-model` stands for the name of your own model:

```json
{
  "runtimes": {
    "cx": { "kind": "codex" },
    "desk": {
      "kind": "codex",
      "localModel": { "baseUrl": "http://127.0.0.1:11434/v1", "model": "my-model", "contextTokens": 65536 }
    }
  },
  "sessions": {
    "manager": { "model": "opus" },
    "worker": { "runtime": "desk", "allowPreviewRuntime": true },
    "agentRuntimes": {
      "klyro-brief-reviewer": "cx",
      "klyro-code-reviewer": "claude-code",
      "klyro-security-reviewer": "claude-code"
    }
  }
}
```

## Set it up

Take the two parts in this order. The reviewers are then bound before the first worker runs on your own model, and Klyro keeps working in between.

### 1. The manager and the helpers

Install Codex CLI and sign in, as [What it needs](codex.md#what-it-needs) says. Then run:

```sh
klyro config set sessions.manager.model opus
klyro config set runtimes.cx '{"kind":"codex"}'
klyro config set sessions.agentRuntimes.klyro-brief-reviewer cx
klyro config set sessions.agentRuntimes.klyro-code-reviewer claude-code
klyro config set sessions.agentRuntimes.klyro-security-reviewer claude-code
```

A triage without a model of its own uses the manager's, so it runs on Opus too.

Run `klyro doctor`. The rows `runtime claude-code`, `runtime cx` and `sandbox` must be ok. Sessions started after the change use the new settings.

### 2. The worker

Change the worker's runtime only while no worker runs. From that change on Klyro treats every worker as one on the new runtime, also one that still runs on the old: it reads that worker's screen with the wrong reader and does not restore it. So pause the tracks with `klyro track set <owner/repo#number> paused true`, and wait until `klyro session list` shows no worker.

Follow [Let a worker run on your own model](codex.md#let-a-worker-run-on-your-own-model): it adds `desk`, puts the worker on it and turns on the preview switch, which only you can do. What the switch means is in step 5 of [Let a worker run on it](codex.md#let-a-worker-run-on-it). A worker on `desk` needs no OpenAI sign-in; one on `cx` would need [a second one](codex.md#let-a-worker-run-on-it).

Run `klyro doctor` again. Now the rows `runtime desk` and `sandbox` must be ok. Then let the tracks go on with `klyro track set <owner/repo#number> paused false`.

## What can be mixed

- The manager and the triage need Claude Code.
- A worker needs Claude Code, or Codex CLI as a preview.
- A read-only helper may run on Claude Code or Codex CLI. There are four: `klyro-brief-reviewer`, `klyro-code-reviewer`, `klyro-premise-checker` and `klyro-security-reviewer`.
- The other helpers run in their session and have no runtime of their own.
- A worker on Codex runs all four read-only helpers with `klyro helper`. One that is bound to no runtime then runs on the worker's own model. That is why the example binds both of the worker's reviewers: a model that reviews its own work is no second opinion.

## What each runtime sees

- `cx`: the briefs, and the files the brief reviewer reads. [Let it run a helper](codex.md#let-it-run-a-helper) says what a helper there can open.
- `desk`: the worker's ticket, the code, the reviews and the output of its commands. See "What leaves your machine" in [Let a worker run on your own model](codex.md#let-a-worker-run-on-your-own-model).
- `claude-code`: everything the manager and the reviewers read.

## See what ran where

- `klyro session list` and a session's page in the web app name the runtime and the model a session started with. A session's page also names the helpers it ran through `klyro helper`, each with its runtime.
- `klyro stats --cost` shows the tokens of the sessions by runtime and model.
- The tokens of a helper run through `klyro helper` are not counted there, whatever runtime it ran on. In this mix that includes the worker's reviewers on Claude Code. The report only names those helpers, with the number of runs.
- The tokens of a blind pick are in the table "One-shot calls" of `klyro stats --cost`, or `unknown` there when the runtime does not say them.

## Go back

First pause the tracks, so that no new worker starts, and wait until `klyro session list` shows no worker on `desk`. From the first command below on, Klyro treats every worker as one on Claude Code: it reads the screen of a worker that still runs on `desk` with the wrong reader and does not restore it.

Then put the worker back on Claude Code, turn the preview switch off, unbind the helpers and remove the two runtimes, in this order:

```sh
klyro config set sessions.worker.runtime null
klyro config set sessions.worker.allowPreviewRuntime false
klyro config set sessions.agentRuntimes.klyro-brief-reviewer null
klyro config set sessions.agentRuntimes.klyro-code-reviewer null
klyro config set sessions.agentRuntimes.klyro-security-reviewer null
klyro config set runtimes.desk null
klyro config set runtimes.cx null
```

Klyro refuses to remove a runtime that something still names, so the runtimes come last. The manager's model may stay. Run `klyro doctor`, and then let the tracks go on.
