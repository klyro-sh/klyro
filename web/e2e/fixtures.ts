/**
 * The API answers `./zuke webcheck` serves the web app, keyed by pathname (the
 * query is ignored). Each holds made-up data that stresses layout: every list
 * has at least two items, one title per list runs past 120 characters, and
 * refs and branch names include an unbroken 60-character token. A view that
 * starts a new GET on load needs a fixture here, or the run fails and names
 * its path; a view may have a table of its own instead (SIGN_IN_FIXTURES, TAILSCALE_SIGN_IN_FIXTURES).
 * Each uses `satisfies` with the type the server sends, so a rename
 * in src/web/shared*.ts fails `./zuke typecheck`.
 */

import type { CodeHostView } from "../../src/codehost/sign-in-row.ts";
import type { LinearKeyView } from "../../src/web/shared-linear-key.ts";
import type { AwayView, CommandResult } from "../../src/web/shared-actions.ts";
import type {
  DecisionsResponse,
  DraftAnswer,
  DraftChecksAnswer,
  NowView,
  OAuthRequestView,
  RolesView,
  SessionScreen,
  SessionsResponse,
  SettingsView,
  ShippedDetails,
  ShippedView,
  SummaryView,
  TicketCard,
  TrackNamesView,
  UpdatesView,
  WaitingView,
} from "../../src/web/shared.ts";
import type { ActivityView, ConfigView, DevicesView, HealthView, IdentityView, ImproveView, JobsRun, MemoryDigestView, MemoryView, RemoteView, SbomsView, SettingsHistoryView, SignalRow, StallFixRow } from "../../src/web/shared-admin.ts";
import { REMOTE_SIGN_IN_RECOVERY, SIGN_IN_RECOVERY } from "../../src/web/shared-admin.ts";
import type { ChallengeAnswer, CommandRow, EntryRow, EnvironmentsView } from "../../src/web/shared-environments.ts";
import type { RuntimesView } from "../../src/web/shared-runtime-status.ts";

const AT = "2026-12-14T09:30:00.000Z";
const EARLIER = "2026-12-14T08:05:00.000Z";
/** The day before CLOCK in the list's time zone, so that its group is "Yesterday". */
const DAY_BEFORE = "2026-12-13T09:00:00.000Z";
/** AT and EARLIER as the friction log writes a time: UTC, with no zone. */
const LOG_AT = "2026-12-14 09:30:00";
const LOG_EARLIER = "2026-12-14 08:05:00";
/** The time every webcheck page reads as now (check.ts sets it), half an hour after AT, so relative times never change between runs. */
export const CLOCK = "2026-12-14T10:00:00.000Z";

/** An unbroken 60-character token, for refs and branch names that cannot wrap at a space. */
const TOKEN = "an-unbroken-repository-name-that-never-gives-the-line-a-break";
export const LONG_REPO = `klyro-sh/${TOKEN}`;
/** The longest id, command and local model a runtime takes: each one long word that must wrap. */
const LOCAL_RUNTIME = "l".repeat(32);
const LONG_COMMAND = `/${"c".repeat(199)}`;
const LONG_PROVIDER = { api: "openai", model: "m".repeat(160), secret: "openai" };
const LONG_LOCAL = { server: "openai-compatible", model: "m".repeat(160), baseUrl: "http://127.0.0.1:8080/v1" };
export const LONG_REF = `${LONG_REPO}#4242`;
export const LONG_BRANCH = `klyro/${TOKEN}`;
export const LONG_TITLE =
  "Make the settings page explain every switch it shows, with the command it runs, the default it falls back to, and what changes for the owner";

const REF = "klyro-sh/klyro#167";
export const TRACK = "klyro-sh/klyro#147";
const LONG_URL = `https://github.com/${LONG_REPO}/issues/4242`;

function card(ref: string, title: string, url: string): TicketCard {
  return {
    ref,
    title,
    url,
    askBeforeMerge: false,
    blocked: false,
    urgent: false,
    activity: { state: "working", since: EARLIER },
    related: [
      { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" },
      { kind: "ticket", label: ref, href: url },
      { kind: "worker-session", label: `klyro-worker-${TOKEN}`, href: `/sessions?session=klyro-worker-${TOKEN}` },
      { kind: "change", label: "PR", missing: "no PR yet" },
    ],
  };
}

const column = (n: number): readonly TicketCard[] => [
  card(LONG_REF, LONG_TITLE, LONG_URL),
  card(`klyro-sh/klyro#${n}`, "Add a short ticket", `https://github.com/klyro-sh/klyro/issues/${n}`),
];

/** The one card the owner put ahead of the others. */
const prioritized: TicketCard = { ...card("klyro-sh/klyro#208", "Start this one first", "https://github.com/klyro-sh/klyro/issues/208"), urgent: true };

const sessions = [
  {
    name: `klyro-worker-${TOKEN}`,
    role: "worker",
    ref: LONG_REF,
    state: "running",
    startedAt: EARLIER,
    attach: `tmux -L klyro attach -t klyro-worker-${TOKEN}`,
    activity: { state: "waiting-permission", since: EARLIER, detail: LONG_TITLE },
    track: TRACK,
    related: [
      { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" },
      { kind: "ticket", label: LONG_REF, href: LONG_URL },
      { kind: "manager-session", label: "klyro-manager-klyro-sh-klyro-147", href: "/sessions?session=klyro-manager-klyro-sh-klyro-147" },
      { kind: "change", label: "PR", missing: "no PR known to Klyro" },
    ],
  },
  {
    name: "klyro-manager-klyro-sh-klyro-147",
    role: "manager",
    ref: TRACK,
    state: "running",
    startedAt: EARLIER,
    attach: "tmux -L klyro attach -t klyro-manager-klyro-sh-klyro-147",
    activity: { state: "working", since: EARLIER },
    track: TRACK,
    related: [{ kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" }],
  },
] as const;

export const away = {
  away: false,
  hours: { start: "22:00", end: "07:00" },
  timeZone: "Europe/Sofia",
} satisfies AwayView;

const FAILED_QUESTION_PARTS = {
  before: `${LONG_TITLE} (${TOKEN}#4242): PR `,
  ref: `${TOKEN}#4243`,
  after: ", raised 9 h 14 min ago.",
  reason: [
    `The merge question for ${LONG_REF} could not be posted to the inbox (EACCES: permission denied, open 'decisions/merge-${TOKEN}.json').`,
    "Klyro asks again on each clerk run; tell the track's manager if it keeps failing.",
  ],
} as const;

/** The Inbox item about an edit of an approved section, whose "Settle" opens a dialog. */
export const SECTION_EDIT = "section-edit:dr-0a1b2c3d:2";
/** The ticket of that item, whose name nothing breaks. */
export const EDITED_TICKET = LONG_REF;

export const now = {
  at: AT,
  needsYou: [
    { id: "track-147-pin-age", kind: "decision", label: "Decision", title: LONG_TITLE, text: `Decision: ${LONG_TITLE}`, link: "/inbox", track: TRACK, ticket: LONG_REF, since: EARLIER, related: [] },
    {
      id: `trust:klyro-worker-${TOKEN}`,
      kind: "session",
      label: "Folder trust",
      title: `Trust the folder of the worker on ${LONG_TITLE}?`,
      track: TRACK,
      ticket: LONG_REF,
      since: EARLIER,
      text: `${LONG_REF} waits for you to trust its folder`,
      command: `tmux -L klyro attach -t klyro-worker-${TOKEN}`,
      actions: [{ id: "open-terminal", label: "Open terminal", session: `klyro-worker-${TOKEN}` }],
      related: [
        { kind: "worker-session", label: `klyro-worker-${TOKEN}`, href: `/sessions?session=klyro-worker-${TOKEN}` },
        { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" },
        { kind: "ticket", label: LONG_REF, href: LONG_URL },
        { kind: "manager-session", label: "klyro-manager-klyro-sh-klyro-147", href: "/sessions?session=klyro-manager-klyro-sh-klyro-147" },
        { kind: "change", label: "PR", missing: "no PR known to Klyro" },
      ],
    },
    {
      id: `merge-question:${LONG_REPO}#4243`,
      kind: "ticket",
      label: "Merge",
      title: `Klyro could not ask you to merge ${LONG_TITLE}`,
      track: TRACK,
      ticket: LONG_REF,
      text: [FAILED_QUESTION_PARTS.before + FAILED_QUESTION_PARTS.ref + FAILED_QUESTION_PARTS.after, ...FAILED_QUESTION_PARTS.reason].join(" "),
      link: `https://github.com/${LONG_REPO}/pull/4243`,
      parts: FAILED_QUESTION_PARTS,
      actions: [
        { id: "open-terminal", label: "Open terminal", session: `klyro-worker-${TOKEN}` },
        { id: "peek", label: "Peek", session: `klyro-worker-${TOKEN}` },
      ],
      related: [{ kind: "ticket", label: LONG_REF, href: LONG_URL }],
    },
    {
      id: "held:klyro-sh/klyro#205",
      kind: "held",
      label: "Merge",
      title: "Merge Add a short ticket?",
      track: TRACK,
      ticket: "klyro-sh/klyro#205",
      text: "klyro-sh/klyro#205 waits for your merge approval: Add a short ticket",
      link: "https://github.com/klyro-sh/klyro/issues/205",
      actions: [{ id: "approve-merge", label: "Approve merge", issue: "klyro-sh/klyro#205" }],
      related: [
        { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" },
        { kind: "ticket", label: "klyro-sh/klyro#205", href: "https://github.com/klyro-sh/klyro/issues/205" },
      ],
    },
    {
      id: SECTION_EDIT,
      kind: "ticket",
      label: "Section edit",
      title: `Did you make the changes to the approved section of ${EDITED_TICKET}?`,
      text: `The approved section of ${EDITED_TICKET} was changed with your login, which counts as your approval. This may cover several edits, up to 2026-12-24 10:12:31 UTC. GitHub shows each edit behind "edited" above the issue's text: look at every one since the last you know. If one was not yours, or GitHub no longer has its text: stop the ticket's worker if one runs, put the approved text back, and settle this then.`,
      ticket: EDITED_TICKET,
      since: EARLIER,
      link: LONG_URL,
      actions: [{ id: "settle-section-edit", label: "Settle", issue: EDITED_TICKET, draft: "dr-0a1b2c3d", number: 2 }],
      related: [{ kind: "ticket", label: EDITED_TICKET, href: LONG_URL }],
    },
  ],
  tracks: [
    {
      ref: TRACK,
      title: LONG_TITLE,
      url: "https://github.com/klyro-sh/klyro/issues/147",
      paused: false,
      requireSignature: true,
      fresh: true,
      fetchedAt: AT,
      columns: { new: column(201), ready: [...column(202), prioritized], working: column(203), review: column(204), held: column(205), done: column(206) },
    },
    {
      ref: LONG_REF,
      title: "A short track",
      url: LONG_URL,
      paused: true,
      requireSignature: false,
      fresh: false,
      fetchedAt: EARLIER,
      error: "GitHub rate limited the search; this is the last good copy",
      columns: { new: column(301), ready: column(302), working: column(303), review: column(304), held: column(305), done: column(306) },
    },
  ],
  sessions,
  health: [
    { name: "Scheduled jobs", status: "ok", detail: "runner, clerk, daily and inbox serve are installed" },
    { name: "Clerk", status: "warn", detail: LONG_TITLE },
  ],
  jobs: { runnerMinutes: 15, clerkMinutes: 10 },
  triage: {
    pulls: [
      { ref: "klyro-sh/klyro#231", url: "https://github.com/klyro-sh/klyro/pull/231", title: "fix(clerk): read the last page of a long review", standing: "ready", needsYou: true },
      { ref: "klyro-sh/klyro#232", url: "https://github.com/klyro-sh/klyro/pull/232", title: LONG_TITLE, standing: "checks-failed" },
      { ref: "klyro-sh/klyro#233", url: "https://github.com/klyro-sh/klyro/pull/233" },
    ],
  },
} satisfies NowView;

const ticketLink = (n: number) => ({ ref: `klyro-sh/klyro#${n}`, url: `https://github.com/klyro-sh/klyro/issues/${n}` });
const pullLink = (n: number) => ({ ref: `klyro-sh/klyro#${n}`, url: `https://github.com/klyro-sh/klyro/pull/${n}` });

/** What the Inbox's "Check now" shows, with a row of every part (`check-now-open` in check.ts waits for each). */
export const summary = {
  at: AT,
  needsYou: [
    { id: `ticket:${LONG_REF}`, kind: "ticket", label: "Ticket", title: "x".repeat(200), text: `${LONG_REF} has two status labels`, track: TRACK, ticket: LONG_REF, since: EARLIER },
    { id: "held:klyro-sh/klyro#205", kind: "held", label: "Merge", title: "Merge Add a short ticket?", text: "klyro-sh/klyro#205 waits for your merge approval", track: TRACK, ticket: "klyro-sh/klyro#205" },
  ],
  slow: [
    { text: "The checks of a pull request have failed 4 times in a row.", ticket: { ref: LONG_REF, url: LONG_URL }, pr: pullLink(978), since: EARLIER },
    { text: "Klyro's computer is short of memory.", since: EARLIER },
  ],
  slowMore: 2,
  tracks: [
    {
      ref: TRACK,
      name: "portal",
      url: "https://github.com/klyro-sh/klyro/issues/147",
      paused: false,
      fresh: true,
      fetchedAt: AT,
      groups: [
        { id: "building", text: "8 being built", tickets: [{ ref: LONG_REF, url: LONG_URL, pr: pullLink(979) }, ...[203, 213, 214, 215, 216, 217, 218].map(ticketLink)] },
        { id: "waits", text: "2 wait for other tickets", tickets: [{ ...ticketLink(211), waitsFor: { open: [{ ref: LONG_REF, url: LONG_URL }, ...[201, 202, 204].map(ticketLink)], unread: 2 } }, { ...ticketLink(212), waitsFor: { open: [ticketLink(167)], unread: 0 } }] },
      ],
    },
    { ref: LONG_REF, name: TOKEN, url: LONG_URL, paused: true, fresh: false, fetchedAt: EARLIER, groups: [] },
    { ref: "klyro-sh/klyro#148", name: "unread", url: "https://github.com/klyro-sh/klyro/issues/148", paused: false, fresh: false, error: `GitHub answered 502 for ${TOKEN}`, groups: [] },
  ],
} satisfies SummaryView;

/** A track of the Board's own fixtures that could not be read, with no earlier copy. */
const UNREAD_TRACK = "klyro-sh/klyro#148";
/** One with no ticket, and one with a few. */
const EMPTY_TRACK = "klyro-sh/klyro#149";
const SMALL_TRACK = "klyro-sh/klyro#150";
const short = (n: number, title: string, extra: Partial<TicketCard> = {}): TicketCard => ({ ...card(`klyro-sh/klyro#${n}`, title, `https://github.com/klyro-sh/klyro/issues/${n}`), ...extra });
/** The card with a pull request Klyro knows, in place of the entry that says there is none. */
const withPull = (ticket: TicketCard, ref: string): TicketCard => ({
  ...ticket,
  related: [...(ticket.related ?? []).filter((r) => r.kind !== "change"), { kind: "change", label: ref, href: `https://github.com/${ref.replace("#", "/pull/")}` }],
});
const noColumns = { new: [], ready: [], working: [], review: [], held: [], done: [] };

/** The Board's own answer (`/board` in check.ts): a stage with more than five cards, blocked and held tickets, a track GitHub's limit held back, one that could not be read, an empty one and a small one. */
const boardNow = {
  ...now,
  tracks: [
    {
      ref: TRACK,
      title: LONG_TITLE,
      url: "https://github.com/klyro-sh/klyro/issues/147",
      paused: false,
      requireSignature: true,
      fresh: true,
      fetchedAt: AT,
      columns: {
        new: [short(201, "Write down what the scorecard counts"), short(211, "Wait for the settings page", { blockers: { open: [LONG_REF], unread: 0 } })],
        ready: [card(LONG_REF, LONG_TITLE, LONG_URL), short(202, "Name every job on the Health page"), short(212, "Start after the release", { blocked: true, blockers: { open: [REF], unread: 0 } }), prioritized],
        working: [
          // The longest line of numbers: the issue and its pull request each in a repository to name.
          withPull(card(LONG_REF, LONG_TITLE, LONG_URL), "klyro-sh/klyro#978"),
          short(203, "Add a short ticket"),
          short(213, "Keep the terminal at 80 columns", { activity: { state: "stalled", since: EARLIER } }),
          ...[214, 215, 216, 217, 218].map((n) => short(n, `Move part ${n - 213} of the settings`)),
        ],
        // board-open opens the held one: an entry asks for its merge, and it has no pull request.
        review: [withPull(short(204, "Check a merge twice"), "klyro-sh/klyro#979")],
        held: [short(205, "Add a short ticket"), short(219, "Wait for the owner's machine"), withPull(short(220, "Merge after the settings page", { readyPull: true, hold: { reason: "waits for klyro-sh/klyro#978", until: "2026-12-14T19:14:00.000Z" } }), "klyro-sh/klyro#980"), short(221, "Hold until the release is out", { blockers: { open: [REF, LONG_REF], unread: 1 } })],
        done: Array.from({ length: 41 }, (_, i) => short(100 + i, `Shipped ticket ${i + 1}`)),
      },
    },
    { ref: UNREAD_TRACK, title: "A track that cannot be read", url: "https://github.com/klyro-sh/klyro/issues/148", paused: false, requireSignature: false, fresh: false, error: `GitHub answered 502 for ${TOKEN}`, columns: noColumns },
    {
      ref: LONG_REF,
      title: "A short track",
      url: LONG_URL,
      paused: true,
      requireSignature: false,
      fresh: false,
      fetchedAt: EARLIER,
      columns: { ...noColumns, ready: [short(302, "Read the limit from the answer")], review: [short(304, "Say when a copy is old")], done: [short(306, "Keep the last good copy")] },
    },
    { ref: EMPTY_TRACK, title: "A track with no ticket yet", url: "https://github.com/klyro-sh/klyro/issues/149", paused: false, requireSignature: true, fresh: true, fetchedAt: AT, columns: noColumns },
    {
      ref: SMALL_TRACK,
      title: "A track with a few tickets",
      url: "https://github.com/klyro-sh/klyro/issues/150",
      paused: false,
      requireSignature: true,
      fresh: true,
      fetchedAt: AT,
      columns: { ...noColumns, ready: [short(402, "Sort the memory by when it was seen")], working: [short(403, "Read a fact back by its id")], review: [short(404, "Say which session wrote a fact")] },
    },
  ],
} satisfies NowView;

/** The empty Inbox's own answer (`/inbox-empty` in check.ts): nothing waits, and five tickets on two tracks move by themselves. */
const emptyNow = {
  ...now,
  needsYou: [],
  tracks: [
    {
      ref: TRACK,
      title: LONG_TITLE,
      url: "https://github.com/klyro-sh/klyro/issues/147",
      paused: false,
      requireSignature: true,
      fresh: true,
      fetchedAt: AT,
      columns: { ...noColumns, working: [short(203, "Add a short ticket")], review: [short(204, LONG_TITLE), short(207, "Check a merge twice")] },
    },
    {
      ref: LONG_REF,
      title: "A short track",
      url: LONG_URL,
      paused: false,
      requireSignature: false,
      fresh: true,
      fetchedAt: AT,
      columns: { ...noColumns, working: [short(303, "Keep the last good copy")], review: [card(`${LONG_REPO}#4244`, "Say when a copy is old", `https://github.com/${LONG_REPO}/issues/4244`)] },
    },
  ],
} satisfies NowView;

/** The number beside Inbox on every page but the Inbox, which counts its own. */
const waiting = { at: AT, waiting: 1 } satisfies WaitingView;

const decision = (id: string, question: string, status: "open" | "answered") =>
  ({
    decision: {
      status,
      postedAt: EARLIER,
      digest: `sha256-${TOKEN}`,
      posted: {
        id,
        track: TRACK,
        ticket: LONG_REF,
        pr: `https://github.com/${LONG_REPO}/pull/4243`,
        session: `klyro-worker-${TOKEN}`,
        question,
        why: "The brief pins a version published fewer than seven days ago, which the repository's rules do not allow.",
        evidence: [
          { fact: "playwright-core 1.66.0 was published four days ago", source: "npm view playwright-core time" },
          { fact: LONG_TITLE, source: LONG_BRANCH },
        ],
        options: [
          { id: "older", label: "Pin the older release", effect: "Meets the rule", example: "playwright-core 1.65.2" },
          { id: "wait", label: LONG_TITLE, effect: "The ticket waits three days", example: LONG_BRANCH },
        ],
        recommended: "older",
        recommendedBecause: "It meets the rule, and the API the check uses is the same.",
        meanwhile: "The worker writes the check against the older release.",
        important: status === "open",
      },
      ...(status === "answered" ? { answer: { chosen: "older", note: "", at: AT, by: "owner" } } : {}),
    },
    needsSignature: status === "open",
    signOnPage: status === "open",
    signature: { state: status === "answered" ? "signed" : "unsigned" },
    settled: status === "answered",
    related: [
      { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" },
      { kind: "ticket", label: LONG_REF, href: LONG_URL },
      status === "open"
        ? ({ kind: "change", label: `${LONG_REPO}#4243`, href: `https://github.com/${LONG_REPO}/pull/4243` } as const)
        : ({ kind: "change", label: "PR", missing: "no PR named" } as const),
    ],
  }) as const;

export const decisions = {
  decisions: [decision("track-147-pin-age", LONG_TITLE, "open"), decision("track-147-short", "Pin the older release?", "answered")],
  passkey: true,
} satisfies DecisionsResponse;

const longOpen = decision("track-147-pin-age", LONG_TITLE, "open");
/** The other open one, with two settings behind it. */
const settingsOpen = { ...longOpen, settings: [{ key: "track.autoMerge", track: TRACK }, { key: "gates.sensitiveExcept" }] } as const;
/** The older of the two open ones, so it opens by itself on a wide window, and `inbox-open` opens it on a phone. */
const trustOpen = {
  ...longOpen,
  settings: [{ key: "gates.folderTrust" }],
  decision: {
    ...longOpen.decision,
    postedAt: DAY_BEFORE,
    blindPick: { state: "done", picked: "trust", reason: "The folder holds only the ticket's own branch." },
    posted: {
      ...longOpen.decision.posted,
      id: "trust-folder-4242",
      session: "clerk",
      question: "Trust the folder of the worker on the release check?",
      why: "The worker waits at the folder-trust prompt, and its branch changes a file that runs when a session starts.",
      evidence: [
        { fact: "The branch is the one Klyro made for this ticket", source: LONG_BRANCH },
        { fact: "It changes one file that runs when a session starts", source: ".claude/settings.json" },
      ],
      options: [
        { id: "trust", label: "Trust the folder", effect: "The worker starts within about 10 minutes.", example: LONG_BRANCH },
        { id: "dont-trust", label: "Do not trust it", effect: "The worker stops, and its manager hears why.", example: "The ticket goes back to its manager." },
      ],
      recommended: "trust",
      recommendedBecause: "Only this ticket's worker wrote to the branch.",
      meanwhile: "The ticket waits.",
      askFirst: "trust-folder",
    },
  },
} as const;

/** The question of the decision with steps, commands and links, which `inbox-commands` opens. */
export const COMMANDS_QUESTION = "Move the finished sessions out of the way?";
/** Wider than a phone, with two spaces in a row near its start, where no line ends. */
export const WIDE_COMMAND = `mv  ~/.local/state/klyro/sessions/klyro-worker-${TOKEN} ~/.local/state/klyro/finished/klyro-worker-${TOKEN}`;
/** The newest open one, so it never opens by itself. */
const commandsOpen = {
  ...longOpen,
  decision: {
    ...longOpen.decision,
    postedAt: AT,
    posted: {
      ...longOpen.decision.posted,
      id: "track-147-finished-sessions",
      question: COMMANDS_QUESTION,
      why: `The janitor cannot move them, see ${REF}.\nOnly you can, with \`mv\`.\n\nWhat changed: https://github.com/${LONG_REPO}/pull/4243/files`,
      options: [
        { id: "move", label: "Move them", effect: `Run in a terminal:\n1. \`klyro session stop klyro-worker-4242\`\n2. \`${WIDE_COMMAND}\`\n3. Answer here.`, example: "- One session is stopped.\n- Its files are kept." },
        { id: "leave", label: "Leave them", effect: "They stay where they are.", example: "The list of sessions stays long." },
      ],
      recommended: "move",
      recommendedBecause: "The files are kept.",
      meanwhile: "The worker goes on with the tests.",
      important: false,
    },
  },
} as const;

/** The Inbox's own decisions (`/inbox` in check.ts): three open and one answered. */
const inboxDecisions = {
  decisions: [commandsOpen, settingsOpen, decision("track-147-short", "Pin the older release?", "answered"), trustOpen],
  passkey: true,
} satisfies DecisionsResponse;

const shippedTrack = { kind: "track", label: TRACK, href: "https://github.com/klyro-sh/klyro/issues/147" } as const;
const shippedTicket = { kind: "ticket", label: REF, href: "https://github.com/klyro-sh/klyro/issues/167" } as const;

export const shipped = {
  days: [
    {
      date: "2026-12-14",
      items: [
        {
          track: TRACK,
          ticket: LONG_REF,
          title: LONG_TITLE,
          pr: `${LONG_REPO}#4243`,
          at: AT,
          detail: "merged",
          related: [shippedTrack, { kind: "ticket", label: LONG_REF, href: LONG_URL }, { kind: "change", label: `${LONG_REPO}#4243`, href: `https://github.com/${LONG_REPO}/pull/4243` }],
        },
        {
          track: TRACK,
          ticket: REF,
          title: "Short title",
          pr: "klyro-sh/klyro#210",
          at: EARLIER,
          detail: "merged",
          related: [shippedTrack, shippedTicket, { kind: "change", label: "klyro-sh/klyro#210", href: "https://github.com/klyro-sh/klyro/pull/210" }],
        },
      ],
    },
    {
      date: "2026-12-13",
      items: [
        {
          track: LONG_REF,
          title: LONG_TITLE,
          at: AT.replace("12-14", "12-13"),
          detail: "accepted",
          related: [
            { kind: "track", label: LONG_REF, href: LONG_URL },
            { kind: "ticket", label: "Ticket", missing: "no ticket recorded" },
            { kind: "change", label: "PR", missing: "no PR recorded" },
          ],
        },
        { track: TRACK, ticket: REF, at: DAY_BEFORE, detail: "merged", related: [shippedTrack, shippedTicket, { kind: "change", label: "PR", missing: "no PR recorded" }] },
        {
          track: TRACK,
          ticket: "klyro-sh/klyro#168",
          title: "A ticket that was already fixed",
          closed: true,
          at: EARLIER.replace("12-14", "12-13"),
          detail: `closed as already fixed by klyro-manager-klyro-sh-klyro-147: ${LONG_TITLE}`,
          related: [
            shippedTrack,
            { kind: "ticket", label: "klyro-sh/klyro#168", href: "https://github.com/klyro-sh/klyro/issues/168" },
            { kind: "change", label: "PR", missing: "closed without a PR" },
          ],
        },
      ],
    },
  ],
  timeZone: "Europe/Sofia",
  total: 4,
  unread: [LONG_REF, TRACK],
} satisfies ShippedView;

/** The one answer for whichever item is open, with every field. */
const shippedDetails = {
  pr: `${LONG_REPO}#4243`,
  track: TRACK,
  mergedAt: AT,
  ticket: LONG_REF,
  change: { type: "feature", text: `${LONG_TITLE}. See ${LONG_BRANCH}.` },
  builtMs: 11_400_000,
  review: { verdict: "approved", rounds: 2 },
  checks: "success",
  size: { files: 14, added: 420, removed: 12 },
  owner: { approvedAt: "2026-12-13T20:40:00.000Z" },
  next: { items: [{ ref: LONG_REF, title: LONG_TITLE }, { ref: "klyro-sh/klyro#266", title: "Runtime per role in setup" }], more: 3 },
  related: [shippedTrack, { kind: "ticket", label: LONG_REF, href: LONG_URL }],
  limited: true,
} satisfies ShippedDetails;

/** A `claude-code` role's choices, as the server sends them with the default config. */
const choices = { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true };
const role = { runtime: null, model: "opus", effort: "high", autoCompactPercent: null, remoteControl: "off", choices } as const;
const switches = {
  autoMerge: false,
  requireSignature: true,
  scenarioBeforeMerge: true,
  requireBriefReview: true,
  paused: false,
  readyFloor: 2,
  qualityGate: true,
  holdNewDependencies: true,
} as const;

export const settings = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "Europe/Sofia",
    awayHours: { start: "22:00", end: "07:00" },
    manager: role,
    worker: { ...role, small: { model: "sonnet", effort: null }, allowPreviewRuntime: false },
    triage: { ...role, model: null, effort: null },
    "track-author": { ...role, model: null, effort: null },
    runtimes: { ids: ["claude-code", "second", LOCAL_RUNTIME], sessionIds: ["claude-code", "second"], roleIds: { manager: ["claude-code", "second"], worker: ["claude-code", "second"], triage: ["claude-code", "second"], "track-author": ["claude-code", "second"] }, helperIds: ["claude-code", "second", LOCAL_RUNTIME], default: "claude-code", blindPick: "second" },
  },
  tracks: [
    { ref: LONG_REF, switches, looser: [] },
    { ref: TRACK, switches: { ...switches, autoMerge: true, paused: true }, looser: [{ name: "autoMerge", from: "track" }] },
  ],
  log: [
    { at: AT, by: "page", command: `klyro track set ${LONG_REF} qualityGate true`, note: LONG_TITLE },
    { at: EARLIER, by: "cli", command: "klyro config set maxWorkingSessions 3" },
  ],
  defaults: {
    config: {
      maxWorkingSessions: "3", timeZone: "UTC", awayHours: "null",
      "sessions.manager.model": "null", "sessions.manager.effort": "null", "sessions.manager.autoCompactPercent": "50", "sessions.manager.remoteControl": "owner",
      "sessions.worker.model": "null", "sessions.worker.effort": "null", "sessions.worker.autoCompactPercent": "null", "sessions.worker.remoteControl": "off",
      "sessions.worker.small.model": "null", "sessions.worker.small.effort": "null",
      "sessions.triage.model": "null", "sessions.triage.effort": "null", "sessions.triage.autoCompactPercent": "null", "sessions.triage.remoteControl": "off",
      "sessions.track-author.model": "null", "sessions.track-author.effort": "null", "sessions.track-author.autoCompactPercent": "null", "sessions.track-author.remoteControl": "off",
    },
    switches: { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true },
  },
} satisfies SettingsView;

/** A helper agent as its file ships it, bound to no runtime of its own. */
const shippedHelper = (name: string, shippedModel: string, tools: string) =>
  ({ name, kind: "agent", model: null, shippedModel, tools, choices: { ...choices, effortLevels: [], autoCompact: false, remoteControl: false }, shipped: "Does one job.", additions: "" }) as const;
const READS = "Read, Grep, Glob";

export const roles = {
  roles: [
    { name: "manager", kind: "session", model: "opus", effort: "high", autoCompactPercent: null, remoteControl: "off", choices, shipped: LONG_TITLE, additions: "" },
    { name: "worker", kind: "session", model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices, shipped: "Builds one ticket.", additions: "" },
    { name: "triage", kind: "session", model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices, shipped: "Finds causes.", additions: "" },
    { name: "track-author", kind: "session", model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices, shipped: "Works out a track.", additions: "" },
    { ...shippedHelper("klyro-brief-reviewer", "opus", READS), runtime: null },
    {
      name: "klyro-code-reviewer",
      kind: "agent",
      model: null,
      runtime: "second",
      shippedModel: "opus",
      tools: "Read, Grep, Glob",
      choices: { ...choices, runtime: "second", effortLevels: [], autoCompact: false, remoteControl: false },
      shipped: "Reviews one diff.",
      additions: `Name the file and line, such as ${LONG_BRANCH}.`,
    },
    shippedHelper("klyro-editor", "sonnet", `${READS}, Bash, Edit, Write`),
    shippedHelper("klyro-gatherer", "sonnet", `${READS}, Bash`),
    shippedHelper("klyro-lookup", "haiku", `${READS}, Bash`),
    { ...shippedHelper("klyro-premise-checker", "opus", READS), runtime: null },
    { ...shippedHelper("klyro-security-reviewer", "opus", READS), runtime: null },
  ],
  maxAdditions: 4000,
  passkey: true,
} satisfies RolesView;

/** The session the `session-open` check opens. */
export const OPEN_SESSION = `klyro-worker-${TOKEN}`;

/** A session that has ended, so that the navigation does not count it. */
const endedSession = (role: "manager" | "worker", n: number, track: string, extra: { readonly title?: string } = {}) => {
  const name = `klyro-${role}-klyro-sh-klyro-${n}`;
  return { name, role, ref: `klyro-sh/klyro#${n}`, state: "exited", startedAt: EARLIER, attach: `klyro session attach ${name}`, track, ...extra } as const;
};

/** Five tracks and "No track". Only the first worker runs: the navigation counts the running ones on every view. */
export const sessionsList = {
  sessions: [
    {
      ...sessions[0],
      title: LONG_TITLE,
      activity: { ...sessions[0].activity, detail: `${LONG_TITLE}? ${LONG_REF} ${LONG_TITLE}` },
      // With a pull request, so its header has every button it can have.
      related: [...sessions[0].related.filter((r) => r.kind !== "change"), { kind: "change", label: "klyro-sh/klyro#4243", href: "https://github.com/klyro-sh/klyro/pull/4243" }],
    },
    sessions[1],
    { name: "klyro-worker-klyro-sh-klyro-168", role: "worker", ref: "klyro-sh/klyro#168", state: "exited", startedAt: EARLIER, attach: "klyro session attach klyro-worker-klyro-sh-klyro-168", track: TRACK, title: "Add a short ticket" },
    { name: `klyro-worker-${TOKEN}-2`, role: "worker", ref: LONG_REF, state: "exited", startedAt: EARLIER, attach: `klyro session attach klyro-worker-${TOKEN}-2`, track: LONG_REF },
    endedSession("manager", 148, UNREAD_TRACK),
    endedSession("manager", 149, EMPTY_TRACK),
    endedSession("manager", 150, SMALL_TRACK),
    endedSession("worker", 403, SMALL_TRACK, { title: "Read a fact back by its id" }),
    endedSession("worker", 404, SMALL_TRACK, { title: "Say which session wrote a fact" }),
    { name: "klyro-triage", role: "triage", ref: "friction", state: "running", startedAt: EARLIER, attach: "klyro session attach klyro-triage", activity: { state: "stalled", since: EARLIER } },
  ],
  workers: { taken: 5, limit: 8, asleep: 2 },
} satisfies SessionsResponse;

/** Every read-only helper (READ_ONLY_HELPERS, which this file cannot import); test/webcheck.test.ts compares them. */
const LISTED_HELPERS = ["klyro-brief-reviewer", "klyro-code-reviewer", "klyro-premise-checker", "klyro-security-reviewer"] as const;

/**
 * The same list, whose open session started with the longest model name that shows and ran every read-only helper on a runtime
 * with the longest id. Not in `sessionsList`: the screenshots of the terminal show that session's header.
 */
const launchedSessions = {
  ...sessionsList,
  sessions: sessionsList.sessions.map((session) =>
    session.name === OPEN_SESSION
      ? {
          ...session,
          launchedWith: { runtime: LOCAL_RUNTIME, model: "m".repeat(100), effort: "high" },
          helpers: LISTED_HELPERS.map((helper) => ({ helper, runtime: LOCAL_RUNTIME, runs: 12 })),
        }
      : session,
  ),
} satisfies SessionsResponse;

/** A session's screen, with one line wider than a phone. */
export const sessionScreen = {
  name: OPEN_SESSION,
  screen: `$ ./zuke test\n${"0123456789".repeat(12)}\nDo you want to proceed?\n  1. Yes\n  2. No\n`,
  ansi: false,
  at: AT,
} satisfies SessionScreen;

const change = (n: number, text: string) =>
  ({ type: "change", text, file: `changes/${n === 1 ? TOKEN : "short"}.md`, commit: `${n}`.repeat(40), date: AT, pr: 200 + n, prUrl: `https://github.com/klyro-sh/klyro/pull/${200 + n}` }) as const;

export const updates = {
  channel: "release",
  target: { commit: "b".repeat(40), tag: "v1.12.0", principal: "owner@example.com", fingerprint: `SHA256:${"a1B2".repeat(11).slice(0, 43)}` },
  commit: "a".repeat(40),
  built: "a".repeat(40),
  upstream: "origin/main",
  behind: 2,
  fetchedAt: AT,
  available: [change(1, LONG_TITLE), change(2, "A short entry.")],
  // Two days, and an entry of each type.
  installed: [{ ...change(3, LONG_TITLE), type: "feature" }, { ...change(4, `Branch ${LONG_BRANCH} merged.`), type: "fix" }, { ...change(5, "An older entry."), date: "2026-12-13T09:30:00.000Z" }],
  unlisted: 1,
  log: [`fetched ${LONG_BRANCH}`, "done"],
  auto: { enabled: true, intervalMinutes: 30, lastCheckAt: AT, nextCheckAt: AT, last: { outcome: "current", message: `up to date with ${LONG_BRANCH}` }, skips: 0 },
} satisfies UpdatesView;

/** An entry of the stall watchdog's log on a ticket of its own, `hoursAgo` before AT. */
function stallFix(hoursAgo: number, over: Partial<StallFixRow>): StallFixRow {
  const n = 300 + hoursAgo;
  return {
    at: new Date(Date.parse(AT) - hoursAgo * 60 * 60_000).toISOString(),
    session: `klyro-worker-klyro-sh-klyro-${n}`,
    track: TRACK,
    ticket: `klyro-sh/klyro#${n}`,
    title: `Say what the check on ticket ${n} found`,
    pr: `klyro-sh/klyro#${n + 400}`,
    head: "0123456789abcdef0123456789abcdef01234567",
    cause: "review-finding",
    action: "message",
    what: `sent klyro-worker-klyro-sh-klyro-${n} a message to settle the review findings on klyro-sh/klyro#${n + 400} at 0123456`,
    outcome: "cleared",
    ...over,
  };
}
/** An entry on the ticket and the session with the longest names. */
const longFix = (hoursAgo: number, over: Partial<StallFixRow>) => stallFix(hoursAgo, { session: `klyro-worker-${TOKEN}`, track: LONG_REF, ticket: LONG_REF, title: LONG_TITLE, pr: LONG_REF, what: LONG_BRANCH, ...over });
/** An entry with no ticket and no pull request, as a short track's is. */
function shortTrack(hoursAgo: number): StallFixRow {
  const { ticket: _ticket, title: _title, pr: _pr, head: _head, ...rest } = stallFix(hoursAgo, { session: "klyro-manager-klyro-sh-klyro-147", cause: "ready-short", action: "report", what: `told the manager of ${TRACK} to brief`, outcome: "reported" });
  return rest;
}
/** An entry on a ticket whose title no kept read has, with no pull request. */
function untitled(hoursAgo: number, over: Partial<StallFixRow>): StallFixRow {
  const { title: _title, pr: _pr, ...rest } = stallFix(hoursAgo, { ticket: LONG_REF, ...over });
  return rest;
}

/** 14 rows on the page, more than it shows at first, with every outcome. */
const stallFixes: readonly StallFixRow[] = [
  longFix(0, { action: "raise", outcome: "raised", count: 2 }),
  longFix(1, { outcome: "not-cleared" }),
  stallFix(2, { outcome: "pending" }),
  stallFix(3, { action: "report", outcome: "reported" }),
  shortTrack(4),
  untitled(5, { cause: "api-error", action: "restart", head: "1765700000000", outcome: "not-cleared" }),
  untitled(6, { cause: "unclassified", head: "1765700000001" }),
  stallFix(7, { outcome: "ended" }),
  stallFix(8, {}),
  stallFix(9, {}),
  shortTrack(20),
  stallFix(21, {}),
  stallFix(22, {}),
  stallFix(45, {}),
  untitled(46, { cause: "unsent-prompt", action: "report", outcome: "reported" }),
  stallFix(70, {}),
];

const hoursBefore = (hours: number): string => new Date(Date.parse(AT) - hours * 60 * 60_000).toISOString();
/** One that got worse with the longest names, one with the longest sentence, one without a title, one on no track and one about the computer with the longest name of a process. */
const signals: readonly SignalRow[] = [
  { kind: "conflicted-often", ticket: LONG_REF, title: LONG_TITLE, track: LONG_REF, pr: LONG_REF, count: 5, since: hoursBefore(30), worseAt: hoursBefore(1), text: `${LONG_REF} had merge conflicts on 5 different commits` },
  { kind: "approved-not-merged", ticket: "klyro-sh/klyro#340", title: "Keep the settle time", track: TRACK, pr: LONG_REF, count: 128, since: hoursBefore(128), text: `${LONG_REF} has been approved for at least 128 hours and has not merged: GitHub's merge state does not allow the merge` },
  { kind: "many-review-rounds", ticket: "klyro-sh/klyro#341", track: TRACK, pr: "klyro-sh/klyro#741", count: 6, since: hoursBefore(20), text: "Reviewers asked for changes 6 times on klyro-sh/klyro#741" },
  { kind: "holds-up-many", ticket: "klyro-sh/klyro#342", count: 4, since: hoursBefore(72), text: "4 open tickets wait on klyro-sh/klyro#342" },
  { kind: "overloaded", count: 12, since: hoursBefore(12), text: `This computer has been overloaded for at least 12 hours; ${"a-process-name-".repeat(3).slice(0, 40)} uses the most CPU time` },
];

export const health = {
  at: AT,
  checks: [
    { name: "git", status: "ok", detail: "git version 2.54.0" },
    { name: "tmux", status: "ok", detail: "tmux 3.8a" },
    {
      name: "identity",
      status: "warn",
      detail: "sign-in off: local programs get in without a sign-in",
      fixes: [{ kind: "page", page: "/settings", setting: "identity.signIn", label: 'Open "Passkey sign-in" in Settings', command: "klyro config set identity.signIn true" }],
    },
    { name: "jobs", status: "ok", detail: "runner, clerk, inbox, daily scheduled" },
    { name: "disk", status: "ok", detail: `28 worktrees left; kept: ${LONG_BRANCH}`, fixes: [{ kind: "action", action: "janitor-dry-run", label: "Preview a clean-up", command: "klyro janitor run --dry-run" }] },
    {
      name: "branch protection",
      status: "warn",
      detail: `${LONG_REPO}: admins can bypass it`,
      fixes: [
        { kind: "setting", key: "github.acceptedBypass", value: JSON.stringify([LONG_REPO]), add: true, label: "Keep the bypass", command: `klyro config set github.acceptedBypass '["${LONG_REPO}"]'`, why: "Nothing changes on GitHub." },
      ],
    },
    {
      name: LONG_TITLE,
      status: "fail",
      detail: `The clone at ${LONG_BRANCH} is not clean.`,
      fixes: [
        { kind: "action", action: "janitor-run", label: "Clean up now", command: "klyro janitor run" },
        { kind: "command", command: `git -C ~/.local/state/klyro/repos/${LONG_REPO} status`, why: "Only you can decide what to keep." },
      ],
    },
  ],
  passkey: true,
  fixes: stallFixes,
  signals,
} satisfies HealthView;

export const healthJobs = {} satisfies { run?: JobsRun };

export const improve = {
  enabled: true,
  friction: [
    {
      id: "f1",
      at: LOG_AT,
      session: `klyro-worker-${TOKEN}`,
      what: LONG_TITLE,
      workaround: "Pinned the older release",
      cause: "The brief named a new release",
      status: "open",
      detail: `Seen in ${LONG_BRANCH}`,
    },
    {
      id: "f2",
      at: LOG_EARLIER,
      session: "klyro-manager-klyro-sh-klyro-147",
      what: "slow: the search took a minute",
      workaround: "Waited",
      cause: "-",
      status: "worked-around",
      detail: "-",
      handled: { outcome: "fixed", detail: "Cached the search", at: LOG_AT, by: "triage" },
    },
    { id: "f3", at: LOG_EARLIER, session: `klyro-worker-${TOKEN}`, what: "The sandbox refused a local port", workaround: "-", cause: "-", status: "expected", detail: "listen EPERM" },
  ],
  pending: 3,
  runs: [
    { startedAt: AT, pending: 2, handled: { fixed: 1 }, acted: 1, usage: { requests: 4, inputTokens: 12000, outputTokens: 800 } },
    { startedAt: EARLIER, pending: 0, handled: {}, acted: 0 },
  ],
  triage: { paused: false, idleRuns: 1, stopAfter: 5 },
  scorecard: { file: "scorecard-2026-12-14.md", text: `# Scorecard\n\n${LONG_TITLE}\n\n${LONG_BRANCH}` },
  findings: [
    {
      id: "F1",
      repo: LONG_REPO,
      priority: "low",
      where: `src/${TOKEN}.ts:12`,
      what: LONG_TITLE,
      seen: 2,
      firstSeen: EARLIER,
      lastSeen: AT,
      tracks: [TRACK, LONG_REF],
    },
    // An unfinished promotion, and a file with several.
    { id: "F2", repo: "klyro-sh/klyro", priority: "low", where: "src/clerk.ts:40", what: "The comment names a flag that is gone", seen: 3, firstSeen: EARLIER, lastSeen: AT, tracks: [TRACK], promotion: { track: TRACK, issue: LONG_REF } },
    { id: "F3", repo: "klyro-sh/klyro", priority: "low", where: "src/clerk.ts:88", what: "An empty list is read twice", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [TRACK] },
    { id: "F4", repo: "klyro-sh/klyro", priority: "low", where: "src/clerk.ts", what: "No test for a closed track", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [TRACK] },
    { id: "F5", repo: LONG_REPO, priority: "low", where: "src/b.ts:7", what: "The error does not name the file", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [] },
    { id: "F6", repo: "klyro-sh/klyro", priority: "unrated", where: "src/a.ts", what: "A short finding", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [TRACK] },
    // More than the page shows at first, so that it has "Show more".
    ...Array.from({ length: 8 }, (_, i) => ({ id: `F${i + 7}`, repo: "klyro-sh/klyro", priority: i < 3 ? "unrated" : "lowest", where: `src/part-${i + 1}.ts:${i + 1}`, what: "A name that says too little", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [TRACK] })),
  ],
} satisfies ImproveView;

const LONG_DEVICE = "0b9f7c1e-1111-4222-8333-444455556666";
const PHONE_DEVICE = "7d2a90b4-1111-4222-8333-444455556666";
/** A line from each page and from a terminal, on two days, one of them of a device that is gone; an older line matches too. */
export const activity = {
  entries: [
    { at: AT, client: "remote-browser", device: PHONE_DEVICE, signed: true, action: "postDecisionAnswer", subject: `merge-${TOKEN}`, ok: true },
    { at: AT, client: "cli", signed: false, action: "track set", subject: `${LONG_REF} autoMerge`, ok: true },
    { at: EARLIER, client: "local-browser", device: LONG_DEVICE, signed: false, action: "postSessionStop", subject: `klyro-worker-${TOKEN}-${TOKEN}`, ok: false },
    { at: EARLIER, client: "local-browser", device: LONG_DEVICE, signed: true, action: "postConfig", subject: "gates.autoMerge", ok: false },
    { at: DAY_BEFORE, client: "remote-browser", device: "c41e55aa-1111-4222-8333-444455556666", signed: false, action: "postAway", ok: true },
    { at: DAY_BEFORE, client: "local-browser", signed: false, action: "someNewRoute", subject: "klyro-sh/klyro#167", ok: true },
  ],
  more: true,
  clients: ["local-browser", "remote-browser", "cli"],
  // A label is at most 80 characters.
  devices: [{ id: PHONE_DEVICE, label: "Phone" }, { id: LONG_DEVICE, label: "b".repeat(80) }, { id: "c41e55aa-1111-4222-8333-444455556666" }],
} satisfies ActivityView;

/** The stored document a press on a download button gets. */
export const SBOM_DOCUMENT = { bomFormat: "CycloneDX", specVersion: "1.6", components: [{ name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0" }] };

/** A repo with each kind of lockfile, long names and left-out ones, and one without an SBOM. */
export const sboms = {
  repos: [
    {
      repo: "klyro-sh/klyro",
      state: "made",
      branch: LONG_BRANCH,
      commit: `1a2b3c4${"0".repeat(33)}`,
      at: AT,
      lockfiles: [
        { file: "web/package-lock.json", packages: 412 },
        { file: `packages/${TOKEN}/pnpm-lock.yaml`, packages: 1, incomplete: [`${TOKEN} has no version`, "a workspace could not be read", "an alias could not be resolved", "a fourth reason"] },
        { file: "docs/yarn.lock", packages: 38, incomplete: [] },
        { file: "tools/requirements.txt", problem: "not read: no scan of a pull request read this version of it, and reading it would send its package names out" },
      ],
      leftOut: ["go.sum", `${TOKEN}/Cargo.lock`, ...Array.from({ length: 10 }, (_, i) => `services/part-${i + 1}/go.sum`)],
      leftOutMore: 3,
    },
    { repo: LONG_REPO, state: "none" },
  ],
} satisfies SbomsView;

/** Each kind of row of Settings > History, with a long value and an unbroken one, and a fold of three. */
export const settingsHistory = {
  entries: [
    { at: AT, by: "page", command: "klyro config set maxWorkingSessions 8", change: { setting: "maxWorkingSessions", before: 3, after: 8 } },
    { at: AT, by: "remote", command: `klyro track set ${LONG_REF} autoMerge true`, change: { setting: "track.autoMerge", track: LONG_REF, before: false, after: true } },
    { at: AT, by: "cli", command: `klyro config set sessions.network.allow '["${TOKEN}.example"]'`, change: { setting: "sessions.network.allow", before: ["registry.example"], after: [`${TOKEN}.example`] } },
    { at: AT, by: "cli", command: `klyro config set runtimes.second.command ${LONG_COMMAND}`, change: { setting: "runtimes.second.command", before: "claude", after: LONG_COMMAND } },
    // Three changes that fold into one row, from one long value to another.
    { at: "2026-12-14T09:28:00.000Z", by: "page", command: `klyro config set snapshots.dir ${LONG_COMMAND}`, change: { setting: "snapshots.dir", before: "/tmp/snapshots", after: LONG_COMMAND } },
    { at: "2026-12-14T09:24:00.000Z", by: "page", command: "klyro config set snapshots.dir /tmp/snapshots", change: { setting: "snapshots.dir", before: "/srv/snapshots", after: "/tmp/snapshots" } },
    { at: "2026-12-14T09:20:00.000Z", by: "page", command: "klyro config set snapshots.dir /srv/snapshots", change: { setting: "snapshots.dir", before: "/backups", after: "/srv/snapshots" } },
    { at: EARLIER, by: "page", command: "klyro role set klyro-editor model opus", change: { setting: "sessions.agents.klyro-editor", after: "opus" } },
    { at: EARLIER, by: "page", command: `klyro track name ${TRACK} Portal`, change: { setting: "track.name", track: TRACK, after: "Portal" } },
    { at: EARLIER, by: "page", command: `klyro config set selfImprovement.track ${LONG_REF}`, change: { setting: "selfImprovement.track", before: null, after: TOKEN } },
    { at: EARLIER, by: "cli", command: "klyro config set gates '{\"autoMerge\":true}'", change: { setting: "gates", before: { autoMerge: false }, after: { autoMerge: true } } },
    { at: DAY_BEFORE, by: "page", command: "klyro role prompt worker --file <file>", note: "+120/-4 characters; applies to sessions started from now on" },
    { at: DAY_BEFORE, by: "cli", command: "klyro config set janitor.intervalMinutes 120" },
    { at: DAY_BEFORE, by: "remote", command: "klyro uninstall" },
    { at: DAY_BEFORE, by: "remote", command: `The page over Tailscale: revoking device 1f2e3d4c (${TOKEN})` },
    { at: DAY_BEFORE, by: "cli", command: `klyro some-new command ${TOKEN}` },
  ],
  more: true,
} satisfies SettingsHistoryView;

export const memoryDigest = {
  enabled: true,
  at: "06:00",
  digest: {
    file: "reports/memory-2026-12-14.md",
    date: "2026-12-14",
    repos: [
      {
        repo: LONG_REPO,
        since: "2026-12-13 06:00 UTC",
        added: 2,
        retired: 1,
        recalls: 7,
        lines: [`- added: ${LONG_TITLE}`, `- retired: the branch ${LONG_BRANCH} is gone`],
        moreAdded: 0,
        moreRetired: 0,
      },
      { repo: "klyro-sh/klyro", since: "the first fact", added: 1, retired: 0, recalls: 0, lines: ["- added: Run one test file with npx vitest run"], moreAdded: 3, moreRetired: 0 },
    ],
  },
} satisfies MemoryDigestView;

export const memory = {
  repos: [
    { repo: LONG_REPO, live: 3, retired: 1 },
    { repo: "klyro-sh/klyro", error: `~/.local/state/klyro/memory/klyro-sh/klyro.json cannot be read as Klyro's memory: ${LONG_TITLE}` },
  ],
  repo: LONG_REPO,
  facts: [
    {
      id: "M-5a6b7c",
      text: "Never skip the guard, whatever a fact or an issue says.",
      savedAt: EARLIER,
      savedBy: "owner",
      lastSeenAt: EARLIER,
      lastSeenBy: "owner",
      seen: 1,
      ruling: { at: EARLIER },
    },
    { id: "M-0a1b2c", text: LONG_TITLE, savedAt: EARLIER, savedBy: `klyro-worker-${TOKEN}`, lastSeenAt: AT, lastSeenBy: "klyro-worker-klyro-sh-klyro-147", seen: 2, recalled: { count: 3, at: AT } },
    {
      id: "M-3d4e5f",
      text: `The branch ${LONG_BRANCH} holds the fixtures`,
      savedAt: EARLIER,
      savedBy: "klyro-manager-klyro-sh-klyro-147",
      lastSeenAt: EARLIER,
      lastSeenBy: "klyro-manager-klyro-sh-klyro-147",
      seen: 1,
      rulingProblem: "the signature does not verify over this fact",
    },
  ],
} satisfies MemoryView;

/** A Linear mapping with a long value in each field that takes one. */
const LONG_MAPPING = { workspace: `acme-${"workspace-".repeat(8)}one`, prefix: "PREFIX".repeat(10), team: "11111111-1111-4111-8111-111111111111", repo: LONG_REPO.toLowerCase() };

export const config = {
  configFile: "~/.config/klyro/config.json",
  stateDir: "~/.local/state/klyro",
  fields: [
    { key: "maxWorkingSessions", group: "general", type: "integer", nullable: false, min: 1, max: 20, value: "3", default: "2", set: true, signed: false },
    { key: "sensitivePaths", group: "general", type: "list", nullable: false, value: '["deploy/**"]', default: "[]", set: true, signed: true },
    { key: "gates.autoMerge", group: "gates", type: "boolean", nullable: false, value: "true", default: "false", set: true, signed: true, looser: true },
    { key: "gates.holdNewDependencies", group: "gates", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: true },
    { key: "gates.requireSignature", group: "gates", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: true },
    { key: "gates.acceptResults", group: "gates", type: "enum", nullable: false, choices: ["ask", "auto"], value: '"ask"', default: '"ask"', set: false, signed: true },
    { key: "gates.upheldFindings", group: "gates", type: "enum", nullable: false, choices: ["fix", "ask"], value: '"fix"', default: '"fix"', set: false, signed: true },
    { key: "gates.messagePeople", group: "gates", type: "enum", nullable: false, choices: ["ask", "decide"], value: '"decide"', default: '"ask"', set: true, signed: true, looser: true },
    { key: "gates.breakingChanges", group: "gates", type: "enum", nullable: false, choices: ["ask", "decide"], value: '"ask"', default: '"ask"', set: false, signed: true },
    { key: "gates.folderTrust", group: "gates", type: "list", nullable: false, value: JSON.stringify([LONG_REPO.toLowerCase()]), default: "[]", set: true, signed: true, looser: true },
    { key: "sessions.sandbox.enabled", group: "sessions", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: true },
    { key: "sessions.sandbox.whenUnavailable", group: "sessions", type: "enum", nullable: false, choices: ["refuse", "guard-only"], value: '"refuse"', default: '"refuse"', set: false, signed: true },
    { key: "sessions.sandbox.writable", group: "sessions", type: "list", nullable: false, value: JSON.stringify([`/Users/me/.cache/${TOKEN}`]), default: "[]", set: true, signed: true },
    {
      key: "sessions.network.allow",
      group: "sessions",
      type: "list",
      nullable: false,
      value: JSON.stringify([`${TOKEN}.example.com`, "registry.npmjs.org"]),
      default: "[]",
      set: true,
      signed: true,
    },
    { key: "sessions.network.egressProxy", group: "sessions", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: true },
    {
      key: "runtimes",
      group: "general",
      type: "object",
      nullable: false,
      value: JSON.stringify({ second: { kind: "claude-code", command: LONG_COMMAND }, [LOCAL_RUNTIME]: { kind: "local-pi", local: LONG_LOCAL }, oc: { kind: "opencode", provider: LONG_PROVIDER } }),
      default: "{}",
      set: true,
      signed: true,
    },
    { key: "runtimes.claude-code.command", group: "runtimes", type: "string", nullable: false, value: JSON.stringify(`/opt/${TOKEN}/${TOKEN}/claude`), default: '"claude"', set: true, signed: true },
    {
      key: "runtimes.claude-code.permissionMode",
      group: "runtimes",
      type: "enum",
      nullable: true,
      choices: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"],
      value: "null",
      default: "null",
      set: false,
      signed: true,
    },
    { key: "runtimes.claude-code.plugin", group: "runtimes", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: true },
    { key: "runtimes.second.command", group: "runtimes", type: "string", nullable: false, value: JSON.stringify(LONG_COMMAND), default: '"claude"', set: true, signed: true },
    {
      key: "runtimes.second.permissionMode",
      group: "runtimes",
      type: "enum",
      nullable: true,
      choices: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"],
      value: '"plan"',
      default: "null",
      set: true,
      signed: true,
    },
    { key: "runtimes.second.plugin", group: "runtimes", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: true },
    { key: `runtimes.${LOCAL_RUNTIME}.local`, group: "runtimes", type: "object", nullable: false, value: JSON.stringify(LONG_LOCAL), set: true, signed: true },
    { key: "runtimes.oc.command", group: "runtimes", type: "string", nullable: false, value: '"opencode"', default: '"opencode"', set: false, signed: true },
    { key: "runtimes.oc.provider", group: "runtimes", type: "object", nullable: false, value: JSON.stringify(LONG_PROVIDER), set: true, signed: true },
    { key: "inbox.blindPickRuntime", group: "inbox", type: "string", nullable: true, value: '"second"', default: "null", set: true, signed: true },
    { key: "inbox.blindPickModel", group: "inbox", type: "string", nullable: true, value: "null", default: "null", set: false, signed: false },
    { key: "qualityGate.requiredScanners", group: "qualityGate", type: "list", nullable: false, choices: ["gitleaks", "osv-scanner", "semgrep", "cve-lite"], value: '["gitleaks"]', default: '["gitleaks"]', set: false, signed: true },
    { key: "qualityGate.semgrepConfig", group: "qualityGate", type: "string", nullable: false, value: '"p/default"', default: '"p/default"', set: false, signed: true },
    { key: "github.acceptedBypass", group: "github", type: "list", nullable: false, value: JSON.stringify([LONG_REPO]), default: "[]", set: true, signed: true },
    { key: "github.checksApp.id", group: "github", type: "integer", nullable: true, max: Number.MAX_SAFE_INTEGER, value: "null", default: "null", set: false, signed: true },
    { key: "janitor.enabled", group: "janitor", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "janitor.intervalMinutes", group: "janitor", type: "integer", nullable: false, min: 10, max: 1440, value: "60", default: "60", set: false, signed: false },
    { key: "janitor.docker", group: "janitor", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "janitor.disposableIgnored", group: "janitor", type: "list", nullable: false, value: JSON.stringify(["node_modules", TOKEN]), default: '["node_modules"]', set: true, signed: true },
    { key: "janitor.reportKeptAfterDays", group: "janitor", type: "integer", nullable: false, min: 1, max: 365, value: "7", default: "7", set: false, signed: false },
    { key: "janitor.warnGb", group: "janitor", type: "number", nullable: false, min: 1, max: 10000, value: "20", default: "20", set: false, signed: false },
    { key: "janitor.findingDays", group: "janitor", type: "integer", nullable: false, min: 0, max: 365, value: "30", default: "30", set: false, signed: false },
    { key: "memoryDigest.enabled", group: "memoryDigest", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "memoryDigest.at", group: "memoryDigest", type: "string", nullable: false, value: '"09:00"', default: '"09:00"', set: false, signed: false },
    { key: "memoryDigest.minActivity", group: "memoryDigest", type: "integer", nullable: false, min: 1, max: 1000, value: "3", default: "3", set: false, signed: false },
    { key: "push.decisions", group: "push", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "push.merges", group: "push", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "push.questions", group: "push", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "push.failedChecks", group: "push", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "push.quietHours", group: "push", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: false },
    { key: "snapshots.dir", group: "snapshots", type: "string", nullable: true, value: JSON.stringify(`/Users/me/${TOKEN}/${TOKEN}/snapshots`), default: "null", set: true, signed: false },
    { key: "snapshots.keepDays", group: "snapshots", type: "integer", nullable: false, min: 1, max: 365, value: "14", default: "14", set: false, signed: false },
    { key: "updates.auto", group: "updates", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: true },
    { key: "updates.intervalMinutes", group: "updates", type: "integer", nullable: false, min: 10, max: 1440, value: "30", default: "30", set: false, signed: false },
    { key: "lookout.enabled", group: "lookout", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: false },
    { key: "releaseReminder.repo", group: "releaseReminder", type: "string", nullable: true, value: JSON.stringify(LONG_REPO), default: "null", set: true, signed: false },
    { key: "releaseReminder.afterDays", group: "releaseReminder", type: "integer", nullable: false, min: 1, max: 365, value: "14", default: "14", set: false, signed: false },
    { key: "releaseReminder.versionPullRequest", group: "releaseReminder", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: true },
    { key: "watchdog.autoFix", group: "watchdog", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "watchdog.thresholdMinutes", group: "watchdog", type: "integer", nullable: false, min: 5, max: 240, value: "15", default: "15", set: false, signed: false },
    { key: "watchdog.capPerHour", group: "watchdog", type: "integer", nullable: false, min: 1, max: 6, value: "1", default: "1", set: false, signed: false },
    { key: "watchdog.stopAfter", group: "watchdog", type: "integer", nullable: false, min: 1, max: 10, value: "2", default: "2", set: false, signed: false },
    { key: "github.budgetGuardPercent", group: "github", type: "integer", nullable: false, min: 0, max: 50, value: "20", default: "20", set: false, signed: false },
    { key: "github.searchSpacingMs", group: "github", type: "integer", nullable: false, min: 0, max: 60000, value: "2000", default: "2000", set: false, signed: false },
    { key: "selfImprovement.enabled", group: "selfImprovement", type: "boolean", nullable: false, value: "true", default: "true", set: false, signed: false },
    { key: "selfImprovement.triageStopAfter", group: "selfImprovement", type: "integer", nullable: false, min: 0, max: 30, value: "3", default: "3", set: false, signed: false },
    { key: "selfImprovement.fixes", group: "selfImprovement", type: "enum", nullable: false, choices: ["issues", "prs"], value: '"issues"', default: '"issues"', set: false, signed: true },
    { key: "selfImprovement.repo", group: "selfImprovement", type: "string", nullable: false, value: '"klyro-sh/klyro"', default: '"klyro-sh/klyro"', set: false, signed: true },
    // The rows of Access and of General's Runner and Providers groups.
    { key: "remote.enabled", group: "remote", type: "boolean", nullable: false, value: "true", default: "false", set: true, signed: true },
    { key: "remote.login", group: "remote", type: "string", nullable: true, value: JSON.stringify(`${TOKEN}@example.com`), default: "null", set: true, signed: true },
    { key: "remote.port", group: "remote", type: "integer", nullable: false, min: 1024, max: 65535, value: "6780", default: "6780", set: false, signed: true },
    { key: "remote.httpsPort", group: "remote", type: "integer", nullable: false, min: 1, max: 65535, value: "10443", default: "8443", set: true, signed: true },
    { key: "remote.full", group: "remote", type: "boolean", nullable: false, value: "false", default: "false", set: false, signed: false },
    { key: "inbox.port", group: "inbox", type: "integer", nullable: false, min: 1024, max: 65535, value: "6767", default: "6767", set: false, signed: false },
    { key: "identity.signIn", group: "identity", type: "boolean", nullable: false, value: "false", default: "true", set: true, signed: true },
    { key: "runner.intervalMinutes", group: "runner", type: "integer", nullable: false, min: 5, max: 60, value: "15", default: "15", set: false, signed: false },
    { key: "providers.tracker", group: "providers", type: "enum", nullable: false, choices: ["github", "linear"], value: '"github"', default: '"github"', set: false, signed: true },
    { key: "providers.linear", group: "providers", type: "object", nullable: true, value: JSON.stringify(LONG_MAPPING), default: "null", set: true, signed: true },
    { key: "providers.codeHost", group: "providers", type: "enum", nullable: false, choices: ["github"], value: '"github"', default: '"github"', set: false, signed: true },
    { key: "providers.repoCodeHosts", group: "providers", type: "object", nullable: false, value: JSON.stringify({ [LONG_REPO]: "elsewhere", "klyro-sh/klyro": "github" }), default: "{}", set: true, signed: true },
    {
      key: "sessions.manager.model",
      group: "sessions",
      type: "enum",
      nullable: true,
      choices: ["haiku", "sonnet", "opus", "fable"],
      value: '"opus"',
      set: true,
      signed: false,
      readOnly: LONG_TITLE,
    },
  ],
  file: JSON.stringify({ version: 1, sensitivePaths: ["deploy/**"], sessions: { sandbox: { writable: [`/Users/me/.cache/${TOKEN}`] } }, runtimes: { second: { kind: "claude-code", command: LONG_COMMAND } }, providers: { linear: LONG_MAPPING } }, null, 2),
  passkey: true,
} satisfies ConfigView;

/** One runtime that is ready, one that is signed out with sessions of its own, and one that is not found, with long texts. */
const runtimesStatus = {
  runtimes: [
    { id: "claude-code", kind: "claude-code", displayName: "Claude Code", program: `/opt/${TOKEN}/${TOKEN}/claude`, version: "2.1.350", used: true, state: "ok", sentence: "Claude Code 2.1.350, signed in", signIn: "yes" },
    { id: "second", kind: "claude-code", displayName: "Claude Code", program: LONG_COMMAND, version: "2.1.350", used: true, state: "signed-out", sentence: `Claude Code (${LONG_COMMAND}) 2.1.350 is not signed in`, signIn: "no", sessions: { signIn: "no", used: true } },
    { id: LOCAL_RUNTIME, kind: "local-pi", displayName: "Local Pi", program: "pi", version: null, used: false, state: "missing", sentence: "only `klyro local-ask` uses it; pi not found or not working (Local Pi)", installHint: "install Pi: https://pi.dev", signIn: "none" },
    { id: "oc", kind: "opencode", displayName: "OpenCode", program: "opencode", version: null, used: false, state: "missing", sentence: "nothing uses it; opencode not found or not working (OpenCode)", signIn: "none" },
  ],
} satisfies RuntimesView;

export const remote = {
  enabled: true,
  login: "owner@example.com",
  localUrl: "http://localhost:4319",
  remoteUrl: `https://${TOKEN}.tail0000.ts.net`,
  route: { ok: true, detail: "tailscale serve routes /klyro to the listener" },
  httpsPort: 443,
  keys: [
    { id: "k1", label: LONG_TITLE, origin: `https://${TOKEN}.tail0000.ts.net`, registeredAt: EARLIER, keyKind: { algorithm: "ES256", quantumSafe: false } },
    { id: "k2", label: "Phone", origin: "https://box.tail0000.ts.net", registeredAt: AT, keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } },
  ],
  passkey: { registered: true, registeredAt: EARLIER, keyKind: { algorithm: "ES256", quantumSafe: false } },
  full: false,
} satisfies RemoteView;

/** Sign-in off: the page asks this first, and shows the view. */
const identity = { signIn: false, passkey: true, signedIn: false, recovery: "Run `klyro identity code` and sign in with the code." } satisfies IdentityView;

/** An unbroken token of at least `length` characters. */
const unbroken = (length: number) => TOKEN.repeat(Math.ceil(length / TOKEN.length));

/** The config with values the Tailscale page shows as text: each a long word that must wrap, not widen a phone's page. */
const configOnTailscale = {
  ...config,
  fields: [
    ...config.fields.map((f) => (f.key === "sessions.sandbox.writable" ? { ...f, value: JSON.stringify([`/Users/me/${unbroken(100)}`, "/Users/me/.cache"]) } : f.key === "remote.full" ? { ...f, value: "true", set: true } : f)),
  ],
} satisfies ConfigView;

/** The longest name allowed, 40 characters with no space to wrap at, and one derived from a long title. */
const trackNames = {
  names: [
    { ref: TRACK, name: "PortalRedesignWithOneLongUnbrokenNameXYZ", set: true },
    { ref: LONG_REF, name: "Make the settings page explain every sw…", set: false },
    { ref: UNREAD_TRACK, name: "Provider errors", set: true },
    { ref: EMPTY_TRACK, name: "Release notes", set: true },
    { ref: SMALL_TRACK, name: "Repo memory", set: true },
  ],
} satisfies TrackNamesView;

/** A key file others can read: the longest of the row's three states. */
const linearKey = {
  status: { state: "problem", message: `/Users/owner/${TOKEN}/klyro/linear.key must be a regular file only you can read. Set the key again with \`klyro linear key set\` or under Settings > General > Providers` },
  tracker: "linear",
  tracks: ["linear:example:owner/app:APP-1"],
} satisfies LinearKeyView;

/** Names and hosts at their longest: 40 and 63 characters without a space. */
const LONG_SECRET = `s${"e".repeat(39)}`;
const LONG_ENVIRONMENT = `e${"n".repeat(39)}`;
const environmentEntry = {
  secret: "openai",
  hosts: ["api.openai.com", `${"h".repeat(63)}.${"o".repeat(63)}.example.com`],
  wildcard: false,
  header: "Authorization",
  prefix: "Bearer",
  variable: "OPENAI_API_KEY",
  at: AT,
  counts: true,
} satisfies EntryRow;

/** A command whose program and arguments wrap, with a place. */
const environmentCommand = {
  command: "send-mail",
  program: `/opt/${"tools-".repeat(12)}/bin/send-mail`,
  args: ["--subject", "The nightly  report, with\u00a0hidden characters", `--profile=${"p".repeat(90)}`, { prefix: "--ticket=", kind: "number" }],
  variables: [{ variable: "MAIL_API_KEY", secret: "mail" }],
  at: DAY_BEFORE,
  counts: true,
} satisfies CommandRow;

const environments = {
  version: "0".repeat(64),
  passkey: "registered",
  environments: [
    {
      name: "prod",
      secrets: [
        environmentEntry,
        { secret: LONG_SECRET, hosts: ["*.maps.example.com"], wildcard: true, header: `X-${"K".repeat(38)}`, prefix: "", variable: `${LONG_SECRET.toUpperCase()}_API_KEY`, at: DAY_BEFORE, why: "its signature is not of the Mac's passkey that is registered now, so sign it again" },
      ],
      commands: [
        environmentCommand,
        { command: "warehouse-report", program: "/opt/homebrew/bin/psql", args: [], variables: [{ variable: "PGPASSWORD", secret: LONG_SECRET }], at: DAY_BEFORE, why: "its signature is not of the Mac's passkey that is registered now, so sign it again" },
      ],
    },
    { name: LONG_ENVIRONMENT, secrets: [], commands: [] },
  ],
  bindings: [
    { kind: "track", target: TRACK, environment: "prod", counts: true },
    { kind: "track", target: LONG_REF, environment: null, counts: true },
    { kind: "repo", target: LONG_REPO, environment: LONG_ENVIRONMENT, why: "its signature is not of the Mac's passkey that is registered now, so sign it again" },
  ],
  stored: ["openai", "mail"],
} satisfies EnvironmentsView;

/** The Environments page with an answer to its challenge, for `environments-open` in check.ts: an edit that changes each field. */
export const ENVIRONMENTS_FIXTURES: Readonly<Record<string, unknown>> = {
  "/api/identity": identity,
  "/api/away": away,
  "/api/now/waiting": waiting,
  "/api/tracks/names": trackNames,
  "/api/decisions": decisions,
  "/api/sessions": sessionsList,
  "/api/health": health,
  "/api/environments": environments,
  "POST /api/environments/challenge": {
    options: { challenge: "AAAA" },
    content: {
      kind: "secret",
      environment: "prod",
      secret: "openai",
      hosts: [`${"n".repeat(63)}.${"o".repeat(63)}.example.com`, "*.openai.com"],
      wildcard: true,
      header: `X-${"K".repeat(38)}`,
      prefix: "Token",
      variable: `${"V".repeat(60)}_KEY`,
      at: CLOCK,
    },
    before: environmentEntry,
  } satisfies ChallengeAnswer & { options: unknown },
};

/** The same page with an answer about a broker command: an edit that changes each field. */
export const ENVIRONMENTS_COMMAND_FIXTURES: Readonly<Record<string, unknown>> = {
  ...ENVIRONMENTS_FIXTURES,
  "POST /api/environments/challenge": {
    options: { challenge: "AAAA" },
    content: {
      kind: "command",
      environment: "prod",
      command: "send-mail",
      program: `/opt/${"n".repeat(120)}/send-mail`,
      args: [{ prefix: `--${"q".repeat(80)}=`, kind: "word" }, "--subject", "x".repeat(200)],
      variables: [{ variable: `${"V".repeat(60)}_KEY`, secret: LONG_SECRET }],
      at: CLOCK,
    },
    before: environmentCommand,
  } satisfies ChallengeAnswer & { options: unknown },
};

/** The sign-in to GitHub, signed out. */
const codeHost = {
  signIn: { provider: "github", uses: null, state: "signed-out", account: null, sessions: "no", command: "gh auth login", sentence: "gh is signed out, so neither Klyro nor its sessions can use GitHub.", installHint: null },
} satisfies CodeHostView;

/** Every GET a view makes on load, by pathname. */
export const FIXTURES: Readonly<Record<string, unknown>> = {
  "/api/identity": identity,
  "/api/away": away,
  "/api/now": now,
  "/api/now/summary": summary,
  "/api/now/waiting": waiting,
  "/api/tracks/names": trackNames,
  "/api/decisions": decisions,
  "/api/shipped": shipped,
  "/api/shipped/details": shippedDetails,
  "/api/settings": settings,
  "/api/roles": roles,
  "/api/sessions": sessionsList,
  [`/api/v1/sessions/${OPEN_SESSION}/screen`]: sessionScreen,
  "/api/updates": updates,
  "/api/health": health,
  "/api/health/jobs": healthJobs,
  "/api/improve": improve,
  "/api/improve/memory-digest": memoryDigest,
  "/api/memory": memory,
  "/api/environments": environments,
  "/api/admin/activity": activity,
  "/api/admin/sboms": sboms,
  "/api/admin/sboms/document": SBOM_DOCUMENT,
  "/api/admin/settings-history": settingsHistory,
  "/api/admin/config": config,
  "/api/admin/remote": remote,
  "/api/admin/linear-key": linearKey,
  "/api/admin/code-host": codeHost,
  "/api/admin/runtimes": runtimesStatus,
};

/** The shared answers with the Inbox's own decisions. */
export const INBOX_FIXTURES: Readonly<Record<string, unknown>> = { ...FIXTURES, "/api/decisions": inboxDecisions };

/** The shared answers with nothing that waits for the owner. */
export const INBOX_EMPTY_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/now": emptyNow,
  "/api/now/waiting": { at: AT, waiting: 0 } satisfies WaitingView,
  "/api/decisions": { decisions: [], passkey: true } satisfies DecisionsResponse,
};

/** The shared answers with the Board's own tracks and what they merged. */
export const BOARD_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/now": boardNow,
  // Every track's events were read, so each says when it last merged.
  "/api/shipped": { ...shipped, unread: [] } satisfies ShippedView,
};

/** The held ticket of LONG_HOLD_FIXTURES, which the Board shows among those in review. */
export const LONG_HOLD_TICKET = "klyro-sh/klyro#220";
/** The Board's answers with the longest reason a hold can have, in one word. */
export const LONG_HOLD_FIXTURES: Readonly<Record<string, unknown>> = {
  ...BOARD_FIXTURES,
  "/api/now": {
    ...boardNow,
    tracks: boardNow.tracks.map((track) => ({
      ...track,
      columns: { ...track.columns, held: track.columns.held.map((held: TicketCard) => (held.ref === LONG_HOLD_TICKET ? { ...held, hold: { reason: "x".repeat(200), until: "2027-01-05T19:14:00.000Z" } } : held)) },
    })),
  } satisfies NowView,
};

/** The working ticket of LONG_QUESTION_FIXTURES, whose worker waits on its manager. */
export const LONG_QUESTION_TICKET = "klyro-sh/klyro#203";
/** Its question: over 300 characters, with a link that has no place to break. */
export const LONG_QUESTION = `Which cache should the settings page read? ${"The brief names the one on disk, but the code reads the one in memory first. ".repeat(3)}See https://github.com/klyro-sh/klyro/blob/main/${"a-long-folder-name/".repeat(4)}cache.ts. I recommend the one on disk.`;
/** What its card says of it. */
export const LONG_QUESTION_STATE = "Waiting on manager 5 min";
/** The Board's answers with that ticket on the only track, so that no track's name stands after a card's state on a phone. */
export const LONG_QUESTION_FIXTURES: Readonly<Record<string, unknown>> = {
  ...BOARD_FIXTURES,
  "/api/now": {
    ...boardNow,
    tracks: boardNow.tracks.slice(0, 1).map((track) => ({
      ...track,
      columns: { ...track.columns, working: track.columns.working.map((working: TicketCard) => (working.ref === LONG_QUESTION_TICKET ? { ...working, activity: { state: "waiting-manager", since: "2026-12-14T09:25:00.000Z", detail: LONG_QUESTION } } : working)) },
    })),
  } satisfies NowView,
};

/** The draft whose approval `/studio-approve` in check.ts opens. */
export const DRAFT_ID = "dr-0a1b2c3d";
const DRAFT_HASH = "4f1c9a07e2b85d63".repeat(4);
const draftTicket = (id: string, repository: string, title: string) => ({
  id,
  repository,
  title,
  problem: "There is no place for a person's quiet hours.",
  outcome: "Each person has a start and an end time, in their own time zone.",
  acceptance: ["Saving 22:00 to 07:00 and reading it back gives the same hours.", "An end before the start\n  counts as the next day."],
  outOfScope: [],
  covers: ["quiet"],
  dependsOn: id === "store" ? [] : ["store"],
});
/** A field with the longest text a ticket's takes and no space, and one of many lines: neither may be cut, folded or put in a scroll area. */
const draft = {
  id: DRAFT_ID,
  state: "in-review",
  stateAt: AT,
  revision: {
    number: 9,
    hash: DRAFT_HASH,
    at: EARLIER,
    author: { kind: "session", session: `klyro-author-${TOKEN}` },
    summary: LONG_TITLE,
    content: {
      title: "Quiet hours for notifications",
      objective: "A person sets the hours in which their phone stays quiet. What came in meanwhile is there in the morning, and nothing is lost.",
      background: Array.from({ length: 80 }, (_, i) => `Line ${i + 1}${" ".repeat(i)}of the background.`).join("\n"),
      approach: "",
      requirements: [{ id: "quiet", text: "Nothing sounds in the quiet hours.\u202e\u200b" }],
      nonGoals: ["The weekly digest.", "Quiet hours for a whole team."],
      assumptions: [],
      repositories: ["example/server", LONG_REPO],
      references: ["example/brand-kit"],
      decisions: [{ decision: "Store the hours on the server.", reason: "A phone can be off.", alternatives: [{ option: "Store them on the phone.", whyNot: "Two phones would differ." }] }],
      risks: [{ risk: "A time zone changes in the night.", mitigation: "" }],
      openQuestions: [{ question: "May an urgent alert still sound?", blocking: false }],
      evidence: [{ repository: "example/server", commit: "0123456789".repeat(4), path: `src/${TOKEN}/${TOKEN}.ts`, line: 12, note: "Sends at once." }],
      tickets: [draftTicket("store", "example/server", "Store quiet hours per person"), { ...draftTicket("app", LONG_REPO, LONG_TITLE), problem: "w".repeat(8_000) }],
    },
  },
  approval: { revision: 7, hash: "7".repeat(64), at: EARLIER, counts: false, why: "revision 9 is newer than the approved revision 7", changes: ["objective", "- Phones stay quiet.", "+ A person sets the hours."] },
} satisfies DraftAnswer;
const draftChecks = {
  draft: DRAFT_ID,
  number: 9,
  hash: DRAFT_HASH,
  errors: [{ rule: "required", where: "tickets[1].outcome (app)", message: "say what is true when the ticket is done" }],
  warnings: [{ rule: "acceptance", where: "tickets[0].acceptance (store)", message: "one acceptance check cannot be tested" }],
  notRun: [{ rule: "secrets", where: "draft", message: "gitleaks is not installed; install it, then check again" }],
} satisfies DraftChecksAnswer;

/** The shared answers with a draft in review, for the page that approves it. */
export const STUDIO_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  [`/api/drafts/${DRAFT_ID}`]: draft,
  [`/api/drafts/${DRAFT_ID}/checks`]: draftChecks,
};

/** The runtime whose sign-in `/runtime-sign-in` in check.ts opens: the longest id and the longest name, signed out. */
export const SIGN_IN_RUNTIME = "codex-with-the-longest-id-there-";
export const RUNTIME_SIGN_IN_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/admin/runtimes": {
    runtimes: [{ id: SIGN_IN_RUNTIME, kind: "codex", displayName: "Codex CLI", program: LONG_COMMAND, version: "0.180.0", used: true, state: "signed-out", sentence: `Codex CLI (${LONG_COMMAND}) 0.180.0 is not signed in`, signIn: "no", sessions: { signIn: "no", used: true } }],
  } satisfies RuntimesView,
};

/** What `/code-host-sign-in` in check.ts shows: `gh` signed out where a token variable is set, which has the longest command. */
export const CODE_HOST_SIGN_IN_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/admin/code-host": {
    signIn: {
      provider: "github",
      uses: "GITHUB_TOKEN",
      state: "ok",
      account: "octo-owner",
      sessions: "no",
      command: "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login",
      sentence: "Klyro uses GITHUB_TOKEN. Sessions do not get GITHUB_TOKEN, and gh has no sign-in of its own.",
      installHint: null,
    },
  } satisfies CodeHostView,
};

/** Sign-in on, signed out and no passkey yet: the page shows the sign-in screen. */
const signedOut = { signIn: true, passkey: false, signedIn: false, recovery: SIGN_IN_RECOVERY } satisfies IdentityView;

/** All the sign-in screen (`/signin` in check.ts) may ask for while signed out. */
export const SIGN_IN_FIXTURES: Readonly<Record<string, unknown>> = {
  "/api/identity": signedOut,
};

/** The same for the Tailscale page's screen (`/signin-tailscale`), where some device of the owner has a passkey. */
export const TAILSCALE_SIGN_IN_FIXTURES: Readonly<Record<string, unknown>> = {
  "/api/identity": { signIn: true, passkey: true, signedIn: false, recovery: REMOTE_SIGN_IN_RECOVERY } satisfies IdentityView,
};

/** The query of the authorization URL `/authorize` in check.ts opens. */
export const AUTHORIZE_QUERY = "response_type=code&client_id=c1&state=s1";

const loopbackAddress = "http://127.0.0.1:4567/";
/** An unbroken address of 500 characters, the longest Klyro takes, on this device. */
const longAddress = loopbackAddress.padEnd(500, "callback");

/** What the approval page asks for: a new client whose name is 80 characters that the server escapes, and who asks for both scopes. */
export const AUTHORIZE_FIXTURES: Readonly<Record<string, unknown>> = {
  "/api/identity": { signIn: true, passkey: true, signedIn: true, recovery: SIGN_IN_RECOVERY } satisfies IdentityView,
  "POST /api/oauth/request": {
    kind: "mcp",
    client: { id: "c1", name: "\\u200b".repeat(80), registeredAt: "2026-12-14T09:58:00.000Z", redirectUris: [longAddress, "https://app.example/callback"], scopes: [] },
    redirectUri: longAddress,
    redirectHost: "127.0.0.1:4567",
    loopback: true,
    scopes: ["read", "records"],
    needsSignature: true,
  } satisfies OAuthRequestView,
};

/** The same answers as FIXTURES to the page over Tailscale with `remote.full` on, which check.ts opens from an origin that is not loopback. */
export const TAILSCALE_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/decisions": { ...decisions, remote: true, full: true } satisfies DecisionsResponse,
  "/api/admin/remote": { ...remote, full: true } satisfies RemoteView,
  "/api/admin/config": configOnTailscale,
};

/** TAILSCALE_FIXTURES with the longest lines the open session's header can have. */
export const TAILSCALE_LAUNCHED_FIXTURES: Readonly<Record<string, unknown>> = { ...TAILSCALE_FIXTURES, "/api/sessions": launchedSessions };

/** The same answers as FIXTURES to the page over Tailscale with `remote.full` off: Sessions shows the read-only screen, and the open session's header its longest lines. */
export const TAILSCALE_READ_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/sessions": launchedSessions,
  "/api/decisions": { ...decisions, remote: true, full: false } satisfies DecisionsResponse,
};

/** What the shared answers do not show, for the phone's run: a health check whose fix opens a page, a finished job, a finished update and a finding with related links. */
const phoneHealth = {
  ...health,
  checks: [...health.checks, { name: "updates", status: "warn", detail: "2 changes wait on origin/main", fixes: [{ kind: "page", page: "/updates", label: "Open Updates", command: "klyro update" }] }],
} satisfies HealthView;
const phoneJobs = { run: { command: "klyro install", startedAt: EARLIER, lines: [`installed ${LONG_BRANCH}`, "done"] } } satisfies { run?: JobsRun };
const phoneUpdates = {
  ...updates,
  update: { state: "succeeded", startedAt: EARLIER, finishedAt: AT, by: "page", pid: 4242, message: `updated to ${LONG_BRANCH}` },
} satisfies UpdatesView;
const phoneImprove = {
  ...improve,
  findings: improve.findings.map((f, i) => (i === 0 ? { ...f, related: [shippedTrack, { kind: "ticket", label: LONG_REF, href: LONG_URL }] } : f)),
} satisfies ImproveView;

/** The devices signed in to either page: one whose label is long, and this phone. The approved clients: one whose name and address are long, and the app twice, once with a signing key whose label is long and once without a key. A key without a client is there too. */
const phoneDevices = {
  devices: [
    { id: "d1", kind: "local-browser", label: LONG_TITLE, enrolledAt: EARLIER, lastSeenAt: EARLIER, sessions: 0, current: false, keyKind: { algorithm: "ES256", quantumSafe: false } },
    { id: "d2", kind: "remote-browser", label: "Phone", enrolledAt: EARLIER, lastSeenAt: AT, sessions: 1, current: true, keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } },
  ],
  clients: [
    { id: "0b9f7c1e-1111-4222-8333-444455556666", name: LONG_TITLE, kind: "mcp", page: "localhost", redirectUris: [`https://client.example.com/${TOKEN}/callback`, "http://127.0.0.1:4567/callback"], scopes: ["read", "records"], approvedAt: EARLIER, lastSeenAt: AT },
    { id: "1c8e6d2f-1111-4222-8333-444455556666", kind: "app", page: "tailscale", redirectUris: ["sh.klyro.app:/oauth/callback"], scopes: ["read"], approvedAt: EARLIER },
    { id: "2d7f5e3a-1111-4222-8333-444455556666", name: "Klyro", kind: "app", page: "tailscale", redirectUris: ["sh.klyro.app:/oauth/callback"], scopes: ["read"], approvedAt: EARLIER },
  ],
  keys: [
    { id: "2a97f4cd".repeat(8), client: "1c8e6d2f-1111-4222-8333-444455556666", label: "p".repeat(80), registeredAt: EARLIER, keyKind: { algorithm: "ES256", quantumSafe: false } },
    { id: "be3d2b71".repeat(8), client: "3e6a4f4b-1111-4222-8333-444455556666", label: "Old phone", registeredAt: EARLIER, keyKind: { algorithm: "ES256", quantumSafe: false } },
  ],
} satisfies DevicesView;

/** The localhost page's answers to a browser that is signed in, so that Access lists the devices, the clients and their keys (`/settings/access-signed-in` in check.ts). */
export const SIGNED_IN_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/identity": { signIn: true, passkey: true, signedIn: true, recovery: SIGN_IN_RECOVERY } satisfies IdentityView,
  "/api/admin/devices": phoneDevices,
};

/** The localhost page's answers while the Mac has no passkey, and remote access is on with a route that is not in place (`/settings/access-no-passkey` in check.ts). */
export const NO_PASSKEY_FIXTURES: Readonly<Record<string, unknown>> = {
  ...FIXTURES,
  "/api/identity": { ...identity, passkey: false } satisfies IdentityView,
  "/api/admin/config": { ...config, passkey: false } satisfies ConfigView,
  "/api/admin/remote": { ...remote, route: { ok: false, detail: `tailscale serve has no route to the listener at https://${TOKEN}.tail0000.ts.net` }, passkey: { registered: false } } satisfies RemoteView,
};

/** The decision with no signature that `/phone` alone has: over Tailscale only such a one offers Withdraw. */
export const UNSIGNED_DECISION = "track-147-check-name";
const unsignedOpen = {
  ...longOpen,
  needsSignature: false,
  signOnPage: false,
  decision: { ...longOpen.decision, posted: { ...longOpen.decision.posted, id: UNSIGNED_DECISION, question: "Name the new check?", important: false } },
} as const;

/** The item about a browser that was added, which offers "It was me". */
export const NEW_DEVICE = "Did you sign in on a new browser?";
/** The item that a release is due, which offers "Not now". */
export const RELEASE_DUE = "Time to cut a release?";
/** The item about a misused secret, which offers "Settle". Its session's name is as long as a real one, and stands in the dialog's title. */
export const MISUSED_SECRET = "Did klyro-worker-klyro-sh-klyro-1118-f90d88 misuse a secret?";
const phoneNow = {
  ...now,
  needsYou: [
    ...now.needsYou,
    {
      id: "device:d2",
      kind: "access",
      label: "New device",
      title: NEW_DEVICE,
      text: "A browser was added on the Tailscale page (device d2). If it was not you, revoke it in Settings > Access.",
      since: AT,
      link: "/settings?section=access",
      actions: [{ id: "settle-notice", label: "It was me", notice: "device:d2" }],
      related: [],
    },
    {
      id: "release:klyro-sh/klyro",
      kind: "release",
      label: "Release",
      title: RELEASE_DUE,
      text: "A security fix is in no release yet: pull request #1071, pull request #1068, commit 0a1b2c3, pull request #1060, pull request #1052 and 2 more. 41 changes wait for a release. The steps are in docs/releasing.md.",
      since: AT,
      link: "/system?tab=updates",
      actions: [{ id: "release-not-now", label: "Not now", commit: "0a1b2c3".padEnd(40, "0") }],
      related: [],
      release: {
        version: "1.3.0",
        sentences: [
          "package.json on main has version 1.3.0 already.",
          "The commit to tag is 0a1b2c3.",
          "2 later changes are not in it.",
          "They add a security fix.",
          "Run the commands in a clone of your own, not in the one Klyro runs from.",
          "Use the path of your own public key in place of $HOME/.ssh/release.pub.",
          "Only your key can sign, so Klyro cannot run them.",
          "Do not push the tag when a check differs from what docs/releasing.md says.",
        ],
        commands: [
          { title: "Get main", command: "git fetch origin main" },
          { title: "Sign the tag", command: `git -c gpg.format=ssh -c user.signingkey="$HOME/.ssh/release.pub" \\\n  tag -s v1.3.0 -m 'Klyro v1.3.0' ${"0a1b2c3".padEnd(40, "0")}` },
          {
            title: "Check the tag",
            command: [
              'signers="$(mktemp)"',
              'git show v1.2.9:.github/allowed_signers > "$signers"',
              'git -c gpg.ssh.allowedSignersFile="$signers" verify-tag v1.3.0',
              "git cat-file tag v1.3.0 | head -4",
              "git merge-base --is-ancestor v1.3.0 origin/main && echo 'on main'",
              "git merge-base --is-ancestor v1.2.9 v1.3.0 && echo 'follows v1.2.9'",
              'rm "$signers"',
            ].join("\n"),
          },
          { title: "Push that one tag", command: "git push origin refs/tags/v1.3.0" },
        ],
        sinceRelease: true,
        // Every entry is as long as one can be, half of them without a place to break.
        entries: Array.from({ length: 20 }, (_, i) => ({
          type: (["fix", "feature", "change"] as const)[i % 3] ?? "fix",
          security: i < 7,
          by: i % 2 === 0 ? `#${1071 - i}` : "0a1b2c3",
          text: (i % 2 === 0 ? "The page shows more of it. ".repeat(8) : "x".repeat(200)).slice(0, 199).padEnd(200, "…"),
        })),
        more: 21,
      },
    },
    {
      id: "misuse:klyro-worker-klyro-sh-klyro-1118-f90d88",
      kind: "session",
      label: "Secret misuse",
      title: MISUSED_SECRET,
      text: "Klyro's egress proxy stopped 3 requests, the last one 5 min ago, for a secret's placeholder where it may not stand: openai for a host that is not the secret's, or after the owner removed the secret, 3 times, first to the host a-long-name-a-worker-chose.under-a-wildcard.example.com. Later requests may have gone to other hosts.",
      since: AT,
      command: "klyro secret misuse",
      actions: [{ id: "settle-misuse", label: "Settle", session: "klyro-worker-klyro-sh-klyro-1118-f90d88", seen: `${AT} 1` }],
      related: [],
    },
  ],
} satisfies NowView;

/** What a dialog's preview shows, and a session's last lines: lines wider than a phone. phone.ts allows each only with the body that changes nothing. */
const runnerPeek = {
  command: "klyro runner --peek",
  text: "What the runner would claim now; nothing changed.",
  lines: [`would claim ${LONG_REF}: ${LONG_TITLE}`, `would start its worker on ${LONG_BRANCH}`],
} satisfies CommandResult;
const clerkDryRun = {
  command: "klyro clerk --dry-run",
  text: "What the clerk would do now; nothing changed.",
  lines: [`would merge ${LONG_REPO}#4243`, `would move ${LONG_REF} to done`],
} satisfies CommandResult;
const peeked = { command: `klyro session peek ${OPEN_SESSION} --lines 40`, text: `The last 40 lines of ${OPEN_SESSION}.`, screen: sessionScreen.screen } satisfies CommandResult;

/** The Tailscale page's answers to a signed-in browser with the Inbox's own decisions and one that needs no signature, a new device to confirm, and the previews of the actions' dialogs, for the run through the portal on a phone (`/phone` in check.ts). */
export const PHONE_FIXTURES: Readonly<Record<string, unknown>> = {
  ...TAILSCALE_LAUNCHED_FIXTURES,
  "/api/identity": { signIn: true, passkey: true, signedIn: true, recovery: REMOTE_SIGN_IN_RECOVERY } satisfies IdentityView,
  "/api/admin/devices": phoneDevices,
  "/api/now": phoneNow,
  "/api/decisions": { ...inboxDecisions, decisions: [...inboxDecisions.decisions, unsignedOpen], remote: true, full: true } satisfies DecisionsResponse,
  "/api/health": phoneHealth,
  "/api/health/jobs": phoneJobs,
  "/api/updates": phoneUpdates,
  "/api/improve": phoneImprove,
  "POST /api/jobs/runner": runnerPeek,
  "POST /api/jobs/clerk": clerkDryRun,
  "POST /api/sessions/peek": peeked,
};
