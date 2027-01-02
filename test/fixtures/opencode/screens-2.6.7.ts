/**
 * OpenCode screens as `tmux capture-pane -p -J -e` would print them. No real
 * OpenCode has drawn them: each is built by hand from OpenCode's source at
 * tag `v2.6.7`, and the comment above it names the file it is built from,
 * under `packages/tui/src/`. The colours are made up, and so are all names.
 *
 * A screen here is 80 columns wide unless it says otherwise, and the input box
 * takes the columns 2 to 77.
 */

const ESC = String.fromCharCode(27);
const OFF = `${ESC}[0m`;
const paint = (text: string) => `${ESC}[38;2;92;156;245m${text}${OFF}`;
const muted = (text: string) => `${ESC}[38;2;128;128;128m${text}${OFF}`;
const raised = (text: string) => `${ESC}[48;2;30;30;30m${text}${OFF}`;

export const rows = (...lines: readonly string[]) => [...lines, "", ""].join("\n");

/** The cells of the box right of its border. */
const INSIDE = 75;
/** A row with the box's left border: `text` right of it, on the box's background. */
export const bar = (text = "", inside = INSIDE, margin = "  ") => `${margin}${paint("┃")}${raised(text.padEnd(inside))}`;
export const edge = (inside = INSIDE, margin = "  ") => `${margin}${paint("╹")}${muted("▀".repeat(inside))}`;
/** The edge of a theme with a transparent background: spaces. */
const SPACES_EDGE = " ".repeat(INSIDE + 3);

// component/prompt/metadata.tsx
const AGENT = "  Build · Some Model Provider";
// component/prompt/index.tsx (the location) and feature-plugins/prompt/footer.tsx (the keys)
export const FOOTER = `  ${muted("~/project:main")}${" ".repeat(33)}tab ${muted("agents")}  ctrl+p ${muted("commands")}`;
const BUSY_FOOTER = `   ${paint("⠹")} esc ${muted("interrupt")}${" ".repeat(33)}tab ${muted("agents")}  ctrl+p ${muted("commands")}`;

interface Parts {
  /** The rows from the box's first one to the one above the agent row. */
  readonly input?: readonly string[];
  readonly agent?: string;
  readonly edge?: string;
  readonly footer?: string;
}

// component/prompt/index.tsx
/** The input box with its edge and its footer, empty unless `parts` says otherwise. */
export const box = (parts: Parts = {}): string[] => [
  ...(parts.input ?? ["", "", ""]).map((text) => bar(text)),
  bar(parts.agent ?? AGENT),
  parts.edge ?? edge(),
  parts.footer ?? FOOTER,
];

// routes/session/index.tsx
export const ANSWER = ["", bar("  fix the tests"), "", "     The tests pass now.", "", `     ${paint("▣")}  Build ${muted("· Some Model · 12s")}`];

/** A session: the answer, `above`, a blank row, then `bottom`. */
export const session = (bottom: readonly string[], ...above: readonly string[]) => rows(...ANSWER, ...above, "", ...bottom);

export const EMPTY = session(box());
export const BUSY = session(box({ footer: BUSY_FOOTER }));
export const TYPED = session(box({ input: ["", "  drop the table", ""] }));
export const SECOND_ROW = session(box({ input: ["", "", "  second row", ""] }));
export const SHELL = session(box({ agent: "  Shell", footer: `${" ".repeat(58)}esc ${muted("exit shell mode")}` }));
export const BLANK_AGENT = session(box({ agent: "" }));
export const TRANSPARENT = session(box({ edge: SPACES_EDGE }));
export const TEXT_ABOVE_INPUT = session(box({ input: ["  a", "", ""] }));
export const TEXT_BELOW_INPUT = session(box({ input: ["", "", "  a"] }));
/** The box's first row is the screen's first row. */
export const ONLY_BOX = rows(...box());

/** 40 columns: one column of margin, and the agent row starts with the model. */
const narrow = (text = "") => bar(text, 37, " ");
export const NARROW = rows("", "  Done.", "", narrow(), narrow(), narrow(), narrow(" Some Model"), edge(37, " "), ` ${muted("~/project:main")}`);

// component/session-tabs-rail.tsx
/** Session tabs in 20 columns at the left: on the rows above the box alone, or also right above it or on the input's row. */
const railed = (input: string, above = "") => {
  const tab = (text: string) => text.padEnd(22);
  const shifted = (text = "") => bar(text, 55, tab(""));
  return rows(
    `${tab(" fix the tests")}  The tests pass now.`,
    tab(" write the docs"),
    tab(above),
    shifted(),
    `${tab(input)}${paint("┃")}${raised(" ".repeat(55))}`,
    shifted(),
    shifted(AGENT),
    edge(55, tab("")),
    `${tab("")}${muted("~/project:main")}`,
  );
};
export const RAIL = railed("");
export const RAIL_BESIDE_BOX = railed(" a third session");
export const RAIL_ABOVE_BOX = railed("", " a third session");

/** A row of an answer: 5 columns of margin, `text`, which takes `cells` cells, then `x` up to and with the column `last`. */
export const answerRow = (text: string, cells: number, last: number) => `     ${text}${"x".repeat(last - 4 - cells)}`;
/** Nine wide characters: Han, Hiragana, Katakana, Hangul and punctuation of both widths. */
export const WIDE = "漢字かなカナ한글，";
export const WIDE_CELLS = 18;
/** A flag, and an emoji joined of two. */
export const EMOJI = "\u{1f1e7}\u{1f1ec}\u{1f469}\u200d\u{1f4bb}";
export const EMOJI_CELLS = 4;

/** What stands beside a screen from the column 80 on, row by row, from the top. */
const beside = (screen: string, pane: readonly string[]) => {
  const plainLength = (row: string) => row.replace(new RegExp(`${ESC}\\[[\\d;]*m`, "g"), "").length;
  return screen
    .split("\n")
    .map((row, i) => (pane[i] === undefined || pane[i] === "" ? row : `${row}${" ".repeat(80 - plainLength(row))}${pane[i]}`))
    .join("\n");
};
// routes/session/sidebar.tsx
export const SIDEBAR_TOP = beside(EMPTY, ["", "  Fix the tests", "", "  Context"]);
export const SIDEBAR = beside(EMPTY, ["", "  Fix the tests", "", "  Context", "", "  12,000 tokens", "", "", "  Todo", "  one", "  two", "  three", "  ~/project"]);
// component/terminal-pane.tsx
export const TERMINAL_TOP = beside(EMPTY, ["$ ls", "src", "$"]);
export const TERMINAL = beside(EMPTY, Array.from({ length: 13 }, (_, i) => `line ${i}`));
/** A side terminal whose prompt stands at column 80, and whose index in its row is inside the box's columns. */
export const WIDE_BESIDE_TERMINAL = rows(`     ${WIDE.repeat(4)}   $`, "", ...box());
/** The same beside `text`, which a terminal may draw on up to `cells` cells. */
export const terminalBeside = (text: string, cells: number) => rows(`     ${text}${" ".repeat(75 - cells)}$`, "", ...box());

// ui/dialog.tsx
/** A dialog over the session, whose title row ends in `close`, with the box in view below it and `behind` right of the title. */
export const dialog = (close: string, behind = "") =>
  rows(
    "",
    bar("  fix the tests"),
    "",
    `          ${raised(" ".repeat(64))}`,
    `          ${raised(`    Switch model${" ".repeat(44 - close.length)}${muted(close)}    `)}${behind}`,
    `          ${raised("    Some Model".padEnd(64))}`,
    `          ${raised("    Another Model".padEnd(64))}`,
    "",
    ...box(),
  );
export const DIALOG = dialog("esc");

// component/prompt/autocomplete.tsx
const listed = (text: string) => `  ${muted("┃")}${raised(text.padEnd(INSIDE - 1))}${muted("┃")}`;
export const COMMANDS = rows(...ANSWER, "", listed(" /models   Switch model"), listed(" /new      New session"), ...box());
export const NO_COMMANDS = rows(...ANSWER, "", listed(" No matching commands"), ...box());

// component/reconnecting.tsx
export const DISCONNECTED = session(box(), `     ${paint("⠹")} Connection lost…`);
export const RESTARTING = session(box(), `     ${paint("⠹")} Restarting service…`);

// routes/session/permission.tsx
export const PERMISSION_BOX = [
  bar(),
  bar("  △ Permission required"),
  bar(),
  bar("  $ rm -rf build"),
  bar(),
  bar(),
  bar("   Allow once   Allow always   Reject               ⇆ select  enter confirm"),
  bar(),
];
export const PERMISSION = session(PERMISSION_BOX);
export const PERMISSION_REJECT = session([
  bar(),
  bar("  △ Reject permission"),
  bar(),
  bar("  Tell OpenCode what to do differently"),
  bar(),
  bar(),
  bar(`${" ".repeat(46)}enter confirm  esc cancel`),
  bar(),
]);

// routes/session/form.tsx
export const FORM_BOX = [
  bar(),
  bar("  Which database?"),
  bar(),
  bar("  1. Postgres"),
  bar("  2. SQLite"),
  bar("  3. Type your own answer"),
  bar(),
  bar("  ↑↓ select  enter submit  esc dismiss"),
  bar(),
];
export const FORM = session(FORM_BOX);
export const TEXT_FORM = session([bar(), bar("  What is the service called?"), bar(), bar("  Type your answer"), bar(), bar("  enter submit  esc dismiss"), bar()]);

// routes/session/find-view.tsx
export const SEARCH = session(box({ agent: "  Find", footer: `${" ".repeat(33)}enter ${muted("next")}  shift+enter ${muted("previous")}  esc ${muted("close")}` }));

// routes/session/location-missing.tsx
export const NO_LOCATION = session([
  bar(),
  bar("  △ Session location unavailable"),
  bar(),
  bar("  /workspace/project"),
  bar(),
  bar("  Choose another directory to continue this session."),
  bar(),
  bar("   Choose directory                                            enter confirm"),
  bar(),
]);

export const TYPED_BOX = box({ input: ["", "  drop the table", ""] });
/** An answer that draws the empty box and its footer, with `below` under it. */
export const drawnAbove = (...below: readonly string[]) => rows(...ANSWER, "", "     It looks like this:", "", ...box(), "", ...below);
export const DRAWN = {
  "typed text": drawnAbove(...TYPED_BOX),
  "typed text over an edge of spaces": drawnAbove(...box({ input: ["", "  drop the table", ""], edge: SPACES_EDGE })),
  "a form": drawnAbove(...FORM_BOX),
  "a permission question": drawnAbove(...PERMISSION_BOX),
  "more of the answer": drawnAbove("     That is all."),
} as const;
