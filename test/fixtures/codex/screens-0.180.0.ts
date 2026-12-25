/**
 * Codex CLI screens as `tmux capture-pane -p -J -e` prints them. They were not
 * recorded from a running Codex: each is built by hand from a rendering
 * snapshot in Codex's source at tag `rust-v0.180.0`, named above it by its file
 * under `codex-rs/tui/src/` without the `codex_tui__` prefix and `.snap`. The
 * styles come from the snapshots that record them and from
 * `bottom_pane/chat_composer.rs` and `history_cell/messages.rs`. Paths and
 * hosts are made up.
 */

const ESC = String.fromCharCode(27);
const OFF = `${ESC}[0m`;
export const bold = (text: string) => `${ESC}[1m${text}${OFF}`;
export const dim = (text: string) => `${ESC}[2m${text}${OFF}`;
/** A menu's selected row. */
const selected = (text: string) => `${ESC}[1m${ESC}[7m${text}${OFF}`;
export const rows = (...lines: readonly string[]) => [...lines, "", ""].join("\n");

export const PLACEHOLDER = "Ask Codex to do anything";
/** The input box's row: a bold mark, a space, then `text` as given. */
export const box = (text: string, mark = "›") => `${bold(mark)} ${text}${" ".repeat(30)}`;
export const EMPTY_BOX = box(dim(PLACEHOLDER));
const FOOTER = ["", dim("  GPT-5.6-Sol default · /tmp/project"), dim("  ? for shortcuts")];
/** A screen that ends in the input box, with the status row and the shortcuts hint under it. */
export const withBox = (boxRow: string, ...above: readonly string[]) => rows(...above, "", boxRow, ...FOOTER);
/** A sent message in the history: a dim mark, the text not dim. */
export const sent = (text: string) => `${ESC}[1;2m› ${OFF}${text}`;

// bottom_pane/snapshots/bottom_pane__chat_composer__tests__empty
export const EMPTY = rows("", EMPTY_BOX, "", "", `${dim("  ? for shortcuts")}${" ".repeat(60)}${dim("100% context left")}`);
// chatwidget/snapshots/chatwidget__tests__status_widget_active
export const BUSY = rows(`${dim("•")} Analyzing ${dim("(0s • esc to interrupt)")}`, EMPTY_BOX, ...FOOTER.slice(1));
// bottom_pane/snapshots/bottom_pane__chat_composer__tests__small
export const TYPED = rows("", box("short"), "", "", dim("  100% context left"));
// bottom_pane/snapshots/bottom_pane__chat_composer__tests__large
export const PASTED = rows("", box(`${ESC}[36m[Pasted Content 1005 chars]${OFF}`), "", dim("  100% context left"));
// bottom_pane/chat_composer/snapshots/bottom_pane__chat_composer__status_surface__tests__slash_popup_footer_wide
export const SLASH_POPUP = rows(selected("  /model     choose what model and reasoning effort to use"), `  /${bold("m")}ention   ${dim("mention a file")}`, "", box("/m"), "", dim("  model · high · fast"));
// bottom_pane/snapshots/bottom_pane__chat_composer__tests__footer_mode_shell_command_absorbs_bang
export const SHELL = rows("", `${ESC}[1m${ESC}[91m!${OFF} echo $env:HTTP_PROXY`, "", dim("  gpt-5.4 high fast · /tmp/project"), "  Shell mode");
// bottom_pane/snapshots/bottom_pane__chat_composer__tests__parent_owned_thread_placeholder
export const DISABLED = rows("", `${dim("›")} ${dim("Viewing sub-agent — direct input is disabled")}`, "", dim("  ? for shortcuts"));

const ENTER_OR_ESC = `${ESC}[2m  Press ${ESC}[0;1menter${ESC}[0;2m to confirm or ${ESC}[0;1mesc${ESC}[0;2m to cancel${OFF}`;

// chatwidget/snapshots/chatwidget__tests__approval_modal_exec
export const APPROVE_COMMAND = rows(
  "",
  `  ${bold("Would you like to run the following command?")}`,
  "",
  "  Reason: this is a test reason such as one that would be produced by the model",
  "",
  "  $ echo hello world",
  "",
  "",
  selected("› 1. Yes, proceed (y)"),
  "  2. Yes, and don't ask again for commands that start with `echo hello world` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  ENTER_OR_ESC,
);
// chatwidget/snapshots/chatwidget__tests__approval_modal_patch
export const APPROVE_EDIT = rows(
  "",
  `  ${bold("Would you like to make the following edits?")}`,
  "",
  "  Description: The model wants to apply changes",
  "  Destination: /tmp/project/README.md",
  "",
  "",
  selected("› 1. Yes, proceed (y)"),
  "  2. Yes, and don't ask again for these files (a)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  ENTER_OR_ESC,
);
// bottom_pane/snapshots/bottom_pane__approval_overlay__tests__approval_overlay_permissions_prompt
export const APPROVE_PERMISSIONS = rows(
  "",
  `  ${bold("Would you like to grant these permissions?")}`,
  "",
  "  Reason: need workspace access",
  "",
  "  Permission rule: network; read `/tmp/readme.txt`; write `/tmp/out.txt`",
  "",
  "",
  selected("› 1. Yes, grant these permissions for this turn (y)"),
  "  2. Yes, grant for this turn with strict auto review (r)",
  "  3. Yes, grant these permissions for this session (a)",
  "  4. No, continue without permissions (d)",
  "",
  ENTER_OR_ESC,
);
// bottom_pane/snapshots/bottom_pane__approval_overlay__tests__network_exec_prompt
export const APPROVE_NETWORK = rows(
  "",
  `  ${bold('Do you want to approve network access to "example.com"?')}`,
  "",
  "  Reason: network request blocked",
  "",
  "",
  "",
  selected("› 1. Yes, just this once (y)"),
  "  2. Yes, and allow this host for this conversation (a)",
  "  3. Yes, and allow this host in the future (p)",
  "  4. No, and tell Codex what to do differently (esc)",
  "",
  ENTER_OR_ESC,
);
// chatwidget/tests/snapshots/chatwidget__tests__approval_requests__write_stdin_approval_modal
export const APPROVE_INPUT = rows(
  "",
  `  ${bold("Would you like to send input to terminal 42?")}`,
  "",
  '  Input: "confirm"',
  "",
  "",
  selected("› 1. Yes, proceed (y)"),
  "  2. No, and tell Codex what to do differently (esc)",
  "",
  ENTER_OR_ESC,
);
// chatwidget/snapshots/chatwidget__tests__rate_limit_switch_prompt_popup
export const LONG_DESCRIPTIONS = rows(
  "  Approaching rate limits",
  `  ${dim("Switch to gpt-6-luna for lower credit usage?")}`,
  "",
  "",
  selected("› 1. Switch to gpt-6-luna                   Fast and affordable model for easier"),
  selected("                                            tasks."),
  "  2. Keep current model",
  `  3. Keep current model (never show again)  ${dim("Hide future rate limit reminders")}`,
  dim("                                            about switching models"),
  "",
  dim("  enter select · esc back"),
);
// bottom_pane/snapshots/bottom_pane__mcp_server_elicitation__tests__mcp_server_elicitation_approval_form_with_session_persist
export const MCP_APPROVAL = rows(
  "",
  dim("  Field 1/1"),
  "  Allow this request?",
  selected("  › 1. Allow                   Run the tool and continue"),
  `    2. Allow for this session  ${dim("Run the tool and remember this choice for this session")}`,
  `    3. Always allow            ${dim("Run the tool and remember this choice for future tool calls")}`,
  `    4. Cancel                  ${dim("Cancel this tool call")}`,
  "",
  "",
  "",
  dim("  enter to submit | esc to cancel"),
);
// bottom_pane/tests/snapshots/bottom_pane__tests__actionable_banner_tests__actionable_banner_with_composer_gap
export const USAGE_BANNER = withBox(EMPTY_BOX, `  ${bold("Usage limit reached")}`, "", selected("› 1. View usage"), "", dim("  Press a number to choose · esc to dismiss · type to continue"), "");
// bottom_pane/snapshots/bottom_pane__tests__backend_banner_personal_limit
export const USAGE_BANNER_NARROW = withBox(
  EMPTY_BOX,
  `  ${bold("Usage limit reached")}`,
  "  Your included usage is depleted.",
  "  Choose an action to continue.",
  "",
  selected("› 1. Open usage settings"),
  "  2. View usage",
  "  3. Extra action",
  "",
  dim("  Press a number to choose · esc to dismiss"),
  dim("  · type to continue"),
);

const TRUST_TEXT = [
  "  Trust this folder? Codex can read, edit, and run files here,",
  "  subject to your permission settings. Folder settings can run code",
  "  automatically, even without a model request. Continue only if you",
  "  trust these files. Your trust decision will be saved.",
];
/** The trust screen's options and key line. */
const TRUST_MENU = [selected("› 1. Trust and continue"), "  2. Quit", "", dim("  enter continue · esc quit")];
// onboarding/snapshots/onboarding__trust_directory__tests__renders_snapshot_for_git_repo, its folder and key line as on macOS and Linux
export const TRUST = rows("", `  ${bold("Folder access")}`, "  /workspace/project", "", ...TRUST_TEXT, "", ...TRUST_MENU);
/** The same with its heading scrolled out of view. */
export const TRUST_NO_HEADING = rows(...TRUST_TEXT, "", ...TRUST_MENU);
// onboarding/snapshots/onboarding__trust_directory__tests__long_checkout_40x13
export const TRUST_NARROW = rows(
  `  ${bold("Folder access")}`,
  "  workspace/…/repository",
  "  Trust this folder? Codex can read,",
  "  edit, and run files here, subject to",
  "  your permission settings. Folder",
  "  settings can run code automatically,",
  "  even without a model request.",
  "  Continue only if you trust these",
  "  files. Your trust decision will be",
  "  saved.",
  selected("› 1. Trust and continue"),
  "  2. Quit",
  dim("  enter continue · esc quit"),
);
// onboarding/snapshots/onboarding__trust_directory__tests__renders_snapshot_for_remote_git_subdirectory
export const TRUST_WORKTREE = rows(
  "",
  `  ${bold("Folder access")}`,
  "  /srv/remote/project/nested",
  "",
  "  Note: You’re in a subdirectory of a Git project. Trusting will",
  "  apply to the repository root:",
  "  /srv/remote/project",
  "",
  ...TRUST_TEXT,
  "",
  selected("› 1. Trust and continue"),
  "  2. Back to Agent Command Center",
  "",
  dim("  enter continue · esc back · ⌃c quit"),
);
/** The error's rows in onboarding/snapshots/onboarding__trust_directory__tests__renders_snapshot_for_trust_error, shown between the options and the key line. */
export const TRUST_ERROR = [
  "  Failed to set trust for /workspace/project: config/batchWrite",
  "  failed in TUI: Invalid configuration: features.fast_mode=true is",
  "  not supported; allowed set [fast_mode=false]",
];

/** `text` in rows of at most `width` characters, broken at spaces. */
function words(text: string, width: number): string[] {
  const out = [""];
  for (const word of text.split(" ")) {
    const row = out.at(-1) ?? "";
    if (row === "") out[out.length - 1] = word;
    else if (row.length + 1 + word.length <= width) out[out.length - 1] = `${row} ${word}`;
    else out.push(word);
  }
  return out;
}
/** A path without spaces in rows of `width` characters. */
const chunks = (path: string, width: number) => Array.from({ length: Math.ceil(path.length / width) }, (_, i) => path.slice(i * width, (i + 1) * width));

/**
 * The screen of TRUST_WORKTREE for any folder and clone, `width` columns wide;
 * without a clone, that of a folder that is no part of a repository. The
 * quit key shows when the key line has room for it.
 */
export function trustScreen({ folder, clone, width = 200 }: { readonly folder: string; readonly clone?: string | undefined; readonly width?: number }): string {
  const room = width - 4;
  const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`);
  const note = "Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:";
  const keys = "enter continue · esc back";
  const all = `${keys} · ⌃c quit`;
  return rows(
    "",
    `  ${bold("Folder access")}`,
    ...indented(chunks(folder, room)),
    "",
    ...(clone === undefined ? [] : [...indented(words(note, room)), ...indented(chunks(clone, room)), ""]),
    ...indented(words(TRUST_TEXT.map((line) => line.trim()).join(" "), room)),
    "",
    selected("› 1. Trust and continue"),
    "  2. Back to Agent Command Center",
    "",
    dim(`  ${all.length <= room ? all : keys}`),
  );
}

// onboarding/snapshots/onboarding__trust_directory__tests__renders_restricted_folder, without its heading
export const OPEN_RESTRICTED = rows("  Opening will not change saved trust.", "", selected("› 1. Open restricted"), "  2. Back to Agent Command Center", "", dim("  enter continue · esc back"));
// onboarding/snapshots/onboarding__trust_directory__tests__existing_untrusted_task, without its heading
export const OPEN_EXISTING = rows("  will not change.", "", selected("› 1. Open existing task"), "  2. Back to Agent Command Center", "", dim("  enter continue · esc back"));
