/**
 * Help for every setting: each config key as `configFields()` (src/web/admin.ts)
 * lists it, plus `sessions.agents`, and each per-track switch as `track.<name>`.
 * The prefix keeps the `qualityGate` switch apart from the `qualityGate.*`
 * config group. `klyro config explain <key>` prints an entry, the Settings page
 * reads its switch confirmations from here, and `GET /api/v1/settings/help`
 * answers the whole catalogue.
 *
 * A setting of another runtime, `runtimes.<id>.<setting>`, has no entry of its own here: `settingHelp` gives one for any id.
 *
 * It imports only files that import nothing from node, so the browser bundle can use it.
 * src/config.ts stays the one place that validates: test/settings-help.test.ts
 * checks this file against the schema, the switches and the signed lists in
 * shared-admin.ts, both ways.
 */

import { RUNTIME_ID } from "../patterns.js";
import { DEFAULT_RUNTIME_ID, type SessionRole } from "../runtimes/choices.js";
import { NO_REAL_CODEX } from "../runtimes/codex/preview.js";
import { NO_REAL_OPENCODE } from "../runtimes/opencode/preview.js";
import { RUNNER_TICK_MINUTES, type SwitchKey } from "./shared.js";

/** The numeric id of the GitHub Actions App, whose check runs any workflow in a PR can create. */
export const GITHUB_ACTIONS_APP_ID = 15368;
/** The refusal of that id, from the schema and on the Settings page. */
export const GITHUB_ACTIONS_APP_REFUSED = `must be your own Klyro GitHub App's id, not GitHub Actions' (${GITHUB_ACTIONS_APP_ID})`;

/** "high": a change weakens a safety check or opens a way in, so the owner is asked once more. */
export type SettingRisk = "low" | "high";

/**
 * When a change applies:
 * - "now": the next command or scheduled run that reads it (each reads the config afresh);
 * - "next-session": sessions started after the change; running sessions keep what they started with;
 * - "restart": once `klyro inbox serve` restarts;
 * - "remote-setup": when `klyro remote setup` next runs; for `remote.httpsPort`, when it next adds a route with no port named.
 */
export type SettingTakesEffect = "now" | "next-session" | "restart" | "remote-setup";

/** One value a setting takes, and what it means. */
export interface SettingOption {
  /** The value as `klyro config set` or `klyro track set` takes it, such as "true" or "guard-only". */
  readonly value: string;
  readonly text: string;
}

/**
 * The question asked before a high-risk change. With a `value` it is asked only
 * when the setting is set to that value: a switch's is exactly the one
 * SIGNED_SWITCHES (src/web/shared-admin.ts) holds. A config key without one asks
 * on any change.
 */
export interface SettingConfirm {
  readonly value?: boolean;
  readonly text: string;
}

export interface SettingHelp {
  readonly title: string;
  /** What it does. A row of the Settings page shows its first sentence alone, so that one has at most 120 characters. */
  readonly what: string;
  /** When you would change it. */
  readonly when: string;
  /** The default, as a sentence. */
  readonly default: string;
  /** The unit of a numeric value, such as "minutes". */
  readonly units?: string;
  /** The bounds the schema allows. */
  readonly range?: { readonly min?: number; readonly max?: number };
  /** Each value explained: every enum, boolean and list with fixed choices. */
  readonly options?: readonly SettingOption[];
  readonly risk: SettingRisk;
  /** Present on every high-risk entry. */
  readonly confirm?: SettingConfirm;
  readonly takesEffect: SettingTakesEffect;
  /** The file that reads the setting, and so decides `takesEffect`. */
  readonly source: string;
  /** Other catalogue keys worth reading with this one. */
  readonly related: readonly string[];
}

export type SettingsHelp = Readonly<Record<string, SettingHelp>>;

/** How a saved `remote.httpsPort` comes into use. */
const HTTPS_PORT_STEPS =
  "To move a route that is in place, set up again with the port named: klyro remote setup --https-port <port>, or the port field of Set up. " +
  "When the Tailscale address changes, its port included, each device registers its passkey again with a new code. " +
  "Set up removes the old route only when it is still exactly the one Klyro added, and says so when it leaves one.";

/** How a saved `remote.port` comes into use. */
const BACKEND_PORT_STEPS =
  "To use the new port, set up remote access again: the route Klyro added gets the new port and keeps its Tailscale address, so no device registers again. " +
  "A route Klyro did not add, or one that was changed, is left as it is, and set up then takes another HTTPS port: the Tailscale address changes, so each device registers its passkey again with a new code.";

const EFFORT_OPTIONS: readonly SettingOption[] = [
  { value: "low", text: "Fastest and cheapest; little thinking before acting." },
  { value: "medium", text: "Some thinking; a balance of cost and care." },
  { value: "high", text: "More thinking before each step." },
  { value: "xhigh", text: "Much more thinking; slower and dearer." },
  { value: "max", text: "The most thinking Claude Code allows; the slowest and dearest." },
];

const REMOTE_CONTROL_OPTIONS: readonly SettingOption[] = [
  { value: "off", text: "Starts without Claude Code's Remote Control; you can still turn it on in the session with /remote-control." },
  { value: "owner", text: "Follows your own Claude Code setting for Remote Control." },
];

const onOff = (on: string, off: string): readonly SettingOption[] => [
  { value: "true", text: on },
  { value: "false", text: off },
];

/** The setting a worker on a preview runtime needs, as the texts that offer one name it. */
const PREVIEW_SWITCH = "sessions.worker.allowPreviewRuntime";
/** What the owner accepts with it. */
const PREVIEW_RISK =
  "Klyro's hooks were never tried on a real Codex. At each start Klyro checks one call that its hook must refuse, and the worker gets its task only after that. This shows nothing about another tool or a later call, and this check too was tried on no real Codex. When a hook does not run, Codex's permission profile holds the worker's commands. The hooks read only the text of a command, so a script the worker writes may get past them also while they run. On macOS, before each start, Klyro checks whether a command in such a session finds a way to the GitHub sign-in that gh or git's osxkeychain helper keeps in your Keychain. A worker starts only when the check finds none. The check passed once on a real Codex: version 0.180.0, on one Mac, on 2026-12-30. That is no proof for another Mac or version. The Keychain part is for macOS only, and the other parts of the sandbox check were never run with a real Codex on Linux. It does not look up your other Keychain items, a sign-in for another GitHub host, or one that another program such as Git Credential Manager or GitHub Desktop keeps, and it does not see one you add after the check. If it is wrong, a script the worker writes may merge, approve or make other GitHub calls as you, also while the hooks run.";

/** The four keys each session role has; `who` names the role in the text. */
function roleEntries(role: SessionRole, who: string, compactDefault: string, remoteDefault: string): Record<string, SettingHelp> {
  const key = `sessions.${role}`;
  const fallback = role === "triage" ? "null: the manager's model is used, or the runtime's default when that is unset too." : "null: the runtime's own default model.";
  const effortFallback = role === "triage" ? "null: the manager's effort is used, or the runtime's default when that is unset too." : "null: the runtime's own default effort.";
  const related = [`${key}.model`, `${key}.effort`, `${key}.autoCompactPercent`, `${key}.remoteControl`];
  const others = (self: string) => related.filter((k) => k !== self);
  return {
    [`${key}.model`]: {
      title: `${who} model`,
      what: `The model ${who.toLowerCase()} sessions run on, passed to their runtime.`,
      when: "Use a stronger model for harder work, or a smaller one to spend less of your usage limit.",
      default: fallback,
      risk: "low",
      takesEffect: "next-session",
      source: "src/sessions/service.ts",
      related: others(`${key}.model`),
    },
    [`${key}.effort`]: {
      title: `${who} effort`,
      what: `How much ${who.toLowerCase()} sessions think before acting, passed to their runtime as its effort level.`,
      when: "Raise it when sessions miss things; lower it to save tokens on routine work.",
      default: effortFallback,
      options: EFFORT_OPTIONS,
      risk: "low",
      takesEffect: "next-session",
      source: "src/sessions/service.ts",
      related: others(`${key}.effort`),
    },
    [`${key}.autoCompactPercent`]: {
      title: `${who} auto-compact point`,
      what: `The share of the context window at which a ${who.toLowerCase()} session compacts its conversation. null leaves the runtime's own threshold.`,
      when: "Lower it to keep long sessions lean and cheap; raise it to keep more detail before a compaction.",
      default: compactDefault,
      units: "percent",
      range: { min: 1, max: 100 },
      risk: "low",
      takesEffect: "next-session",
      source: "src/sessions/service.ts",
      related: others(`${key}.autoCompactPercent`),
    },
    [`${key}.remoteControl`]: {
      title: `${who} Remote Control`,
      what: `Whether ${who.toLowerCase()} sessions start with Claude Code's Remote Control. This is Claude Code's feature, not Klyro's remote access.`,
      when: "Set it to owner to follow these sessions from the Claude app, or off to keep them local.",
      default: remoteDefault,
      options: REMOTE_CONTROL_OPTIONS,
      risk: "low",
      takesEffect: "next-session",
      source: "src/sessions/service.ts",
      related: [...others(`${key}.remoteControl`), "remote.enabled"],
    },
    [`${key}.runtime`]: {
      title: `${who} runtime`,
      what: `The AI runtime ${who.toLowerCase()} sessions run on. It is an id from runtimes, or claude-code, which always exists.${role === "worker" ? " A small-ticket worker runs on it too." : ""}`,
      when: `Set it to run these sessions on another configured runtime, such as a second Claude Code install${role === "worker" ? ` or Codex CLI. A worker on Codex CLI is a preview: it is written from Codex's source, and ${NO_REAL_CODEX}. It starts only with ${PREVIEW_SWITCH} on` : ""}.`,
      default: role === "triage" ? "null: the manager's runtime, or defaultRuntime when that is unset too." : "null: defaultRuntime.",
      risk: "high",
      confirm: { text: `New ${who.toLowerCase()} sessions will run on this runtime's program and settings.${role === "worker" ? ` On Codex CLI this is a preview: ${NO_REAL_CODEX}, and what the worker reads, the code and the ticket's text included, goes to your Codex provider, or to the server of the runtime's localModel. It starts only with ${PREVIEW_SWITCH} on.` : ""} Change it?` },
      takesEffect: "next-session",
      source: "src/runtimes/index.ts",
      related: ["defaultRuntime", "runtimes", `${key}.model`, ...(role === "worker" ? [PREVIEW_SWITCH] : [])],
    },
  };
}

/** The runtime of one read-only helper agent; `who` names the helper in the text. */
function helperRuntimeEntry(name: string, who: string): Record<string, SettingHelp> {
  return {
    [`sessions.agentRuntimes.${name}`]: {
      title: `${who} runtime`,
      what: `The AI runtime the helper agent ${name} runs on. It is an id from runtimes, or claude-code, which always exists. On another runtime than the session that calls it, it runs as its own process with klyro helper, and never falls back to another runtime.`,
      when: "Set it for a second opinion from another configured runtime, such as Codex or a second Claude Code install. On Codex it reads with shell commands that Codex's sandbox keeps to the session's folder, without writes or network, and what it reads goes to your Codex provider, or to the server of the runtime's localModel. On OpenCode what it reads in the session's folder, files with secrets included, goes to the provider of the runtime's provider setting, each run costs money there, and no real OpenCode has run.",
      default: "null: the helper runs in the session that calls it.",
      risk: "high",
      confirm: { text: `${name} will run on this runtime's program and settings, and the code and briefs it reads go to that runtime. Change it?` },
      takesEffect: "next-session",
      source: "src/runtimes/catalog.ts",
      related: ["runtimes", "sessions.agents"],
    },
  };
}

const PERMISSION_OPTIONS: readonly SettingOption[] = [
  { value: "acceptEdits", text: "File edits are accepted without asking; other actions still ask." },
  { value: "auto", text: "Claude Code's automatic mode: an automated check reviews each action." },
  { value: "bypassPermissions", text: "Nothing asks: every action runs. Only the sandbox and deny rules still hold." },
  { value: "manual", text: "Every action asks first." },
  { value: "dontAsk", text: "Actions not already allowed are refused instead of asking." },
  { value: "plan", text: "Sessions only plan and change nothing." },
];

/**
 * An old `sessions.*` key the claude-code runtime's settings replaced: still
 * read from a file that sets it, never set by `klyro config set` or the page.
 */
function legacyEntry(key: string, title: string, replacement: string): Record<string, SettingHelp> {
  return {
    [key]: {
      title,
      what: `Read for compatibility only: a config file that sets it still works. It counts as ${replacement} with the same value. ${replacement} wins when only it is set, and a file that sets both to different values does not load.`,
      when: `Never set it: klyro config set refuses it. Set ${replacement} instead.`,
      default: "Unset: Klyro reads the new key.",
      risk: "high",
      confirm: { text: `Set ${replacement} instead.` },
      takesEffect: "next-session",
      source: "src/config.ts",
      related: [replacement],
    },
  };
}

/** Config entries, keyed as `configFields()` keys them. */
const CONFIG_HELP: SettingsHelp = {
  // ---- General ----
  timeZone: {
    title: "Time zone",
    what: "The IANA time zone Klyro uses for away hours, the daily jobs, snapshots and the memory digest.",
    when: "Set it when the machine's clock zone is not the one you work in.",
    default: "The machine's time zone.",
    risk: "low",
    takesEffect: "now",
    source: "src/away.ts",
    related: ["awayHours", "memoryDigest.at"],
  },
  maxWorkingSessions: {
    title: "Most workers at once",
    what: "The most worker sessions running at the same time, across all tracks. The runner starts no new worker past it. A worker that ended its turn and waits, such as for your answer or another ticket, is asleep and does not count, up to twice as many as the limit.",
    when: "Raise it to deliver more tickets in parallel; lower it to spend less of your usage limit or to ease load on the machine.",
    default: "3 workers.",
    units: "sessions",
    range: { min: 1, max: 20 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/runner.ts",
    related: ["track.paused", "track.readyFloor"],
  },
  awayHours: {
    title: "Away hours",
    what: "A daily window in which sessions treat you as away after 30 minutes without a prompt from you. They then send their questions to the decision inbox. The window is { start, end } in 24-hour time.",
    when: "Set it to the hours you are usually off, such as 23:00 to 08:00, so sessions keep working without waiting on chat.",
    default: "null: no away hours; you are away only when you say so with klyro away on.",
    risk: "low",
    takesEffect: "now",
    source: "src/away.ts",
    related: ["timeZone", "push.quietHours"],
  },
  sensitivePaths: {
    title: "Sensitive paths",
    what: "Globs of files, relative to a repo's top folder, such as deploy/** or **/*.pem. The clerk always asks you before it merges a PR that changes one, in every repo, whatever auto_merge says. They add to Klyro's built-in list of workflows, build files, launchers, lockfiles and its own guard and update code; gates.sensitiveExcept removes from it.",
    when: "Add the paths of a repo whose change you want to see before it merges, such as its deploy scripts.",
    default: "[]: only the built-in list.",
    risk: "high",
    confirm: { text: "Removing a glob lets PRs that change those files merge without asking you. Change the list?" },
    takesEffect: "now",
    source: "src/pipeline/sensitive-paths.ts",
    related: ["gates.sensitiveExcept", "track.autoMerge", "track.holdNewDependencies"],
  },

  // ---- Gates ----
  "gates.autoMerge": {
    title: "Auto merge on every track",
    what: "The clerk merges green, approved and settled PRs without asking you, unless the track says otherwise. A track says so with its own autoMerge switch. Each such merge leaves a comment on its PR. A PR that changes a sensitive file still asks, unless gates.sensitiveExcept names the file.",
    when: "Turn it on when you trust the reviews on all your tracks to stand without you.",
    default: "false: the clerk asks you before each merge.",
    options: onOff("Approved PRs merge without asking, unless the track says otherwise.", "Each merge waits for your answer, unless the track says otherwise."),
    risk: "high",
    confirm: { text: "This decides for every track without its own switch whether approved PRs merge without asking you. Change it?" },
    takesEffect: "now",
    source: "src/tracks/registry.ts",
    related: ["track.autoMerge", "gates.requireSignature", "sensitivePaths"],
  },
  "gates.holdNewDependencies": {
    title: "Ask before new dependencies on every track",
    what: "The merge question names each dependency a PR adds or changes, unless the track says otherwise. A track says so with its own holdNewDependencies switch. Off drops only those lines: dependency files still ask through the sensitive-path gate, unless gates.sensitiveExcept names them.",
    when: "Leave it on, so the question tells you which dependencies change.",
    default: "true: the question names them.",
    options: onOff("The merge question names dependency changes.", "The question leaves them out; dependency files still ask through the sensitive-path gate, unless gates.sensitiveExcept names them."),
    risk: "high",
    confirm: { text: "This decides for every track without its own switch whether merge questions name dependency changes. Change it?" },
    takesEffect: "now",
    source: "src/tracks/registry.ts",
    related: ["track.holdNewDependencies", "sensitivePaths"],
  },
  "gates.requireSignature": {
    title: "Passkey for ask-first answers on every track",
    what: "An answer to an ask-first decision, a merge included, needs your passkey signature, unless the track says otherwise. A track says so with its own requireSignature switch. Each answer taken without one is recorded. A merge approved in the web app is signed also with this off, once the Mac has a passkey.",
    when: "Leave it on. Turn it off only when no track has anything at stake.",
    default: "true: ask-first answers need your passkey.",
    options: onOff("Ask-first answers need your passkey, unless the track says otherwise.", "Any answer counts, signed or not, unless the track says otherwise."),
    risk: "high",
    confirm: { text: "This decides for every track without its own switch whether ask-first answers, merges included, need your passkey. Change it?" },
    takesEffect: "now",
    source: "src/tracks/registry.ts",
    related: ["track.requireSignature", "gates.autoMerge"],
  },
  "gates.acceptResults": {
    title: "Accept results without asking",
    what: "What happens when a ships: none ticket, one that opens no PR, reports its result. With auto, the clerk accepts the result and closes the ticket without asking you, when the brief was reviewed as it stands and has no risk: line, and the result's acceptance list marks every item PASS. Each one leaves a comment on the ticket. Any other result still asks. It holds for every track; no track switch overrides it.",
    when: "Set it to auto when you trust your workers' own reports on tickets that change no files.",
    default: "ask: you accept each result in the inbox.",
    options: [
      { value: "ask", text: "Each result waits for your answer in the inbox." },
      { value: "auto", text: "A result that marks every acceptance item PASS closes its ticket without asking, unless its brief has a risk: line or is not reviewed as it stands." },
    ],
    risk: "high",
    confirm: {
      text: "With auto, Klyro closes a ships: none ticket when its result marks every acceptance item PASS, without asking you. The result is posted under your login (a worker's report posts there too), and Klyro does not read it against the brief. Change it?",
    },
    takesEffect: "now",
    source: "src/pipeline/acceptance.ts",
    related: ["gates.autoMerge", "gates.requireSignature"],
  },
  "gates.upheldFindings": {
    title: "Review findings the AI review keeps",
    what: "What happens when a worker contests a finding of the AI review and the next review keeps it. With fix, Klyro tells the worker to fix it and asks you nothing. A finding that cannot be fixed goes to the track's manager, who asks you only when nothing else settles it. With ask, you are asked about each finding the worker contested, and the pull request waits for your answer; one the worker tried to fix goes back to the worker instead. It holds for every track; no track switch overrides it.",
    when: "Set it to ask when you want to decide yourself about each kept finding the worker contested.",
    default: "fix: the worker fixes it, and nobody asks you.",
    options: [
      { value: "fix", text: "Klyro tells the worker to fix the finding. Only the track's manager can ask you about it." },
      { value: "ask", text: "Each kept finding the worker contested waits for your answer in the inbox: accept it, or have the worker fix it. One it tried to fix does not." },
    ],
    risk: "high",
    confirm: {
      text: "With fix, nobody asks you about a finding the AI review keeps: the worker is told to fix it. With ask, each one the worker contested waits for you, but not one it tried to fix. Accepting a finding still needs your signature either way. Change it?",
    },
    takesEffect: "now",
    source: "src/pipeline/held-findings.ts",
    related: ["gates.acceptResults", "gates.requireSignature"],
  },
  "gates.sensitiveExcept": {
    title: "Sensitive files that need no question",
    what: "Files on Klyro's built-in sensitive list whose change no longer makes the clerk ask before a merge. Each entry is a glob, such as build.ts. Start one with owner/repo: to limit it to that repo, as in my-org/app:build.ts. Klyro's own guard and update code needs klyro-sh/klyro: in front. * and ** match no name that starts with a dot, so name .github/** itself. Your own sensitive paths still ask, and so do an ask-before-merge label, a changed dependency while its gate is on, and a track without auto merge. A PR you were already asked about still waits for that answer.",
    when: "Add the files you keep being asked about and always approve.",
    default: "[]: every file on the built-in list asks.",
    risk: "high",
    confirm: { text: "On a track with auto merge, a PR that changes these files merges once it is green and approved, without asking you. The built-in list covers CI workflows, build files, lockfiles, and Klyro's own guard and update code. Change the list?" },
    takesEffect: "now",
    source: "src/pipeline/sensitive-paths.ts",
    related: ["sensitivePaths", "gates.autoMerge", "gates.holdNewDependencies"],
  },
  "gates.messagePeople": {
    title: "Message people without asking",
    what: "What happens when a track's manager wants to message someone other than you and Klyro's sessions. With decide, the manager decides it and goes ahead without asking you. Each use is recorded as a gate-skipped event, and klyro doctor counts them. Workers and the triage still ask. It holds for every track; no track switch overrides it.",
    when: "Set it to decide when you trust your managers to write to other people in your name.",
    default: "ask: you answer each one in the inbox.",
    options: [
      { value: "ask", text: "Each message to other people waits for your answer in the inbox." },
      { value: "decide", text: "A manager goes ahead with the option it recommends, and Klyro records it." },
    ],
    risk: "high",
    confirm: {
      text: "With decide, a manager goes ahead and messages people other than you without asking you and without your passkey. Klyro records the decision, but does not check what the manager then does. Change it?",
    },
    takesEffect: "now",
    source: "src/decisions/inbox.ts",
    related: ["gates.breakingChanges", "gates.requireSignature"],
  },
  "gates.breakingChanges": {
    title: "Break existing users without asking",
    what: "What happens when a track's manager wants to change a public contract in a way that breaks existing users. With decide, the manager decides it and goes ahead without asking you. Each use is recorded as a gate-skipped event, and klyro doctor counts them. Workers and the triage still ask. It holds for every track; no track switch overrides it.",
    when: "Set it to decide when nobody depends on your public contracts yet.",
    default: "ask: you answer each one in the inbox.",
    options: [
      { value: "ask", text: "Each breaking change waits for your answer in the inbox." },
      { value: "decide", text: "A manager goes ahead with the option it recommends, and Klyro records it." },
    ],
    risk: "high",
    confirm: {
      text: "With decide, a manager goes ahead with changes that break existing users without asking you and without your passkey. Klyro records the decision, but does not check what the manager then does. Change it?",
    },
    takesEffect: "now",
    source: "src/decisions/inbox.ts",
    related: ["gates.messagePeople", "gates.requireSignature"],
  },
  "gates.folderTrust": {
    title: "Repositories whose worker folders need no question",
    what: "Repositories whose new worker folders the clerk trusts without asking you. Name each as owner/repo in lower case. This is for workers on Claude Code and on Codex CLI. Each folder is still checked: it must be Klyro's own worktree for a working ticket, or the clerk asks you. The clerk does not trust a folder that holds project settings files of the worker's own runtime: on Claude Code it asks you, on Codex CLI you answer in the session's window. Each use is recorded as a gate-skipped event. A listed repository still asks after you chose ask-each-time or revoked its standing approval, or when a question about it is open or ran out unanswered.",
    when: "Add a repository when you always trust its new worker folders. To stop it, remove the repository from this list; klyro repo-trust revoke does not stop the list.",
    default: "[]: the clerk asks you for each new worker folder, unless you signed a standing approval for its repository.",
    risk: "high",
    confirm: {
      text: "The clerk will trust new worker folders of every repository on this list without asking you and without your passkey, for as long as it is listed. A trusted folder lets Claude Code or Codex load the project settings and hooks in it. Klyro still checks each folder and records each use. Only removing a repository from the list stops it. Change the list?",
    },
    takesEffect: "now",
    source: "src/pipeline/trust.ts",
    related: ["gates.requireSignature"],
  },

  // ---- Sessions ----
  defaultRuntime: {
    title: "Default runtime",
    what: `The AI runtime every session role and the blind pick run on when they name none. It is an id from runtimes, or claude-code, which always exists. A codex runtime runs only the worker's sessions, as a preview: ${NO_REAL_CODEX}, and it starts only with ${PREVIEW_SWITCH} on. The manager and the triage do not start on it, so give them a runtime of their own.`,
    when: "Change it to move every role that names no runtime to another configured runtime at once.",
    default: "claude-code: Claude Code, as runtimes.claude-code configures it.",
    risk: "high",
    confirm: { text: `Every new session and blind pick that names no runtime will run this runtime's program. A codex runtime runs only the worker's sessions, as a preview: ${NO_REAL_CODEX}, and what it reads goes to your Codex provider, or to the server of the runtime's localModel. It starts only with ${PREVIEW_SWITCH} on. Change it?` },
    takesEffect: "next-session",
    source: "src/runtimes/index.ts",
    related: ["runtimes", "sessions.manager.runtime", "sessions.worker.runtime", "sessions.triage.runtime", "sessions.track-author.runtime", "inbox.blindPickRuntime", PREVIEW_SWITCH],
  },
  runtimes: {
    title: "Runtimes",
    what: `The AI runtimes Klyro may run, by id, such as { "claude-code": { "kind": "claude-code", "command": "/opt/claude" } }. Each has a kind (claude-code, codex, local-pi for a model on this machine, or opencode) and that kind's settings. A local-pi runtime takes only local, its server and model, and answers one-shot prompts: klyro local-ask and the blind pick. A codex runtime takes command and, for a model on this machine, localModel. It answers the blind pick and runs a read-only helper bound to it. It can also run a worker, as a preview: ${NO_REAL_CODEX}. An opencode runtime takes provider and command, and answers the blind pick and runs a read-only helper bound to it, with your own API key of Anthropic or OpenAI: ${NO_REAL_OPENCODE}. The id claude-code exists without an entry, with Claude Code's defaults.`,
    when: "Under Runtimes in Safety, change how Claude Code runs, or add a runtime: a second install under another id, Codex for the blind pick, a reviewer or a worker, a local model, or OpenCode for the blind pick or a reviewer with your own API key. Only klyro config set runtimes in a terminal sets them all at once.",
    default: "{}: only claude-code, with its defaults.",
    risk: "high",
    confirm: { text: "This changes which program every session on these runtimes runs and with what permissions, and it can turn Klyro's guard off. Change the runtimes?" },
    takesEffect: "next-session",
    source: "src/runtimes/index.ts",
    related: ["defaultRuntime", "runtimes.claude-code.command", "runtimes.claude-code.permissionMode", "runtimes.claude-code.plugin"],
  },
  "runtimes.claude-code.command": {
    title: "Claude Code command",
    what: "The Claude Code CLI Klyro runs for every session on the claude-code runtime: a name on PATH or an absolute path.",
    when: "Change it only when Claude Code is installed under another name or outside PATH.",
    default: "claude, found on PATH.",
    risk: "high",
    confirm: { text: "Every new session will run the program named here, with your sign-in, and Klyro's rules hold only as far as that program applies them. Change it?" },
    takesEffect: "next-session",
    source: "src/runtimes/claude-code/index.ts",
    related: ["runtimes.claude-code.plugin", "runtimes.claude-code.permissionMode", "sessions.claude"],
  },
  "runtimes.claude-code.permissionMode": {
    title: "Permission mode",
    what: "How much a session on the claude-code runtime may do without asking. Klyro passes it to Claude Code as --permission-mode for every such session.",
    when: "Change it only when you know which prompts you want sessions to skip or keep.",
    default: "null: Claude Code's own default mode.",
    options: PERMISSION_OPTIONS,
    risk: "high",
    confirm: { text: "This changes what every new session may do without asking you. Change the permission mode?" },
    takesEffect: "next-session",
    source: "src/runtimes/claude-code/index.ts",
    related: ["sessions.sandbox.enabled", "runtimes.claude-code.plugin", "sessions.permissionMode"],
  },
  "runtimes.claude-code.plugin": {
    title: "Klyro plugin",
    what: "Loads Klyro's plugin, with its rules and its guard, into every session on the claude-code runtime. It is a Claude Code plugin with the rules, the playbooks, the helper agents and the guard that refuses merges, approvals and credential reads.",
    when: "Leave it on. Turn it off only to debug a session without Klyro's plugin.",
    default: "true: every session loads the plugin.",
    options: onOff("Sessions load Klyro's rules, playbooks, helpers and guard.", "Sessions start without them: no guard, and no Klyro playbook."),
    risk: "high",
    confirm: { value: false, text: "New sessions will start without Klyro's rules and guard, so nothing refuses a merge, an approval or a credential read. Turn the plugin off?" },
    takesEffect: "next-session",
    source: "src/runtimes/claude-code/index.ts",
    related: ["sessions.sandbox.enabled", "runtimes.claude-code.command", "sessions.plugin"],
  },
  ...legacyEntry("sessions.claude", "Claude Code command (old key)", "runtimes.claude-code.command"),
  ...legacyEntry("sessions.permissionMode", "Permission mode (old key)", "runtimes.claude-code.permissionMode"),
  ...legacyEntry("sessions.plugin", "Klyro plugin (old key)", "runtimes.claude-code.plugin"),
  ...roleEntries("manager", "Manager", "50 percent.", "owner: follows your own Claude Code setting."),
  ...roleEntries("worker", "Worker", "null: the runtime's own threshold.", "off: workers start without Remote Control."),
  [PREVIEW_SWITCH]: {
    title: "Allow a preview runtime",
    what: `Whether a worker may run on a runtime that is only a preview for it. Today that is Codex CLI: ${NO_REAL_CODEX}. ${PREVIEW_RISK}`,
    when: "Turn it on to try workers on Codex CLI, on a repository where a mistake costs little. A worker that already runs is not stopped when you turn it off.",
    default: "false: no worker starts on a preview runtime.",
    options: onOff("A worker may start on a preview runtime that its runtime setting names.", "A worker whose runtime is a preview does not start, and klyro doctor says so."),
    risk: "high",
    confirm: { value: true, text: `This lets workers run on a preview runtime, today Codex CLI. ${PREVIEW_RISK} Allow it?` },
    takesEffect: "next-session",
    source: "src/runtimes/capabilities.ts",
    related: ["sessions.worker.runtime", "defaultRuntime", "runtimes"],
  },
  "sessions.worker.small.model": {
    title: "Small-ticket worker model",
    what: "The model of a worker the runner starts on a brief marked size: small.",
    when: "Set a smaller model so small tickets cost less.",
    default: "null: the worker's own model.",
    risk: "low",
    takesEffect: "next-session",
    source: "src/sessions/service.ts",
    related: ["sessions.worker.small.effort", "sessions.worker.model"],
  },
  "sessions.worker.small.effort": {
    title: "Small-ticket worker effort",
    what: "The effort of a worker the runner starts on a brief marked size: small.",
    when: "Set a lower effort so small tickets cost less.",
    default: "null: the worker's own effort.",
    options: EFFORT_OPTIONS,
    risk: "low",
    takesEffect: "next-session",
    source: "src/sessions/service.ts",
    related: ["sessions.worker.small.model", "sessions.worker.effort"],
  },
  ...roleEntries("triage", "Triage", "null: the runtime's own threshold.", "off: the triage starts without Remote Control."),
  ...roleEntries("track-author", "Track author", "null: the runtime's own threshold.", "off: the track author starts without Remote Control."),
  "sessions.agents": {
    title: "Helper agent models",
    what: "A model per helper agent, such as klyro-lookup, replacing the one its file ships with. An agent left out keeps its shipped model. Set it in the Roles section.",
    when: "Move a helper to a stronger model when its work falls short, or to a smaller one to save tokens.",
    default: "{}: every helper keeps the model its file ships with.",
    options: [
      { value: "haiku", text: "The smallest and cheapest model." },
      { value: "sonnet", text: "The middle model." },
      { value: "opus", text: "A strong model for judgement work." },
      { value: "fable", text: "The strongest model." },
    ],
    risk: "low",
    takesEffect: "next-session",
    source: "src/roles.ts",
    related: ["sessions.worker.model", "sessions.manager.model"],
  },
  ...helperRuntimeEntry("klyro-brief-reviewer", "Brief reviewer"),
  ...helperRuntimeEntry("klyro-code-reviewer", "Code reviewer"),
  ...helperRuntimeEntry("klyro-premise-checker", "Premise checker"),
  ...helperRuntimeEntry("klyro-security-reviewer", "Security reviewer"),
  "sessions.sandbox.enabled": {
    title: "Session sandbox",
    what: "Denies every session your credentials and Klyro's secrets, and runs workers in the runtime's OS sandbox. These are Klyro's own security settings, which every session starts with: deny rules, and for workers the sandbox with a network allowlist.",
    when: "Leave it on. Turning it off lets sessions read your credentials and reach any host.",
    default: "true: sessions start sandboxed.",
    options: onOff("Deny rules for every session, and the runtime's OS sandbox for workers.", "No deny rules and no sandbox: a session can read your credentials and reach any host. A worker on Codex CLI does not start."),
    risk: "high",
    confirm: { value: false, text: "New sessions will start without deny rules or an OS sandbox, so a prompt injection could read your credentials. A worker on Codex CLI does not start at all while it is off. Turn the sandbox off?" },
    takesEffect: "next-session",
    source: "src/sessions/sandbox.ts",
    related: ["sessions.sandbox.whenUnavailable", "sessions.sandbox.writable", "sessions.network.allow"],
  },
  "sessions.sandbox.whenUnavailable": {
    title: "When the sandbox cannot run",
    what: "What a worker does where the runtime's OS sandbox cannot run, such as Linux without bubblewrap or socat. A worker on Codex CLI never starts without its sandbox, whatever this says.",
    when: "Keep refuse. Choose guard-only only on a machine where you cannot install the sandbox's tools.",
    default: "refuse: no worker starts.",
    options: [
      { value: "refuse", text: "Starts no worker until the sandbox can run." },
      { value: "guard-only", text: "Starts the worker with the deny rules and the plugin's guard, but no OS sandbox. A worker on Codex CLI still does not start." },
    ],
    risk: "high",
    confirm: { text: "Where the runtime's OS sandbox cannot run, guard-only starts workers without it, held only by deny rules and the guard; refuse starts no worker. A worker on Codex CLI never starts without its sandbox. Change it?" },
    takesEffect: "next-session",
    source: "src/sessions/service.ts",
    related: ["sessions.sandbox.enabled"],
  },
  "sessions.sandbox.writable": {
    title: "More writable folders",
    what: "Folders a worker's sandboxed commands may write to, beside its worktree, the temp folder and the package caches.",
    when: "Add a folder a repo's build must write to, such as a tool's own cache.",
    default: "[]: none beyond the worktree, temp and package caches.",
    risk: "high",
    confirm: { text: "Workers will be able to write to these folders. Change the list?" },
    takesEffect: "next-session",
    source: "src/sessions/sandbox.ts",
    related: ["sessions.sandbox.enabled", "sessions.network.allow"],
  },
  "sessions.network.allow": {
    title: "More allowed hosts",
    what: "Hosts a worker's sandboxed commands may reach, beside GitHub and the package registries. *.example.com covers subdomains.",
    when: "Add a host a repo's build or tests need, such as a private registry.",
    default: "[]: only GitHub and the package registries.",
    risk: "high",
    confirm: { text: "Workers will be able to send data to these hosts. Change the list?" },
    takesEffect: "next-session",
    source: "src/sessions/sandbox.ts",
    related: ["sessions.sandbox.writable", "sessions.sandbox.enabled", "sessions.network.egressProxy"],
  },
  "sessions.network.egressProxy": {
    title: "Klyro's egress proxy",
    what: "Sends the network of every worker's sandboxed commands through Klyro's own proxy, which allows the same hosts as before. A worker on Codex CLI never uses it: Codex's own proxy filters its network. With it on, a worker on Claude Code that has a track can use the secrets of the environment bound to that track or its repo. Run klyro install after a change: it schedules the proxy's job, or removes it once no session uses it.",
    when: "Change it while no worker runs: a worker that started before the change cannot be restored after a reboot. While the proxy is down, the workers that use it have no network.",
    default: "false: the proxy of the worker's own runtime filters its network.",
    options: onOff("Workers that start from now on use Klyro's proxy, and none of them starts while it does not answer. A worker on Codex CLI keeps Codex's own.", "Workers that start from now on use their runtime's own proxy."),
    risk: "high",
    confirm: { text: "Workers that start from now on will reach the network another way, except on Codex CLI, and one that runs now cannot be restored after a reboot. Run klyro install after the change. Change it?" },
    takesEffect: "next-session",
    source: "src/sessions/service.ts",
    related: ["sessions.network.allow", "sessions.sandbox.enabled"],
  },

  // ---- Inbox ----
  "inbox.port": {
    title: "Web app port",
    what: "The local port the web app is served on, at http://localhost:<port>. After a change the page answers at the new address once klyro inbox serve restarts, and no longer at the old one. While passkey sign-in is on, each browser signs in there again with its passkey.",
    when: "Change it when another program already uses the port. If the new port is taken, neither this page nor the Tailscale page comes up: run klyro config set inbox.port <port> with a free port in a terminal on Klyro's Mac, then restart klyro inbox serve.",
    default: "6767.",
    units: "port",
    range: { min: 1024, max: 65535 },
    risk: "low",
    takesEffect: "restart",
    source: "src/commands/decisions.ts",
    related: ["remote.port"],
  },
  "inbox.blindPickModel": {
    title: "Blind pick model",
    what: "The model of the second, blind pick on important decisions, made without seeing the session's recommendation.",
    when: "Set a model to have the blind pick run on a different model from the sessions.",
    default: "null: the blind pick runtime's default model.",
    risk: "low",
    takesEffect: "now",
    source: "src/context.ts",
    related: ["inbox.blindPickRuntime"],
  },
  "inbox.blindPickRuntime": {
    title: "Blind pick runtime",
    what: "The AI runtime the second, blind pick runs on: an id from runtimes, or claude-code, which always exists.",
    when: "Set it to have the blind pick run on another configured runtime.",
    default: "null: defaultRuntime.",
    risk: "high",
    confirm: { text: "The blind pick on important decisions will run this runtime's program. Change it?" },
    takesEffect: "now",
    source: "src/runtimes/index.ts",
    related: ["inbox.blindPickModel", "defaultRuntime"],
  },

  // ---- Snapshots ----
  "snapshots.dir": {
    title: "Snapshot folder",
    what: "Where the daily snapshots go: an absolute path outside Klyro's own folders.",
    when: "Point it at a folder your backups cover.",
    default: "null: ~/klyro-snapshots.",
    risk: "low",
    takesEffect: "now",
    source: "src/snapshot.ts",
    related: ["snapshots.keepDays"],
  },
  "snapshots.keepDays": {
    title: "Snapshot days kept",
    what: "How many days of daily snapshots to keep; older ones are removed.",
    when: "Raise it to keep more history; lower it to save disk.",
    default: "14 days.",
    units: "days",
    range: { min: 1, max: 365 },
    risk: "low",
    takesEffect: "now",
    source: "src/snapshot.ts",
    related: ["snapshots.dir"],
  },

  // ---- Self-improvement ----
  "selfImprovement.enabled": {
    title: "Self-improvement",
    what: "Runs the daily friction triage, a model session that fixes the causes of logged friction, and the weekly scorecard.",
    when: "Turn it off to spend no tokens on Klyro's own improvement.",
    default: "true: the triage and the scorecard run.",
    options: onOff("The daily triage and the weekly scorecard run when due.", "Neither runs."),
    risk: "low",
    takesEffect: "now",
    source: "src/commands/extras.ts",
    related: ["selfImprovement.triageStopAfter", "selfImprovement.fixes", "selfImprovement.repo"],
  },
  "selfImprovement.repo": {
    title: "Klyro repository",
    what: "The Klyro repository, as owner/repo, that the triage sends its fixes to.",
    when: "Set it to your own fork or the origin of your clone.",
    default: "klyro-sh/klyro.",
    risk: "high",
    confirm: { text: "The triage will send fixes and issues about Klyro to this repository. Change it?" },
    takesEffect: "now",
    source: "src/commands/tracks.ts",
    related: ["selfImprovement.fixes"],
  },
  "selfImprovement.triageStopAfter": {
    title: "Triage stop rule",
    what: "After this many triage runs in a row with no result, the triage stops starting sessions. A run has no result when it fixed nothing and opened no PR or issue. klyro triage --resume lets it start sessions again. 0 never stops.",
    when: "Lower it to stop spending sooner when the triage finds nothing.",
    default: "3 runs.",
    units: "runs",
    range: { min: 0, max: 30 },
    risk: "low",
    takesEffect: "now",
    source: "src/commands/extras.ts",
    related: ["selfImprovement.enabled"],
  },
  "selfImprovement.fixes": {
    title: "What the triage does with a fix",
    what: "Whether the triage only files an issue for a fix to Klyro, or makes the fix and opens a PR.",
    when: "Choose prs once you trust the triage's fixes.",
    default: "issues: it files an issue with the cause and the fix it proposes.",
    options: [
      { value: "issues", text: "Opens an issue in selfImprovement.repo with the cause and the proposed fix." },
      { value: "prs", text: "Makes the fix and opens a PR, from a fork when you cannot push to the repo." },
    ],
    risk: "high",
    confirm: { text: "With prs, the triage writes and pushes code changes to Klyro on its own; with issues, it only files an issue. Change what it does with fixes?" },
    takesEffect: "now",
    source: "src/commands/extras.ts",
    related: ["selfImprovement.repo", "selfImprovement.autoMerge"],
  },
  "selfImprovement.autoMerge": {
    title: "Merge the triage's pull requests by itself",
    what:
      "Whether the clerk merges the daily triage's pull requests without asking you, once approved, green and settled. It waits for a reviewer's approval, for the checks, for Klyro's security and code review too while selfImprovement.qualityGate is on, and until the pull request settled. " +
      "It still asks about sensitive files, a fixed list of Klyro's own code (what decides these merges, what guards this machine, its secrets and your devices, what a session is told, what its commands refuse, what the web API accepts, what makes a brief count as ready, how the page has you sign, what shows or records a loosened setting, what keeps Klyro's state and events whole and what sets up what a machine runs), new dependencies while gates.holdNewDependencies is on, and an ask-before-merge label on the pull request. A change to any other file merges. Each merge leaves a comment on the pull request. No track's switch and no gate changes this. " +
      "It does nothing while updates.auto is on and updates.channel is branch: this machine then installs what is merged by itself, so the clerk asks about each one. Once one of them changes, merges nobody was asked about reach this machine with the next update. " +
      "In klyro-sh/klyro, Klyro's own repository, only pull requests that change nothing but changelog entries and SPEC.md merge without a question: any other change, a test too, can reach the machines of others, who install or work on Klyro from that branch.",
    when: "Turn it on once you trust the triage's fixes and their reviews.",
    default: "false: the clerk asks you before each merge, and your answer needs the passkey while selfImprovement.requireSignature is on.",
    options: onOff("A ready pull request of the triage merges without asking, unless something in it asks.", "The clerk asks you about each one."),
    risk: "high",
    confirm: {
      value: true,
      text: "Klyro will merge the triage's changes to its own code without asking you. It does nothing while updates.auto is on and updates.channel is branch: this machine then installs what is merged by itself, so Klyro keeps asking you about each one. Once one of them changes, merges nobody was asked about reach this machine with the next update. In klyro-sh/klyro, Klyro's own repository, only pull requests that change nothing but changelog entries and SPEC.md merge without a question. Turn it on?",
    },
    takesEffect: "now",
    source: "src/pipeline/triage-changes.ts",
    related: ["selfImprovement.requireSignature", "selfImprovement.qualityGate", "selfImprovement.fixes", "selfImprovement.repo", "gates.sensitiveExcept", "gates.holdNewDependencies", "updates.auto", "updates.channel"],
  },

  "selfImprovement.requireSignature": {
    title: "Passkey for merges of the triage's pull requests",
    what:
      "Whether your answer to the question to merge a pull request of the daily triage counts only with your passkey signature. " +
      "Off, an unsigned answer counts when you give it with klyro decision answer in a terminal, or on the localhost page while no passkey is registered on the Mac. Once one is, an answer on the page is signed all the same, and one from the Tailscale page or the mobile app always is. A signature that does not verify never counts. " +
      "An unsigned answer rests on the guard and on the command's own refusal alone, which keep Klyro's sessions from answering in your name. That goes also for the triage session that wrote the pull request, which has no OS sandbox. A script that writes such an answer straight into Klyro's files passes both, and only the signature shows that it is not yours. " +
      "While updates.auto is on and updates.channel is branch, this machine installs what such an answer merges. " +
      "Each merge on an unsigned answer leaves a comment on the pull request. No track's switch and no gate changes this, and it changes no other decision.",
    when: "Leave it on. Turn it off only when you must answer in a terminal and accept that risk.",
    default: "true: only a signed answer counts.",
    options: onOff("Your answer counts only with your passkey signature.", "An unsigned answer from a terminal, or from the localhost page while no passkey is registered, counts too."),
    risk: "high",
    confirm: {
      value: false,
      text: "Klyro will merge the triage's changes to its own code on an answer without your passkey. Only the guard and the command's own refusal then keep a session from answering in your name, also the triage session that wrote the pull request, which has no OS sandbox. A script that writes such an answer straight into Klyro's files passes both. While updates.auto is on and updates.channel is branch, this machine installs what such an answer merges. Turn it off?",
    },
    takesEffect: "now",
    source: "src/decisions/inbox.ts",
    related: ["selfImprovement.autoMerge", "selfImprovement.qualityGate", "gates.requireSignature", "updates.auto", "updates.channel"],
  },

  "selfImprovement.qualityGate": {
    title: "Security scan and code review for the triage's pull requests",
    what:
      "Whether a pull request of the daily triage must pass Klyro's own security scan and code review before it merges. They are klyro/security and klyro/review, and both must pass on its head before the clerk asks you about it or merges it. " +
      "Off, nothing of Klyro scans the pull request for a secret or reviews it before it merges. The question then says so. " +
      "GitHub's approval and checks stay needed, and a klyro/security or klyro/review that failed or is pending still stops it there. " +
      "With selfImprovement.autoMerge on too, a pull request in which nothing asks merges on GitHub's approval and checks alone. " +
      "With selfImprovement.requireSignature off as well, only GitHub's approval and checks are left between the triage session, which has no OS sandbox, and the branch. " +
      "Each merge without a passed result leaves a comment on the pull request that names it. No track's switch and no gate changes this, and a track's qualityGate switch is another setting.",
    when: "Leave it on. Turn it off only when the repository's own reviewer and checks are enough for you.",
    default: "true: both results must have passed on the head.",
    options: onOff("A pull request of the triage waits until both results passed on its head.", "It needs only GitHub's approval and checks, and the triage skips Klyro's scan and review."),
    risk: "high",
    confirm: {
      value: false,
      text: "Nothing of Klyro will scan the triage's pull requests for a secret or review them before they merge. With selfImprovement.autoMerge on, a pull request in which nothing asks then merges on GitHub's approval and checks alone. With selfImprovement.requireSignature off as well, only GitHub's approval and checks are left between the triage session, which has no OS sandbox, and the branch. Turn it off?",
    },
    takesEffect: "now",
    source: "src/pipeline/triage-changes.ts",
    related: ["selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.fixes", "track.qualityGate"],
  },

  // ---- Push notifications ----
  "push.decisions": {
    title: "Push for decisions",
    what: "Sends a push notification to your phones for each new decision in the Inbox, other than a merge. Its title is the question, which Apple or Google can read.",
    when: "Turn it off when you look at the Inbox often enough yourself.",
    default: "true: each new decision sends a push.",
    options: onOff("Each new decision sends a push.", "No push goes out for one, and none later for those that came meanwhile."),
    risk: "low",
    takesEffect: "now",
    source: "src/push/notify.ts",
    related: ["push.merges", "push.quietHours"],
  },
  "push.merges": {
    title: "Push for merges",
    what: "Sends a push notification to your phones for each merge that asks for your approval. Its title is the question, which Apple or Google can read.",
    when: "Turn it off when merges can wait until you open Klyro.",
    default: "true: each merge that asks sends a push.",
    options: onOff("Each merge that asks for your approval sends a push.", "No push goes out for one, and none later for those that came meanwhile."),
    risk: "low",
    takesEffect: "now",
    source: "src/push/notify.ts",
    related: ["push.decisions", "push.quietHours"],
  },
  "push.questions": {
    title: "Push for workers' questions",
    what: "Sends a push notification to your phones for each question a worker asks its manager. Its title names the ticket and never holds the worker's text.",
    when: "Turn it off when you leave workers' questions to their managers.",
    default: "true: each worker's question sends a push.",
    options: onOff("Each question of a worker sends a push.", "No push goes out for one, and none later for those that came meanwhile."),
    risk: "low",
    takesEffect: "now",
    source: "src/push/notify.ts",
    related: ["push.decisions", "push.quietHours"],
  },
  "push.failedChecks": {
    title: "Push for failed checks",
    what: "Sends a push notification to your phones for each failed CI run on a ticket's pull request. Its title names the pull request.",
    when: "Turn it off when you leave failed checks to the workers.",
    default: "true: each failed CI run on a ticket sends a push.",
    options: onOff("Each failed CI run on a ticket sends a push.", "No push goes out for one, and none later for those that came meanwhile."),
    risk: "low",
    takesEffect: "now",
    source: "src/push/notify.ts",
    related: ["push.decisions", "push.quietHours"],
  },
  "push.quietHours": {
    title: "Quiet push notifications",
    what: "Sends no push notification inside your away hours, and one after them for all that still waits. Klyro away on alone does not make it quiet.",
    when: "Turn it on when your away hours are the hours you sleep.",
    default: "false: a push goes out at any time.",
    options: onOff("Nothing is sent inside awayHours; one push follows after them.", "A push goes out at any time."),
    risk: "low",
    takesEffect: "now",
    source: "src/push/notify.ts",
    related: ["awayHours", "timeZone"],
  },
  // ---- Memory digest ----
  "memoryDigest.enabled": {
    title: "Memory digest",
    what: "Writes a daily digest of what sessions saved to and retired from repo memory, to reports/memory-<date>.md. Code only, no model.",
    when: "Turn it off when you do not read the digest.",
    default: "true: the digest is written daily.",
    options: onOff("The hourly job writes the day's digest.", "No digest is written."),
    risk: "low",
    takesEffect: "now",
    source: "src/memory-digest.ts",
    related: ["memoryDigest.at", "memoryDigest.minActivity"],
  },
  "memoryDigest.at": {
    title: "Memory digest time",
    what: "The local time, in timeZone, from which the hourly job writes the day's digest, as HH:MM.",
    when: "Set it to just before you usually read it.",
    default: "09:00.",
    risk: "low",
    takesEffect: "now",
    source: "src/memory-digest.ts",
    related: ["memoryDigest.enabled", "timeZone"],
  },
  "memoryDigest.minActivity": {
    title: "Memory digest threshold",
    what: "The activity (facts added, facts retired and new recalls) a repo needs since its last digest to be listed.",
    when: "Raise it to list only busy repos.",
    default: "3 changes.",
    units: "changes",
    range: { min: 1, max: 1000 },
    risk: "low",
    takesEffect: "now",
    source: "src/memory-digest.ts",
    related: ["memoryDigest.enabled"],
  },

  // ---- Remote access ----
  "remote.enabled": {
    title: "Remote access",
    what: "Serves Inbox, Sessions, More and the OAuth approval page to your other devices over Tailscale, through tailscale serve. klyro remote setup turns it on.",
    when: "Turn it on to answer decisions from your phone.",
    default: "false: Klyro is served only on this machine.",
    options: onOff("Served over Tailscale to your own login.", "Served only on localhost."),
    risk: "high",
    confirm: { value: true, text: "Klyro will be reachable from your Tailscale devices. Change remote access?" },
    takesEffect: "now",
    source: "src/remote/access.ts",
    related: ["remote.login", "remote.full", "remote.port", "remote.httpsPort"],
  },
  "remote.login": {
    title: "Remote login",
    what: "The only Tailscale login let in, recorded by klyro remote setup.",
    when: "Leave it to klyro remote setup.",
    default: "null: set by klyro remote setup.",
    risk: "high",
    confirm: { text: "This Tailscale login will be the one let in to Klyro from other devices. Change it?" },
    takesEffect: "now",
    source: "src/remote/access.ts",
    related: ["remote.enabled"],
  },
  "remote.port": {
    title: "Remote backend port",
    what: "The loopback port tailscale serve proxies to; nothing else reaches it. Set up reads it, and Klyro listens on the port of the route that set up recorded, so saving a new one moves nothing by itself.",
    when: `Change it when another program already uses the port. ${BACKEND_PORT_STEPS}`,
    default: "6780.",
    units: "port",
    range: { min: 1024, max: 65535 },
    risk: "high",
    confirm: { text: "The next set up of remote access will use this local port; saving it changes no route that is there now. Change it?" },
    takesEffect: "remote-setup",
    source: "src/remote/admin.ts",
    related: ["remote.enabled", "inbox.port"],
  },
  "remote.httpsPort": {
    title: "Remote HTTPS port",
    what: "The HTTPS port klyro remote setup tries when 443 is taken in your own serve config. It is read only when set up adds a route: a route in place keeps its port, so saving a new one moves nothing by itself.",
    when: `Change it when 8443 is taken too. ${HTTPS_PORT_STEPS}`,
    default: "8443.",
    units: "port",
    range: { min: 1, max: 65535 },
    risk: "high",
    confirm: { text: "The next set up of remote access that adds a route will try this HTTPS port when 443 is taken; saving it changes no route that is there now. Change it?" },
    takesEffect: "remote-setup",
    source: "src/remote/admin.ts",
    related: ["remote.enabled", "remote.port"],
  },
  "remote.full": {
    title: "Full portal over Tailscale",
    what: "Serves the whole portal, owner actions and web terminal included, over Tailscale to your login. That is every localhost route, not only Inbox, Sessions, More and the OAuth approval page, and only on an untagged device. Passkey registration and enrollment stay on the localhost page.",
    when: "Turn it on to run Klyro from another laptop on your tailnet without an SSH tunnel.",
    default: "false: only Inbox, Sessions, More and the OAuth approval page are served remotely.",
    options: onOff("Every page, action and the terminal over Tailscale.", "Only Inbox, Sessions, More and the OAuth approval page over Tailscale."),
    risk: "high",
    confirm: { value: true, text: "While remote access is on, anyone holding an unlocked device signed in to your Tailscale login can then use the whole portal: every owner action (starting, stopping and typing into sessions, ticket status and merges, the runner and the clerk, health actions and settings) and the web terminal, which runs commands on Klyro's Mac as you. While identity.signIn is on, the device also needs a passkey sign-in; while it is off, it needs none. Turn the full portal on?" },
    takesEffect: "now",
    source: "src/remote/access.ts",
    related: ["remote.enabled"],
  },

  // ---- Sign-in ----
  "identity.signIn": {
    title: "Passkey sign-in",
    what: "Asks for your passkey on the localhost page and the Tailscale page. Without a signed-in session, every API call and the web terminal are refused. On the Tailscale page a device needs a code for its first sign-in: from klyro identity code for a passkey it has, or from klyro remote enroll to register one. A change counts within 5 seconds.",
    when: "Leave it on, so a program that can reach the port, such as a Klyro session, cannot act as you. Turn it off only when a program of your own must call the API, or while you cannot sign in: any local program, and any device let in over Tailscale, can then act as you.",
    default: "true: both pages ask for a passkey sign-in.",
    options: onOff("Both pages need a passkey sign-in.", "Any local program that can reach the port is trusted, and any device let in over Tailscale."),
    risk: "high",
    confirm: {
      text: "Turning sign-in off lets any local program, and any device let in over Tailscale, act as you without a sign-in. Turning it on needs a passkey that is yours, and a code from klyro identity code for the first sign-in; streams and terminals already open without a sign-in end within seconds. Change it?",
    },
    takesEffect: "now",
    source: "src/context.ts",
    related: ["remote.enabled"],
  },

  // ---- Quality gate ----
  "qualityGate.requiredScanners": {
    title: "Required scanners",
    what: "Scanners whose absence keeps klyro/security from passing. A scanner left out may be missing: the gap is written in the status and the PR body instead. cve-lite sends the names and versions of all packages in a changed lockfile, private ones included, to OSV and npm. As a required scanner it blocks a pull request whose requirements.txt has no exact versions, because it cannot check them.",
    when: "Add a scanner once it is installed, so a missing one blocks the merge.",
    default: "[\"gitleaks\"]: only gitleaks is required.",
    options: [
      { value: "gitleaks", text: "Finds secrets in the change." },
      { value: "osv-scanner", text: "Finds known vulnerabilities in dependencies." },
      { value: "semgrep", text: "Finds unsafe code patterns." },
      { value: "cve-lite", text: "Finds known vulnerabilities in JavaScript and Python dependencies, with a fix command where it changes the found package itself. Install it with brew install cve-lite-cli or npm install -g cve-lite-cli." },
    ],
    risk: "high",
    confirm: { text: "This changes which scanners must run before a PR can pass the security check. Change the list?" },
    takesEffect: "now",
    source: "src/quality/report.ts",
    related: ["qualityGate.semgrepConfig", "track.qualityGate"],
  },
  "qualityGate.semgrepConfig": {
    title: "Semgrep ruleset",
    what: "The ruleset klyro check scan passes to semgrep as --config.",
    when: "Set your own ruleset. auto needs semgrep's metrics on, so it is not the default.",
    default: "p/default.",
    risk: "high",
    confirm: { text: "This changes which rules semgrep checks PRs against. Change the ruleset?" },
    takesEffect: "now",
    source: "src/quality/scan.ts",
    related: ["qualityGate.requiredScanners"],
  },

  // ---- GitHub ----
  "github.searchSpacingMs": {
    title: "Search spacing",
    what: "The pause between two GitHub searches, so bursts stay under GitHub's search limit.",
    when: "Raise it if GitHub answers with secondary rate limits.",
    default: "2000 milliseconds.",
    units: "milliseconds",
    range: { min: 0, max: 60000 },
    risk: "low",
    takesEffect: "now",
    source: "src/cli.ts",
    related: [],
  },
  "github.budgetGuardPercent": {
    title: "Budget guard",
    what: "Below this share of the owner's GitHub GraphQL or core budget, Klyro reads less from GitHub. The runner then skips its reads, the clerk reads only tickets with an open PR, wait-review sleeps until the reset, and sessions' gh reads are refused. 0 turns the guard off.",
    when: "Raise it to keep more of the budget for your own use; set 0 to turn the guard off.",
    default: "20 percent.",
    units: "percent",
    range: { min: 0, max: 50 },
    risk: "low",
    takesEffect: "now",
    source: "src/github/budget-guard.ts",
    related: ["github.searchSpacingMs"],
  },
  "github.acceptedBypass": {
    title: "Accepted branch bypasses",
    what: "Repos whose default-branch bypass klyro doctor names without a warning, because you chose to keep it. Name each as owner/repo. The list changes nothing on GitHub: it only records that someone may bypass the branch because you chose so. Every other gap still warns.",
    when: "Add a repo where you keep an admin bypass on purpose.",
    default: "[]: every bypass warns.",
    risk: "high",
    confirm: { text: "klyro doctor will stop warning that these repos' default branches can be bypassed. Change the list?" },
    takesEffect: "now",
    source: "src/doctor.ts",
    related: [],
  },
  "github.checksApp.id": {
    title: "Klyro checks App",
    what: "The numeric id of your own Klyro GitHub App. With it set, the clerk also counts that App's newest check run on a PR's head for each quality gate context, and that run then decides alone.",
    when: "Set it only for an App whose private key no workflow a PR can change can read: never an Actions secret.",
    default: "null: only the statuses Klyro sets count.",
    range: { max: Number.MAX_SAFE_INTEGER },
    risk: "high",
    confirm: { text: "Check runs from this App will decide the quality gate on their own. Change it?" },
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["track.qualityGate"],
  },

  // ---- Providers ----
  "providers.tracker": {
    title: "Tracker",
    what: "Whether Klyro also runs Linear tracks, whose refs start with linear:. GitHub tracks keep working either way, and pull requests stay on GitHub.",
    when: "The row Linear connection below sets it together with the team mapping, in one save. To change it by hand, select Linear after setting the mapping (providers.linear, under Providers in General in Settings) and the owner-only key.",
    default: "github: GitHub Issues only.",
    options: [{ value: "github", text: "GitHub Issues only." }, { value: "linear", text: "GitHub Issues, and the issues of the mapped Linear team." }],
    risk: "high",
    confirm: { text: "This turns Linear tracks on or off. GitHub tracks keep working either way. Change it?" },
    takesEffect: "now",
    source: "src/doctor.ts",
    related: ["providers.codeHost", "providers.repoCodeHosts"],
  },
  "providers.linear": {
    title: "Linear team mapping",
    what: "Workspace URL key, team prefix, team UUID and GitHub repository for Linear issues.",
    when: "The row Linear connection above fills it in from a team you pick. To change it by hand, set workspace, prefix, team and repo here before selecting Linear. Set the API key in its row above, under Settings > General > Providers, or with klyro linear key set; it is kept only in linear.key.",
    default: "null: no Linear team configured.",
    risk: "high",
    confirm: { text: "Changing the team mapping changes which issues Klyro can manage. Change it?" },
    takesEffect: "now",
    source: "src/linear/config.ts",
    related: ["providers.tracker"],
  },
  "providers.codeHost": {
    title: "Code host",
    what: "The code host of every repo not listed in providers.repoCodeHosts; GitHub is the only code host today.",
    when: "Leave it: GitHub is the only code host today.",
    default: "github: GitHub.",
    options: [{ value: "github", text: "GitHub." }],
    risk: "high",
    confirm: { text: "Klyro will open, check and merge the changes of every repo not listed per repo on this code host. Change it?" },
    takesEffect: "now",
    source: "src/doctor.ts",
    related: ["providers.repoCodeHosts", "providers.tracker"],
  },
  "providers.repoCodeHosts": {
    title: "Code host per repo",
    what: "The code host of single repos, where it is not the default one. A repo is named owner/repo in lower case; GitHub is the only code host today.",
    when: "Add a repo only when it lives on a code host other than providers.codeHost.",
    default: "{}: every repo uses providers.codeHost.",
    risk: "high",
    confirm: { text: "Klyro will open, check and merge these repos' changes on the code hosts named here. Change it?" },
    takesEffect: "now",
    source: "src/doctor.ts",
    related: ["providers.codeHost", "providers.tracker"],
  },

  // ---- Watchdog ----
  "watchdog.autoFix": {
    title: "Watchdog fixes",
    what: "Lets the clerk fix a stalled worker itself. It sends a message to one idle on a review that asks for changes, restarts one stalled on an API error once per run of failures, and types a compaction into an idle one whose screen asks for it. Off, it only reports.",
    when: "Turn it off to have every stall reported to you instead.",
    default: "true: the clerk fixes what it can.",
    options: onOff("The clerk messages, restarts or compacts a stalled worker.", "The clerk only reports stalls."),
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/watchdog.ts",
    related: ["watchdog.thresholdMinutes", "watchdog.capPerHour", "watchdog.stopAfter"],
  },
  "watchdog.thresholdMinutes": {
    title: "Stall threshold",
    what: "How long a session must stay stalled, or a track short of startable tickets, before the clerk acts.",
    when: "Raise it if the clerk acts on sessions that were only slow.",
    default: "15 minutes.",
    units: "minutes",
    range: { min: 5, max: 240 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/watchdog.ts",
    related: ["watchdog.autoFix"],
  },
  "watchdog.capPerHour": {
    title: "Watchdog fixes per hour",
    what: "The hourly limit the clerk checks before each automatic message, restart or compaction of a session. A review message counts only the review messages of the last 60 minutes; a restart or a compaction counts every message, restart and compaction of that hour.",
    when: "Raise it for faster fixes; each one costs the session tokens.",
    default: "1 fix.",
    units: "fixes",
    range: { min: 1, max: 6 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/watchdog.ts",
    related: ["watchdog.stopAfter"],
  },
  "watchdog.stopAfter": {
    title: "Watchdog stop rule",
    what: "The most automatic messages, and the most restarts, before the clerk raises a session to you and stops. It counts messages that did not clear the cause, and restarts of one session after API errors. Each is counted on its own, and a restart that does not clear its run of failures is raised at once.",
    when: "Lower it to hear about stuck sessions sooner.",
    default: "2 fixes.",
    units: "fixes",
    range: { min: 1, max: 10 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/watchdog.ts",
    related: ["watchdog.capPerHour"],
  },

  // ---- Janitor ----
  "janitor.enabled": {
    title: "Janitor",
    what: "Cleans up after workers: worktrees, branches, per-session files and Docker resources. The branches are the klyro/* ones of merged or closed tickets. Uncommitted or unpushed work is never removed, only reported. It also closes old findings.",
    when: "Turn it off only to keep everything for a while.",
    default: "true: the clerk runs it.",
    options: onOff("The clerk sweeps after its run.", "Nothing is swept; only klyro janitor run --dry-run still works, and shows what it would remove."),
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/actions.ts",
    related: ["janitor.intervalMinutes", "janitor.docker", "janitor.disposableIgnored", "janitor.findingDays"],
  },
  "janitor.intervalMinutes": {
    title: "Janitor interval",
    what: "The clerk's run sweeps at most this often; klyro janitor run sweeps at once.",
    when: "Lower it to free disk sooner.",
    default: "60 minutes.",
    units: "minutes",
    range: { min: 10, max: 1440 },
    risk: "low",
    takesEffect: "now",
    source: "src/janitor/janitor.ts",
    related: ["janitor.enabled"],
  },
  "janitor.docker": {
    title: "Docker cleanup",
    what: "Removes the Docker containers, networks, volumes and images Klyro's workers made.",
    when: "Turn it off to keep workers' Docker resources for debugging.",
    default: "true: they are removed.",
    options: onOff("Workers' Docker resources are removed.", "They are kept."),
    risk: "low",
    takesEffect: "now",
    source: "src/janitor/janitor.ts",
    related: ["janitor.enabled"],
  },
  "janitor.reportKeptAfterDays": {
    title: "Report kept worktrees after",
    what: "A kept worktree (uncommitted or unpushed work) untouched this many days is reported to its track's manager.",
    when: "Lower it to hear about forgotten work sooner.",
    default: "7 days.",
    units: "days",
    range: { min: 1, max: 365 },
    risk: "low",
    takesEffect: "now",
    source: "src/janitor/janitor.ts",
    related: ["janitor.warnGb"],
  },
  "janitor.warnGb": {
    title: "Kept worktrees warning",
    what: "Health warns when kept worktrees take more than this much disk.",
    when: "Raise it on a machine with plenty of disk.",
    default: "20 GB.",
    units: "GB",
    range: { min: 1, max: 10000 },
    risk: "low",
    takesEffect: "now",
    source: "src/doctor.ts",
    related: ["janitor.reportKeptAfterDays"],
  },
  "janitor.findingDays": {
    title: "Close old findings after",
    what: "An open finding that only one session saw is closed after this many days with no new report. 0 never closes one. A closed one is kept: klyro finding list --all shows it, and a new report opens it again.",
    when: "Raise it to keep findings open longer, or set 0 to close them only by hand.",
    default: "30 days.",
    units: "days",
    range: { min: 0, max: 365 },
    risk: "low",
    takesEffect: "now",
    source: "src/janitor/janitor.ts",
    related: ["janitor.enabled"],
  },
  "janitor.disposableIgnored": {
    title: "Disposable ignored files",
    what: "Git-ignored folders and files a worktree may hold and still be removed: dependencies, builds and caches that come back. A name matches a path segment; *.ext matches a file name's end. Any other ignored file, such as .env, keeps the worktree.",
    when: "Add a build folder your repos make that is safe to lose.",
    default: "node_modules, dist, build, out, .next, .nuxt, target, .venv, venv, __pycache__, coverage, .turbo, .cache, .parcel-cache, .pytest_cache, .mypy_cache, .gradle, .DS_Store, .eslintcache, .zuke, .dart_tool, *.log, *.tsbuildinfo and *.pyc.",
    risk: "high",
    confirm: { text: "This replaces the whole list. A finished worktree whose work is on GitHub can be removed, with its ignored files, when all of them match the saved list. Change the list?" },
    takesEffect: "now",
    source: "src/janitor/janitor.ts",
    related: ["janitor.enabled"],
  },

  // ---- Runner ----

  "runner.intervalMinutes": {
    title: "Runner interval",
    what: `How often the scheduled runner restores ended sessions and starts workers on ready tickets. Its job looks every ${RUNNER_TICK_MINUTES} minutes and runs at the first look after this.`,
    when: "Lower it to start ready tickets sooner; each run reads every active track from GitHub, so a shorter interval uses more of its hourly budget.",
    default: "15 minutes.",
    units: "minutes",
    range: { min: RUNNER_TICK_MINUTES, max: 60 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/runner-tick.ts",
    related: ["maxWorkingSessions", "github.budgetGuardPercent"],
  },

  // ---- Updates ----
  "updates.channel": {
    title: "What updates follow",
    what: "What every update moves to: the newest commit, or the newest signed release. The commit is that of the branch the clone tracks. The release is one that a key listed in the installed version signed. klyro update, auto update, klyro doctor and System > Updates all go by it.",
    when: "Keep release unless you work on Klyro or need each change as soon as it is merged; then set it to branch.",
    default: "release.",
    options: [
      { value: "branch", text: "Each commit of the tracked branch, with no signature checked: that branch's own protection is the only control." },
      { value: "release", text: "Only the newest signed release. One whose check fails is refused, and Klyro names the next step." },
    ],
    risk: "high",
    confirm: { text: "This decides which code Klyro installs and runs: on branch no signature is checked, on release only a signed release is installed. Change what updates follow?" },
    takesEffect: "now",
    source: "src/release.ts",
    related: ["updates.auto"],
  },
  "updates.auto": {
    title: "Auto update",
    what: "Updates Klyro on its own, with no owner and no model. When there is something new on what updates.channel follows, a job runs the same update as klyro update.",
    when: "Turn it on when you trust what updates.channel follows, since it is built and run unattended: on branch, only when the tracked branch is protected.",
    default: "false: you update with klyro update.",
    options: onOff("Klyro updates itself when there is something new.", "Updates wait for you."),
    risk: "high",
    confirm: { value: true, text: "New code from what updates.channel follows, Klyro's tracked branch or its signed releases, will be built and run with nobody checking it first. Change auto update?" },
    takesEffect: "now",
    source: "src/autoupdate.ts",
    related: ["updates.channel", "updates.intervalMinutes"],
  },
  "updates.intervalMinutes": {
    title: "Auto update interval",
    what: "How often auto update checks for something new; the check runs at the job's first tick after this.",
    when: "Lower it to pick up fixes sooner.",
    default: "30 minutes.",
    units: "minutes",
    range: { min: 10, max: 1440 },
    risk: "low",
    takesEffect: "now",
    source: "src/autoupdate.ts",
    related: ["updates.auto"],
  },
  "lookout.enabled": {
    title: "Lookout",
    what: "Has a model name the likely cause and one next step for each new or worse signal on System > Health. The hourly job asks at most 4 times in 24 hours, each time about up to 5 signals. This spends tokens on the blind pick's runtime. The model has no tools, and nothing acts on what it says.",
    when: "Turn it on to learn why a ticket is slow without asking a session.",
    default: "false: no model is asked about signals.",
    options: onOff("New and worse signals are explained by a model, at most 4 asks a day.", "Signals show without a cause."),
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/lookout.ts",
    related: ["inbox.blindPickRuntime", "inbox.blindPickModel"],
  },
  "releaseReminder.repo": {
    title: "Release reminder",
    what: "The repository, as owner/repo, whose signed releases you cut. The daily job then looks in Klyro's own clone, which must track that repository, and the Inbox shows one item while a release is due. Once main has the version to release, the job also reads CI on main from GitHub with your sign-in, and the item names the commit to tag with the commands for you to run. Code only, no model.",
    when: "Set it only when you hold a key that signs releases of that repository.",
    default: "null: no reminder.",
    risk: "low",
    takesEffect: "now",
    source: "src/release-reminder.ts",
    related: ["releaseReminder.afterDays", "releaseReminder.versionPullRequest"],
  },
  "releaseReminder.afterDays": {
    title: "Release due after",
    what: "How many days after the last release the next one is due, once something has merged. A merged security fix makes it due at once.",
    when: "Lower it to be reminded sooner; raise it to release less often.",
    default: "14 days.",
    units: "days",
    range: { min: 1, max: 365 },
    risk: "low",
    takesEffect: "now",
    source: "src/release-reminder.ts",
    related: ["releaseReminder.repo"],
  },
  "releaseReminder.versionPullRequest": {
    title: "Version pull request",
    what: "While a release is due, the daily job opens one pull request on GitHub, with your sign-in, that sets its version. It does so while main does not have that version yet, and from a new branch. The pull request sets the version in package.json and package-lock.json and adds a changelog entry. Klyro never merges it, and never writes to a branch that exists. It does nothing while releaseReminder.repo is not set or its clone tracks another branch than main.",
    when: "Turn it on when you want only to merge that pull request and sign the tag.",
    default: "false: you set the version yourself.",
    options: onOff("Klyro opens the pull request that sets the version.", "The Inbox item says that the version has to be set, and Klyro writes nothing to GitHub for it."),
    risk: "high",
    confirm: { value: true, text: "Klyro will make a branch and open a pull request in releaseReminder.repo by itself, in your name, whenever a release is due whose version is not on main. You still merge it and sign the tag. Turn it on?" },
    takesEffect: "now",
    source: "src/release-pull.ts",
    related: ["releaseReminder.repo", "releaseReminder.afterDays"],
  },

};

/**
 * The per-track switches, typed by switch name, so a switch without help, or
 * a lookup by a name that is not a switch, fails to compile. The Settings page
 * reads its confirmations here; the catalogue lists them as `track.<name>`.
 */
export const SWITCH_HELP: Readonly<Record<SwitchKey, SettingHelp>> = {
  autoMerge: {
    title: "Auto merge",
    what: "The clerk merges this track's green, approved and settled PRs without asking you.",
    when: "Turn it on for a track whose reviews you trust to stand without you.",
    default: "false: the clerk asks you before each merge.",
    options: onOff("Approved PRs merge without asking.", "Each merge waits for your answer."),
    risk: "high",
    confirm: { value: true, text: "The clerk will merge this track's approved PRs without asking you. Turn it on?" },
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["track.requireSignature", "track.holdNewDependencies", "track.qualityGate"],
  },
  requireSignature: {
    title: "Passkey for ask-first answers",
    what: "An answer to an ask-first decision on this track, a merge included, needs your passkey signature. A merge approved in the web app is signed also with this off, once the Mac has a passkey.",
    when: "Leave it on. Turn it off only on a track with nothing at stake.",
    default: "true: ask-first answers need your passkey.",
    options: onOff("Ask-first answers need your passkey.", "Any answer counts, signed or not."),
    risk: "high",
    confirm: { value: false, text: "Answers to ask-first decisions on this track, merges included, will no longer need your passkey. Turn it off?" },
    takesEffect: "now",
    source: "src/decisions/inbox.ts",
    related: ["track.autoMerge"],
  },
  scenarioBeforeMerge: {
    title: "Scenario before merge",
    what: "A PR whose brief has a scenario merges only once the scenario passed on the PR's latest commit.",
    when: "Turn it on for a track where a run-through catches what tests miss.",
    default: "false: scenarios are not required.",
    options: onOff("The scenario must pass on the PR's head before it merges.", "PRs merge without a scenario run."),
    risk: "high",
    confirm: { value: false, text: "The clerk will merge this track's PRs without their brief's scenario having passed. Turn it off?" },
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["track.qualityGate"],
  },
  requireBriefReview: {
    title: "Reviewed briefs only",
    what: "The runner starts a worker only on a ready ticket whose brief was checked and reviewed, and not changed since.",
    when: "Turn it off only for a track whose tickets were made ready before brief review existed.",
    default: "true: only reviewed briefs start.",
    options: onOff("Only reviewed, unchanged briefs start.", "Any ready ticket starts."),
    risk: "high",
    confirm: { value: false, text: "The runner will start workers on ready tickets whose brief was never checked and reviewed, or changed after its review. Turn it off?" },
    takesEffect: "now",
    source: "src/pipeline/runner.ts",
    related: ["track.paused"],
  },
  paused: {
    title: "Paused",
    what: "The runner starts no new worker on this track. Running sessions go on.",
    when: "Pause a track to hold its work, such as during a release.",
    default: "false: the track runs.",
    options: onOff("No new worker starts.", "The runner starts workers as usual."),
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/runner.ts",
    related: ["maxWorkingSessions"],
  },
  readyFloor: {
    title: "Ready floor",
    what: "The clerk wakes the track's manager when fewer startable tickets remain than this.",
    when: "Raise it to keep more briefs ready ahead of the workers.",
    default: "2 tickets.",
    units: "tickets",
    range: { min: 0, max: 50 },
    risk: "low",
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["maxWorkingSessions"],
  },
  qualityGate: {
    title: "Quality gate",
    what: "A PR merges only once klyro/security, klyro/review and klyro/proof passed on its head.",
    when: "Leave it on. Turn it off only for a track with no code at stake.",
    default: "true: the quality gate is required.",
    options: onOff("The three statuses must pass before a merge.", "PRs merge without them."),
    risk: "high",
    confirm: { value: false, text: "The clerk will merge this track's PRs without Klyro's security and code review statuses. Turn the quality gate off?" },
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["qualityGate.requiredScanners", "github.checksApp.id"],
  },
  holdNewDependencies: {
    title: "Ask before new dependencies",
    what: "A PR that adds or changes a dependency waits for your word, even with auto merge on.",
    when: "Leave it on, so no new code from a registry merges unseen.",
    default: "true: such PRs wait for you.",
    options: onOff("Dependency changes wait for your approval.", "They merge like any other PR."),
    risk: "high",
    confirm: { value: false, text: "PRs that add or change a dependency will merge without asking you. Turn it off?" },
    takesEffect: "now",
    source: "src/pipeline/clerk.ts",
    related: ["track.autoMerge"],
  },
};

/** Every entry: the config keys, then the switches as `track.<name>`. */
export const SETTINGS_HELP: SettingsHelp = {
  ...CONFIG_HELP,
  ...Object.fromEntries(Object.entries(SWITCH_HELP).map(([name, help]) => [`track.${name}`, help])),
};

/** The settings a runtime can have, in the order the Settings page shows them; which of them one has depends on its kind. */
export const RUNTIME_SETTINGS = ["plugin", "permissionMode", "command", "local", "localModel", "provider"] as const;
export type RuntimeSetting = (typeof RUNTIME_SETTINGS)[number];

/** The parts of a key `runtimes.<id>.<setting>`, for any valid id; undefined for any other key. */
export function runtimeSetting(key: string): { readonly id: string; readonly setting: RuntimeSetting } | undefined {
  const [group, id = "", name, ...rest] = key.split(".");
  const setting = RUNTIME_SETTINGS.find((known) => known === name);
  if (group !== "runtimes" || rest.length > 0 || setting === undefined || !RUNTIME_ID.test(id)) return undefined;
  return { id, setting };
}

const NO_REAL_LOCAL_MODEL = "Nobody has tried it with a real Codex or a real server.";

/** The entry of one setting of the runtime `id`, true for every kind that has the setting: the id does not say the kind. */
function runtimeSettingHelp(id: string, setting: RuntimeSetting): SettingHelp {
  const common = { risk: "high", related: ["runtimes", "defaultRuntime"] } as const;
  switch (setting) {
    case "plugin":
      return {
        ...common,
        title: `${id}: Klyro plugin`,
        what: `Loads Klyro's plugin, with its rules and its guard, into every session on the runtime ${id}. It is a Claude Code plugin with the rules, the playbooks, the helper agents and the guard that refuses merges, approvals and credential reads. Only a runtime of the kind claude-code has this setting.`,
        when: "Leave it on. Turn it off only to debug a session without Klyro's plugin.",
        default: "true: every session on it loads the plugin.",
        options: onOff("Sessions on it load Klyro's rules, playbooks, helpers and guard.", "Sessions on it start without them: no guard, and no Klyro playbook."),
        confirm: { value: false, text: `New sessions on the runtime ${id} will start without Klyro's rules and guard, so nothing refuses a merge, an approval or a credential read. Turn the plugin off?` },
        takesEffect: "next-session",
        source: "src/runtimes/claude-code/index.ts",
      };
    case "permissionMode":
      return {
        ...common,
        title: `${id}: Permission mode`,
        what: `How much a session on the runtime ${id} may do without asking. Klyro passes it to Claude Code as --permission-mode for every such session. Only a runtime of the kind claude-code has this setting.`,
        when: "Change it only when you know which prompts you want sessions to skip or keep.",
        default: "null: Claude Code's own default mode.",
        options: PERMISSION_OPTIONS,
        confirm: { text: `This changes what every new session on the runtime ${id} may do without asking you. Change the permission mode?` },
        takesEffect: "next-session",
        source: "src/runtimes/claude-code/index.ts",
      };
    case "command":
      return {
        ...common,
        title: `${id}: Command`,
        what: `The program Klyro runs for the runtime ${id}: a name on PATH or an absolute path. A session that already runs keeps the program it started with. Only a runtime of the kind claude-code, codex or opencode has this setting. For opencode it must be OpenCode's own program file, not a script around it.`,
        when: "Set it when this runtime's program is installed under another name or outside PATH.",
        default: "The kind's own program, found on PATH: claude for claude-code, codex for codex, opencode for opencode.",
        confirm: { text: `Whatever runs on the runtime ${id} will run the program named here, as you and with your sign-in, or for OpenCode with your API key's provider. Change it?` },
        takesEffect: "now",
        source: "src/runtimes/index.ts",
      };
    case "local":
      return {
        ...common,
        title: `${id}: Local server`,
        what: `The server on this machine that the runtime ${id} asks, and its model. It is rec with its model flint, or an openai-compatible one with a model and an address on this machine. klyro local-ask and the blind pick can use it; no session runs on it. Only a runtime of the kind local-pi has this setting.`,
        when: "Change it when the server listens on another port or you want another of its models.",
        default: "None: a local-pi runtime always names its server.",
        confirm: { text: `klyro local-ask, and the blind pick if it uses the runtime ${id}, will send their prompts to this server and model. Change it?` },
        takesEffect: "now",
        source: "src/runtimes/local-pi/index.ts",
      };
    case "localModel":
      return {
        ...common,
        title: `${id}: Local model`,
        what: `The model server on this machine that Codex uses for the runtime ${id}. It names the server's address, the model, and the context in tokens the server gives it. The blind pick and helpers on this runtime then send prompts and code to that address, and need no OpenAI sign-in. A worker can run on it too, as a preview that is off by default, with at least 65,536 tokens: the ticket, the code and the output of its commands then go to that address. Klyro does not see what the server does with them: it may forward or log them. ${NO_REAL_LOCAL_MODEL} Only a runtime of the kind codex has this setting.`,
        when: "Set it to run the blind pick, a read-only helper or, as a preview, a worker on a model of your own. A small model's review is a second opinion, not the only review.",
        default: "None: Codex uses your own Codex sign-in and provider.",
        confirm: { text: `The blind pick and helpers on the runtime ${id} will send prompts and code to this address. A worker on it sends the ticket and the code there too, with the output of its commands. A small model's review is a second opinion, not the only review. Change it?` },
        takesEffect: "now",
        source: "src/runtimes/codex/local-model.ts",
      };
    case "provider":
      return {
        ...common,
        title: `${id}: Provider`,
        what: `The provider and the model that answer for the runtime ${id}, with your API key. api is anthropic or openai, model is the model's id there, and secret is the name under which klyro secret set stored your API key, never the key. The blind pick and the read-only helpers bound to the runtime can use it: the question goes to that provider, with its facts and options, and so does what a helper reads in its session's folder. Each one costs money there. Klyro sets no limit, so set one at the provider. This is new: ${NO_REAL_OPENCODE}. Only a runtime of the kind opencode has this setting.`,
        when: "Change it to use another model, provider or key.",
        default: "None: an opencode runtime always names its provider.",
        confirm: { text: `If the blind pick uses the runtime ${id}, the text of its questions will go to this provider and is billed to this key. So will what a helper bound to the runtime reads in its session's folder, files with secrets included. Change it?` },
        takesEffect: "now",
        source: "src/runtimes/opencode/index.ts",
      };
  }
}

/**
 * The entry of any setting: one of `help`, else the one of
 * `runtimes.<id>.<setting>` for any valid id. The rows, their questions and
 * checks, and `klyro config explain` look a key up only here.
 */
export function settingHelp(key: string, help: SettingsHelp = SETTINGS_HELP): SettingHelp | undefined {
  if (Object.hasOwn(help, key)) return help[key];
  const parts = runtimeSetting(key);
  // claude-code has entries of its own, and its kind takes no `local`.
  return parts === undefined || parts.id === DEFAULT_RUNTIME_ID ? undefined : runtimeSettingHelp(parts.id, parts.setting);
}
