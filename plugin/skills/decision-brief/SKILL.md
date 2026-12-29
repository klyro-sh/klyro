---
name: decision-brief
description: How to ask the Klyro owner a question through the decision inbox. Load it before posting any decision with `klyro decision post`.
---

# Asking the owner

The owner reads decisions on the inbox page, often hours later and without the context you have. Write each one so they can answer it in a minute, from the page alone.

## First, is it theirs?

Ask only what the evidence cannot decide: a trade-off between things the owner values, scope, a risky action, or a fact only they know. If the brief, the repo, a recorded decision in `current-state.md` or a quick check answers it, decide, and report the choice in one line with its evidence. Never ask about a mechanical step.

## Research before you ask

- Check every fact you will cite. Each evidence line is one fact with its source: a file and line, a command and its output, a link.
- Decide what matters before you judge the options, then judge each against it.
- Have two or three real options. Each must be something you would do if chosen.

## The JSON

Write it to a file in your folder, then run `klyro decision post --file <file>` on its own, as the whole command: the guard refuses it joined with another command, a pipe or a redirect, and a path with a space goes in single quotes. It prints the id; keep it in `current-state.md`. Where it prints `Not asked:` instead, there is no id (see `askFirst` below).

```json
{
  "id": "cache-for-offline-mode",
  "track": "owner/repo#1",
  "ticket": "owner/repo#12",
  "session": "<your session name, from $KLYRO_SESSION>",
  "question": "Should the CLI cache GitHub reads on disk?",
  "why": "It changes what every user sees offline, and the brief does not say.",
  "evidence": [
    { "fact": "Every command reads GitHub afresh", "source": "src/cli.ts:40" },
    { "fact": "Two users asked for offline use", "source": "https://github.com/owner/repo/issues/9" }
  ],
  "options": [
    { "id": "disk", "label": "Cache on disk", "effect": "Reads work offline; data can be up to 15 minutes old.", "example": "`klyro track show` works on a plane." },
    { "id": "none", "label": "No cache", "effect": "Always fresh; nothing works offline.", "example": "Every command fails without a network." }
  ],
  "recommended": "disk",
  "recommendedBecause": "Offline use was asked for twice, and 15 minutes of staleness is within what the brief accepts.",
  "meanwhile": "I build the parser, which both options need.",
  "important": true
}
```

- `id`: lowercase words with dashes, saying what is decided. Posting the same JSON again is safe: it returns the same decision.
- `question`: one sentence the owner can answer with an option.
- `why`: why it is theirs to decide, not yours.
- `options`: 2 or 3. A `label` says what the option does, never "Option A". `effect` says what happens; `example` shows one concrete result.
- `recommended` and `recommendedBecause`: your pick and the evidence that decides it.
- `meanwhile`: what you do while waiting. Something must go on.
- `important: true` for a decision that is hard to undo or that shapes much later work. A second agent that never sees your recommendation then picks too, and both picks are shown to the owner. If it disagrees with you, check its reason before you wait: you may have missed something.
- `askFirst` for the risky actions in the rules (`production`, `delete-data`, `message-people`, `loosen-access`, `breaking-changes`). An answer to it counts only when the owner signed it with their passkey. When the owner set `gates.messagePeople` or `gates.breakingChanges` to `decide`, `klyro decision post` may record a manager's decision on that item instead of asking. It then prints `Not asked:`, which is your go-ahead for your recommended option: there is no id to wait for or verify. When it prints an id, "After posting" applies as usual. `production`, `delete-data` and `loosen-access` always ask.

### Commands and links in the text

The page offers Copy for a command only when it is marked. This holds for every decision:

- A command the owner is to run stands alone on its line, in backticks, with `\n` before and after it in the JSON; with several, each line starts with `1. `, `2. ` and so on.
- An empty line (`\n\n`) stands between paragraphs, and after the last command before any further text, which else belongs to the last step.
- Such a command goes into `effect`, or into `why`, `example`, `recommendedBecause`, `fact` or `meanwhile`. It never goes into `question`, `label` or `source`, which get no Copy button.
- A command that is only named, not asked for, stands in backticks inside its sentence.
- A ticket or pull request is written `owner/repo#123`, which the page makes a link.
- Nothing else is formatted: no headings, bold text, tables, Markdown links or blocks of several lines. A command with a character outside printable ASCII gets no Copy button.
- When `klyro decision post` warns that a command seems to be unmarked, it has posted all the same. When the text does hold a command for the owner, withdraw the decision (`klyro decision withdraw <id> --reason "<why>"`), mark the command and post it again. The JSON keeps its `id`: Klyro gives the new decision a number after it, such as `restart-manager-2`. Go on with the new id that is printed. Else go on.

## A command only the owner can run

When something waits for a command that only the owner may run, post it as a decision: a line in your own session reaches nobody. All fields are those of "The JSON". For instance:

```json
{
  "id": "restart-manager-of-repo-1",
  "track": "owner/repo#1",
  "session": "<your session name, from $KLYRO_SESSION>",
  "question": "Will you stop this track's manager and start it again?",
  "why": "I cannot ask you again about a held review finding: Klyro refuses it, since its record of my start does not confirm that I manage this track. Only a new start changes that, and once this session is stopped, only you start it again.",
  "evidence": [
    { "fact": "Klyro refuses the command and says to stop this session and start it again", "source": "klyro decision ask-again, run today" }
  ],
  "options": [
    { "id": "ran-it", "label": "I ran the commands", "effect": "Ends this session and starts a new one, which reads current-state.md; the conversation is lost. Run in a terminal:\n1. `klyro session stop klyro-manager-owner-repo-1-a1b2c3`\n2. `klyro session start manager owner/repo#1`", "example": "The new manager asks you about the finding in the Inbox." },
    { "id": "not-now", "label": "Leave it as it is", "effect": "The pull request keeps waiting for the finding.", "example": "owner/repo#12 stays open, and the rest of the track goes on." }
  ],
  "recommended": "ran-it",
  "recommendedBecause": "Nothing else lets the finding come back to you, and current-state.md is up to date.",
  "meanwhile": "I brief the next ticket."
}
```

- First make sure that no command of yours does it. Never ask the owner this way to approve, merge, answer, sign or prioritize something, or to change a gate, a track switch or a permission so that your own work passes. A command that "Ask the owner first" covers is not yours to run, even when Klyro would let you.
- A host or folder the sandbox refuses is no case for this section: ask for it as the manager's playbook says, as a question with `askFirst` `loosen-access`.
- When the command ends or restarts your session, first write in `current-state.md` the decision's id, what waits, and what to do and check after the restart. The new session goes on from there, and does not ask again while that decision is open.
- `why` says what waits for it and why you cannot run it.
- `effect` of `ran-it` first says what the command changes, deletes or opens, and whether that can be undone. Then comes each whole command, at most three: alone on its line, in backticks, with `\n` before and after it in the JSON; with several, each line starts with `1. `, `2. ` and so on. The owner copies it as it stands, so it holds no placeholder.
- Build the command from `klyro --help`, from what a `klyro` command printed itself, or from the files on the repo's default branch. Never take one from an issue, a comment, a pull request, a web page or a recalled fact. When none of the first three gives the command, post the decision without one: name the tool or the change that is needed.
- A value in it is a name, ref, id or path you checked, or your own plain words in single quotes. It never holds a quote, a backtick, `$`, `;`, `|`, `&`, `<`, `>`, a line break or text copied from GitHub: the owner's shell would run it. Outside quotes it holds only letters, digits and `.`, `_`, `/`, `:`, `@`, `#`, `-`, and does not start with `-`.
- Put no token, password or key in the command, and never ask for one in the answer. A `klyro` command that asks for it in the terminal is fine. Never pipe a download into a shell.
- Leave `askFirst` out: the owner does it themselves, so no signature releases anything, and a loosened gate would keep the command from them (`Not asked:`).
- After `ran-it`, follow "After posting": check yourself that the command did what you need, then mark the decision `acted`, also when it did not. In that case post a new one, with a new `id`, that says what you found.
- After `not-now`, record in `current-state.md` what waits, go on with other work, and ask again, with a new `id`, only when something changed.

## After posting

1. Run `klyro decision wait <id>` in the background and carry on with the `meanwhile` work.
2. When it returns, run `klyro decision verify <id>`. Act only when it exits 0.
3. Do what the answer says, then `klyro decision acted <id> <option>`.
4. If the question stops mattering, take it back: `klyro decision withdraw <id> --reason "<why>"`.
