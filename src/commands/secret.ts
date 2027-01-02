import { userInfo } from "node:os";
import type { Command } from "commander";
import { type Clock, systemClock } from "../clock.js";
import { type ContextDeps, secretStore } from "../context.js";
import { LATER_HOSTS, listMisuses, type MisuseEntry, misusePairs, misusePairText, settleMisuse, WORKER_SESSION } from "../egress/misuse.js";
import { parseRepo } from "../github/refs.js";
import { askWithoutEcho, type TerminalInput } from "../no-echo.js";
import { refuseInSession, SECRET_OWNER_ONLY } from "../owner-only.js";
import { type HistoryRefs, openChecked } from "../quality/checked.js";
import { type HistorySearch, openStoredSecrets, searchHistory } from "../quality/stored-secrets.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { StoredValues } from "../secret-store/forms.js";
import { checkSecretName, MAX_SECRET_LENGTH } from "../secret-store/store.js";
import { readUpTo } from "../stdin.js";
import { othersLines, safeText } from "../text.js";

/** Where a value is typed or piped. */
export interface SecretInput extends TerminalInput {
  readonly isTTY?: boolean;
}

/** The parts of this machine `klyro secret` uses; tests pass their own. */
export interface SecretMachine {
  readonly stdin: SecretInput;
  readonly platform: NodeJS.Platform;
  /** The account's real home folder, never `$HOME`. */
  readonly home: string;
  /** The temp folders a session can write; the system's when absent. */
  readonly tempRoots?: readonly string[];
  /** The folders the store's programs are looked for in first; Klyro's fixed list when absent. */
  readonly programFolders?: readonly string[];
}

export interface SecretIo {
  readonly out: (text: string) => void;
  /** Standard error, for the prompt and the count of a search. */
  readonly err: (text: string) => void;
  /** Marks the run as failed (exit code 1) without stopping it. */
  readonly fail: () => void;
  readonly errIsTerminal: () => boolean;
  readonly machine?: SecretMachine;
}

const machineOfProcess = (): SecretMachine => ({ stdin: process.stdin, platform: process.platform, home: userInfo().homedir });

/**
 * `klyro secret`: the owner stores, lists and removes the values of the
 * secret store, looks for them in a repository's history, rotates its key, and reads and settles the record of misused
 * placeholders. A value is typed at a prompt or piped,
 * never an argument. So each command takes any words and options and refuses
 * them itself: commander's own errors repeat what was typed, which may be the
 * value.
 */
export function registerSecretCommands(program: Command, deps: ContextDeps, io: SecretIo): void {
  /** Registers an action that gets the words typed after the command, once no session runs it. */
  const act = (command: Command, action: (words: readonly string[], machine: SecretMachine) => Promise<void> | void) =>
    command
      .allowUnknownOption()
      .allowExcessArguments()
      .action(async () => {
        refuseInSession(deps.env, SECRET_OWNER_ONLY);
        await action(command.args, io.machine ?? machineOfProcess());
      });
  const onlyName = (words: readonly string[], usage: string): string => {
    const [name, ...rest] = words;
    if (name === undefined || rest.length > 0) throw new InvalidRequest(`use \`${usage}\`, with one name and nothing else; what was typed is not repeated here, since it may hold a value`);
    checkSecretName(name);
    return name;
  };

  const group = program.command("secret").description("Store, list and remove API keys, encrypted; look for them in a repository's history, rotate the key that opens them, and see their misuses");
  act(group, () => {
    throw new InvalidRequest("use `klyro secret set <name>`, `klyro secret list`, `klyro secret rm <name>`, `klyro secret search <owner/repo>`, `klyro secret rotate-key`, `klyro secret misuse` or `klyro secret misuse settle <session>`; what was typed is not repeated here, since it may hold a value");
  });

  act(
    group.command("set").argument("[name]").usage("<name>").description("Store a value under a name, typed at a prompt that does not show it, or read from standard input"),
    async (words, machine) => {
      const name = onlyName(words, "klyro secret set <name>");
      const value = machine.stdin.isTTY === true ? await typedValue(machine.stdin, io.err, name) : await pipedValue(machine.stdin);
      const { replaced } = await secretStore(deps, machine).write(name, value);
      io.out(replaced ? `Replaced the value of ${name}.\n` : `Stored ${name}.\n`);
    },
  );

  act(group.command("list").description("List the names of the stored secrets"), async (words, machine) => {
    if (words.length > 0) throw new InvalidRequest("use `klyro secret list`, with nothing after it");
    const names = await secretStore(deps, machine).list();
    io.out(names.length === 0 ? "No secrets are stored.\n" : names.map((name) => `${name}\n`).join(""));
  });

  act(group.command("rm").argument("[name]").usage("<name>").description("Remove a stored secret"), async (words, machine) => {
    const name = onlyName(words, "klyro secret rm <name>");
    if (!(await secretStore(deps, machine).delete(name))) throw new Refusal(`no secret is named ${name}; \`klyro secret list\` prints the names`);
    io.out(`Removed ${name}.\n`);
  });

  act(
    group.command("search").argument("[repo]").usage("<owner/repo>").description("Look for every stored value in the whole history of a GitHub repository: its branches, tags and pull requests; changes nothing there"),
    async (words, machine) => {
      const { owner, repo } = onlyRepo(words);
      const stored = await openStoredSecrets(secretStore(deps, machine));
      if (stored.values === undefined) {
        if (stored.run.status === "error") throw new Refusal(stored.run.detail);
        io.out("No secrets are stored, so there is nothing to look for.\n");
        return io.fail();
      }
      const { values } = stored;
      // A key can look like owner/repo: it may neither go to GitHub nor name a folder.
      if (words.some((word) => values.holds(word))) throw new InvalidRequest(SEARCH_USE);
      const clock = deps.clock ?? systemClock;
      const count = io.errIsTerminal() ? countLine(io.err, clock) : undefined;
      let result: { readonly refs: HistoryRefs; readonly search: HistorySearch };
      try {
        const copy = openChecked(deps.run, deps.paths.stateDir, clock, owner, repo);
        const refs = await copy.fetchHistory();
        if ("problem" in refs) throw new Refusal(refs.problem);
        result = { refs, search: await searchHistory(copy.git, values, count?.show) };
      } catch (error) {
        // Git's own text can name anything, so no error leaves here as it is, nor as the cause of another.
        throw new Refusal(shownText(error instanceof Error ? error.message : String(error), values));
      } finally {
        count?.clear();
      }
      io.out(searchText(`${owner}/${repo}`, result.refs, result.search, values));
      if (!isClean(result.search)) io.fail();
    },
  );

  act(group.command("rotate-key").description("Replace the key that opens the stored secrets; the secrets stay the same"), async (words, machine) => {
    if (words.length > 0) throw new InvalidRequest("use `klyro secret rotate-key`, with nothing after it; what was typed is not repeated here, since it may hold a value");
    const rotation = await secretStore(deps, machine).rotateKey();
    if (rotation.state === "empty") throw new Refusal("No secrets are stored, so there is no key to rotate.");
    // Neither of the two errors below is a refusal: the store was changed, so the activity log has a line for it.
    if (rotation.state === "unconfirmed") throw new Error(UNCONFIRMED);
    io.out("Rotated the key of the secret store. The secrets are the same.\n");
    if (rotation.state === "old-key-left") {
      throw new Error(`The old key is still in the keychain, as far as Klyro can tell, and it opens old copies of the store file. Remove it by hand: ${rotation.how}`);
    }
    io.out(OLD_COPIES);
  });

  const misuse = group.command("misuse").description("List where workers used a secret's placeholder where it may not stand; `klyro secret misuse settle <session>` removes a session's");
  act(misuse, async (words) => {
    if (words.length > 0) throw new InvalidRequest("use `klyro secret misuse` with nothing after it, or `klyro secret misuse settle <session>`; what was typed is not repeated here, since it may hold a value");
    const entries = await listMisuses(deps.paths.stateDir);
    io.out(entries.length === 0 ? "No misuse of a secret is recorded.\n" : entries.map((entry) => `${entry.session}, on ${entry.track}, first ${entry.first}, last ${entry.last}:\n${pairLines(entry)}`).join(""));
  });

  act(misuse.command("settle").argument("[session]").usage("<session>").description("Remove the misuses recorded of a session, all there are now"), async (words) => {
    const [session, ...rest] = words;
    if (session === undefined || rest.length > 0 || !WORKER_SESSION.test(session)) {
      throw new InvalidRequest("use `klyro secret misuse settle <session>`, with one session as `klyro secret misuse` lists it; what was typed is not repeated here, since it may hold a value");
    }
    const settled = await settleMisuse({ stateDir: deps.paths.stateDir, clock: deps.clock ?? systemClock }, session);
    io.out(settled === undefined ? "No misuse of that session is recorded; nothing was removed.\n" : `Settled the misuses of ${settled.session}:\n${pairLines(settled)}`);
  });
}

const SEARCH_USE = "use `klyro secret search <owner/repo>`, with one repository and nothing else; what was typed is not repeated here, since it may hold a value";

function onlyRepo(words: readonly string[]): { readonly owner: string; readonly repo: string } {
  const [typed = "", ...rest] = words;
  try {
    if (rest.length === 0 && !typed.startsWith("-")) return parseRepo(typed);
  } catch {
    // Its error repeats what was typed.
  }
  throw new InvalidRequest(SEARCH_USE);
}

/** How many commits are done, on one line of a terminal, at most once a second. */
function countLine(write: (text: string) => void, clock: Clock): { readonly show: (done: number, all: number) => void; readonly clear: () => void } {
  let last: number | undefined;
  return {
    show: (done, all) => {
      const now = clock.now();
      if (last !== undefined && now - last < 1000) return;
      last = now;
      write(`\r${done} of ${all} commits`);
    },
    clear: () => {
      if (last !== undefined) write("\r\u001b[K");
    },
  };
}

/** A text of git or an error on one line, safe for a terminal; looked at again once its lines are joined. */
const shownText = (text: string, values: StoredValues) => values.clean(othersLines(values.clean(text)).join(" "));

const isClean = ({ findings, unread, unlisted }: HistorySearch) => findings.length === 0 && unread.length === 0 && unlisted === undefined;

const MAX_REASONS = 10;
const INCOMPLETE = "So the search is not complete.";
const REPLACE_KEYS =
  "Replace each of these keys at its provider first: whoever could read the repository may have it. Store the new value with klyro secret set <name>. Taking a key out of the history does not make it safe again, since clones, forks and GitHub's pull requests keep it.";
const NOT_SEARCHED = "It did not look at issues, comments, releases, the wiki, logs of Actions, names of branches and tags, submodules or files in Git LFS.";

function searchText(repo: string, refs: HistoryRefs, search: HistorySearch, values: StoredValues): string {
  const { findings, commits, unread, unlisted } = search;
  if (unlisted !== undefined) return `Klyro could not list the commits of ${repo}: ${shownText(unlisted, values)}\n${INCOMPLETE}\n`;
  const lines = findings.map(({ secret, file, line, message }) => `${secret}: ${safeText(file)}${line !== undefined ? `, line ${line}` : ""}, ${message}`);
  if (findings.length > 0) lines.push(REPLACE_KEYS);
  if (unread.length > 0) {
    lines.push(...unread.slice(0, MAX_REASONS).map((reason) => shownText(reason, values)));
    if (unread.length > MAX_REASONS) lines.push(`and ${unread.length - MAX_REASONS} more`);
    lines.push(INCOMPLETE);
  }
  if (isClean(search)) lines.push(`No stored value is in the ${commits} commits of ${repo}: ${refs.branches} branches, ${refs.tags} tags and ${refs.pulls} pull requests.`);
  return [...lines, NOT_SEARCHED].map((line) => `${line}\n`).join("");
}

/** Every pair of an entry, a line each. */
function pairLines(entry: MisuseEntry): string {
  const pairs = misusePairs(entry);
  return [...pairs.map(misusePairText), ...(pairs.some(({ count }) => count > 1) ? [LATER_HOSTS] : [])].map((line) => `  ${line}\n`).join("");
}

const OLD_COPIES =
  "A copy of the store file made before this cannot be opened any more. If the old key may have leaked, also replace each secret with `klyro secret set`: whoever has the key and an old copy can read the old values.\n";

/** It names no command that removes a key: the one the owner would remove may be the only one that opens the store. */
const UNCONFIRMED =
  "Klyro could not make sure that the new key opens the secret store. It removed no key: do not remove one by hand. Run `klyro secret rotate-key` again. Once that works, `SPEC.md` says how to find a key that was left.";

/** Standard input without the one line end after the value. */
async function pipedValue(stdin: SecretInput): Promise<string> {
  // One byte more than the longest value and its line end, so that a text cut there is still refused.
  const bytes = await readUpTo(stdin, MAX_SECRET_LENGTH + 3);
  // One character per byte, so a byte outside ASCII stays one the value's rule refuses.
  return bytes.toString("latin1").replace(/\r?\n$/, "");
}

/** Asks for the value in a terminal that shows nothing of it. */
async function typedValue(stdin: SecretInput, write: (text: string) => void, name: string): Promise<string> {
  if (stdin.setRawMode === undefined) throw new Refusal("this terminal cannot hide what you type; pipe the value to standard input instead");
  let value: string | undefined;
  try {
    value = await askWithoutEcho(stdin, write, `Value of ${name} (not shown): `);
  } catch {
    // The error's own text is not repeated: it may hold what was typed.
    throw new Refusal("the terminal could not be read; nothing was stored");
  }
  if (value === undefined) throw new Refusal("stopped; nothing was stored");
  return value;
}
