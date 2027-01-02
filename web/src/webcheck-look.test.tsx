// @vitest-environment happy-dom
// The in-page functions of ./zuke webcheck that check the look (web/e2e/page-checks.ts), over a page built here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardButtonText, boardCards, boardColumns, boardHeadSpace, boardInside, boardPanelTop, boardStages, boardTools, closedFieldProblems, controlHeights, controlHeightToken, dialogProblems, FILLED, findingButtons, fontMissing, HELD, listDetailState, lowTargets, navigationProblems, openListProblems, openRow, overlap, rowUnderHeading, saveBarProblems, sessionHeadings, sessionHeadLine, smallFieldText, stuckHeading, stuckSideways, tabBoxes, tabProblems, textLinkUnderline, trackBlocks, trackToolsLine, viewWidth, type ViewWidth } from "../e2e/page-checks";

const ownVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility");
const ownFonts = Object.getOwnPropertyDescriptor(document, "fonts");

afterEach(() => {
  vi.restoreAllMocks();
  // withFaces puts its own document.fonts in place.
  if (ownFonts) Object.defineProperty(document, "fonts", ownFonts);
  else Reflect.deleteProperty(document, "fonts");
  // allVisible puts its own in place.
  if (ownVisibility) Object.defineProperty(Element.prototype, "checkVisibility", ownVisibility);
  else Reflect.deleteProperty(Element.prototype, "checkVisibility");
  document.body.innerHTML = "";
  document.body.removeAttribute("style");
});

/** Gives each element the box its data-box names, "left,top,width,height"; happy-dom lays nothing out. */
function layOut(html: string): void {
  document.body.innerHTML = html;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [x = 0, y = 0, w = 0, h = 0] = (this.getAttribute("data-box") ?? "0,0,0,0").split(",").map(Number);
    return new DOMRect(x, y, w, h);
  });
}

/** happy-dom lays nothing out: here all shows but what a closed `details` holds. */
function allVisible(): void {
  Element.prototype.checkVisibility = function (this: Element) {
    return this.closest("details:not([open]) > :not(summary)") === null;
  };
}

describe("openListProblems", () => {
  const page = ({ list = "20,54,200,80", height = 44, open = true, mark = 0 } = {}) =>
    layOut(
      `<button class="k-select" aria-expanded="${open}" data-box="20,10,200,40"></button><ul class="k-select-list" data-box="${list}">${["a", "b"].map((v, i) => `<li aria-selected="${i === 0}" data-box="0,0,190,${height}"><span class="k-select-check">${i === mark ? '<svg data-box="0,0,12,10"></svg>' : ""}</span>${v}</li>`).join("")}</ul>`,
    );
  const details = (above = false) => openListProblems({ field: ".k-select", above, least: 44 }).map((p) => p.detail);

  it("finds nothing wrong with a list under its field, or above it where it must be", () => {
    page();
    expect(details()).toEqual([]);
    page({ list: "20,-0,200,8" });
    expect(details(true)).toEqual([]);
  });

  it.each([
    ["outside the window", { list: "20,54,200,8000" }],
    ["less than its field", { list: "20,54,150,80" }],
    ["covers its field", { list: "20,40,200,80" }],
    ["has no mark", { mark: 1 }],
    ["has no mark", { mark: 9 }],
    ["under 44px", { height: 30 }],
    ["not open", { open: false }],
  ])("says that it is %s", (what, wrong) => {
    page(wrong);
    expect(details().join()).toContain(what);
  });

  it("says that it is not above its field, and that the field is missing", () => {
    page();
    expect(details(true).join()).toContain("not above its field");
    layOut("<main></main>");
    expect(details()).toEqual(["missing"]);
  });
});

describe("closedFieldProblems", () => {
  const page = (text = "8,0,176,20", arrow = "192,0,20,8") =>
    layOut(`<button class="k-select" data-box="0,0,220,40"><span class="k-select-text" data-box="${text}">All</span><svg class="k-select-arrow" data-box="${arrow}"></svg></button>`);
  const details = (cut = false) => closedFieldProblems(cut).map((p) => p.detail);

  it("wants the same space at both edges, and the text's end before the arrow", () => {
    page();
    expect(details()).toEqual([]);
    page("8,0,176,20", "198,0,20,8");
    expect(details().join()).toContain("its arrow 2px from the right one");
    page("8,0,184,20");
    expect(details().join()).toContain("ends 0px before the arrow");
  });

  it("wants a dropdown, one with a long label where asked, and that label cut", () => {
    page();
    expect(details(true)).toEqual(["no label is too long for its field"]);
    Object.defineProperty(document.querySelector(".k-select-text"), "scrollWidth", { value: 400 });
    expect(details(true)).toEqual(["its long text is not cut with an ellipsis"]);
    layOut("<main></main>");
    expect(details()).toEqual(["none shows"]);
  });
});

describe("lowTargets", () => {
  const LOW = 'data-box="0,0,50,20"';
  const HIGH = 'data-box="0,0,50,48"';
  const ids = () => lowTargets(44).map((p) => p.selector);

  it("names what is too low, a disabled control and a link beside a date among them", () => {
    allVisible();
    layOut(
      `<main><button id="a" disabled ${LOW}>a</button><ul><li><a id="b" href="/x" ${LOW}>b</a></li></ul><div><a id="c" href="/x" ${LOW}>c</a> · 3 Dec</div><span id="d" role="tab" ${LOW}>d</span><button id="e" ${HIGH}>e</button></main>`,
    );
    expect(ids()).toEqual(["#a", "#b", "#c", "#d"]);
  });

  it("measures a checkbox by its label", () => {
    allVisible();
    layOut(`<main><label ${LOW}><input id="a" type="checkbox" ${LOW}>a</label><label ${HIGH}><input id="b" type="checkbox" ${LOW}>b</label><input id="c" type="radio" ${LOW}></main>`);
    expect(ids()).toEqual(["#a", "#c"]);
  });

  it("leaves out a link in a sentence, but not one that is all of its paragraph", () => {
    allVisible();
    // happy-dom gives a link no display of its own.
    const link = (id: string) => `<a id="${id}" href="/x" style="display: inline" ${LOW}>${id}</a>`;
    layOut(`<main><p>See ${link("a")}.</p><p>See <strong style="display: inline">${link("b")}</strong>.</p><p>${link("c")}</p><ul><li>See ${link("d")}.</li></ul></main>`);
    expect(ids()).toEqual(["#c", "#d"]);
  });

  it("leaves out what does not show and what xterm draws, and names a page with nothing to tap", () => {
    allVisible();
    layOut(`<main><details><summary ${HIGH}>s</summary><button ${LOW}>a</button></details><div class="terminal-screen"><textarea ${LOW}></textarea></div><div inert><button ${LOW}>b</button></div></main>`);
    expect(ids()).toEqual([]);
    layOut(`<nav><button ${HIGH}>a</button></nav><main><p>Empty</p></main>`);
    expect(lowTargets(44)).toEqual([{ selector: "main", detail: "shows nothing to tap" }]);
  });
});

describe("smallFieldText", () => {
  it("names a field with small text, and no checkbox", () => {
    allVisible();
    const box = 'data-box="0,0,50,48"';
    layOut(
      `<input id="a" style="font-size: 14px" ${box}><button class="k-input k-select" id="b" style="font-size: 14px" ${box}></button><textarea id="c" style="font-size: 16px" ${box}></textarea><input type="checkbox" style="font-size: 14px" ${box}>`,
    );
    expect(smallFieldText(16).map((p) => p.selector)).toEqual(["#a", "#b"]);
  });
});

describe("controlHeights", () => {
  it("names each kind of control, and leaves out what has no height of its own", () => {
    const box = 'data-box="0,0,50,20"';
    layOut(
      [
        `<button ${box}>a</button><button class="k-button" ${box}>b</button>`,
        `<button class="k-button k-button-sm" ${box}>c</button><button class="k-button k-button-sm" ${box}>d</button>`,
        `<button class="k-icon-button" ${box}>e</button><button class="k-icon-button k-icon-button-sm" ${box}>f</button>`,
        `<input type="checkbox" class="k-toggle" ${box}><input type="checkbox" ${box}><input type="radio" class="k-checkbox" ${box}>`,
        `<input ${box}><input type="number" ${box}><input type="time" ${box}><button class="k-input k-select" ${box}></button>`,
        `<input type="range" ${box}><input type="file" ${box}><textarea ${box}></textarea><button class="k-tab" ${box}>g</button><button class="k-menu-item" ${box}>h</button>`,
        "<button>not laid out</button>",
      ].join(""),
    );
    const found = controlHeights();
    expect(found.map((c) => c.kind)).toEqual(
      ["button", "button", "small-button", "small-button", "icon-button", "icon-button-sm", "toggle", "checkbox", "radio", "field", "field", "field", "field"],
    );
    expect(found[1]).toEqual({ kind: "button", selector: 'button.k-button "b"', height: 20 });
  });

  it("finds a link row as its own kind, and a small text button as a button", () => {
    const box = 'data-box="0,0,50,20"';
    layOut(
      [
        `<a class="k-link-row" href="/board" ${box}>Now</a><a href="/board" ${box}>a plain link</a><div class="k-link-unsafe" ${box}>PR</div>`,
        `<button class="k-button k-button-text k-button-sm" ${box}>b</button><button class="k-button k-button-text-danger k-button-sm" ${box}>c</button>`,
      ].join(""),
    );
    const found = controlHeights();
    expect(found.map((c) => c.kind)).toEqual(["link-row", "button", "button"]);
    expect(found[0]).toEqual({ kind: "link-row", selector: 'a.k-link-row "Now"', height: 20 });
  });

  it.each([
    [720, ["button", "small-button"]],
    [721, ["small-button", "small-button"]],
  ])("at %ipx measures the button of a setting's list, and of another list, as %j", (width, kinds) => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
    const list = '<ul><li class="k-list-item"><button class="k-button k-button-sm" data-box="0,0,50,20">Remove</button></li></ul>';
    layOut(`<div class="setting-row">${list}</div>${list}`);
    expect(controlHeights().map((c) => c.kind)).toEqual(kinds);
  });
});

describe("controlHeightToken", () => {
  it("answers the page's --control-height, and nothing when no stylesheet sets it", () => {
    expect(controlHeightToken()).toBe("");
    document.documentElement.style.setProperty("--control-height", " 46px ");
    try {
      expect(controlHeightToken()).toBe("46px");
    } finally {
      document.documentElement.removeAttribute("style");
    }
  });
});

describe("tabProblems", () => {
  const TOKENS = { "--accent": "#151515", "--accent-text": "#ffffff", "--accent-soft": "#fff1bd", "--text": "#222222", "--muted": "#5b5b5b" };
  const REST = "background-color: transparent; color: #5b5b5b";
  const HOVER = "background-color: #fff1bd; color: #222222";
  const FILLED = "background-color: #151515; color: #ffffff";
  const RING = "outline: 2px solid #151515; outline-offset: 2px";
  interface TabSpec {
    readonly box: string;
    readonly style?: string;
    readonly selected?: boolean;
  }
  const tab = ({ box, style = REST, selected = false }: TabSpec, i: number) =>
    `<button id="t${i}" role="tab" aria-selected="${selected}" style="border: none; ${style}" data-box="${box}">t${i}</button>`;
  /** A tablist whose line, 1px high, ends at `bottom`, inside a box with the class `demo`. */
  const page = (tabs: readonly TabSpec[], bottom = 37, demo = "") =>
    layOut(`<div class="${demo}"><div role="tablist" aria-label="L" style="border-bottom: 1px solid #000000" data-box="0,0,360,${bottom}">${tabs.map(tab).join("")}</div></div>`);
  const found = (states: readonly string[] = []) => tabProblems(states).map((p) => `${p.selector} ${p.detail.split(":")[0]}`);
  const chosen: TabSpec = { box: "0,0,80,30", style: FILLED, selected: true };
  const other: TabSpec = { box: "86,0,80,30" };

  beforeEach(() => {
    for (const [name, value] of Object.entries(TOKENS)) document.documentElement.style.setProperty(name, value);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(360);
  });
  afterEach(() => document.documentElement.removeAttribute("style"));

  it("passes a filled tab beside a plain one, in one row or in two, and leaves the page as it was", () => {
    page([chosen, other]);
    const before = document.body.innerHTML;
    expect(tabProblems()).toEqual([]);
    expect(document.body.innerHTML).toBe(before);
    page([chosen, { box: "0,36,80,30" }], 73);
    expect(tabProblems()).toEqual([]);
  });

  it("names a selected tab with no fill, a plain one with a fill, and a border on any side", () => {
    page([{ ...chosen, style: REST }, { ...other, style: FILLED }]);
    expect(found()).toEqual(["#t0 selected", "#t1 rest"]);
    for (const side of ["top", "right", "bottom", "left"]) {
      page([{ ...chosen, style: `${FILLED}; border-${side}: 2px solid #151515` }, other]);
      expect(found(), side).toEqual(["#t0 border"]);
    }
  });

  it("wants the soft fill in the hover demo, but not on the selected tab", () => {
    page([chosen, { ...other, style: HOVER }], 37, "k-demo-hover");
    expect(tabProblems([".k-demo-hover *"])).toEqual([]);
    page([{ ...chosen, style: HOVER }, other], 37, "k-demo-hover");
    expect(found()).toEqual(["#t0 selected", "#t1 hover"]);
  });

  it("wants the outline on every tab in the focus demo", () => {
    page([{ ...chosen, style: `${FILLED}; ${RING}` }, { ...other, style: `${REST}; ${RING}` }], 37, "k-demo-focus");
    expect(tabProblems([".k-demo-focus *"])).toEqual([]);
    page([{ ...chosen, style: `${FILLED}; ${RING}` }, { ...other, style: `${REST}; ${RING}; outline-offset: -2px` }], 37, "k-demo-focus");
    expect(found()).toEqual(["#t1 focus"]);
  });

  it("names a page with no tabs, one tab, none selected, no token, and a state no tab is in", () => {
    layOut("");
    expect(found()).toEqual(['[role="tablist"] count']);
    page([chosen]);
    expect(found()).toEqual(['tablist "L" count']);
    page([{ ...chosen, style: REST, selected: false }, other]);
    expect(found([".k-demo-hover *"])).toEqual([".k-demo-hover * state", 'tablist "L" count']);
    document.documentElement.style.removeProperty("--accent-soft");
    page([chosen, other]);
    expect(found()).toEqual([":root token"]);
  });

  it("names a tab past the page's edge, two that cross, rows too close and a line too close", () => {
    page([chosen, { box: "290,0,80,30" }]);
    expect(found()).toEqual(["#t1 inside"]);
    page([chosen, { box: "70,0,80,30" }]);
    expect(found()).toEqual(["#t0 crossing"]);
    page([chosen, { box: "0,35,80,30" }], 72);
    expect(found()).toEqual(["#t0 rows"]);
    page([chosen, other], 36);
    expect(found()).toEqual(['tablist "L" line']);
  });

  it("reads where each tab stands", () => {
    page([chosen, other]);
    expect(tabBoxes()).toEqual([
      { name: "t0", left: 0, top: 0, width: 80 },
      { name: "t1", left: 86, top: 0, width: 80 },
    ]);
  });
});

describe("fontMissing", () => {
  const withFaces = (...faces: Array<{ family: string; status: string }>) => Object.defineProperty(document, "fonts", { value: new Set(faces), configurable: true });

  it("passes a page set in Archivo whose face has loaded", () => {
    withFaces({ family: '"Archivo"', status: "loaded" });
    document.body.style.fontFamily = "Archivo, sans-serif";
    expect(fontMissing()).toEqual([]);
  });

  it("names a face that did not load, and a page set in another font", () => {
    withFaces({ family: "Archivo", status: "error" });
    document.body.style.fontFamily = "Arial, Archivo";
    expect(fontMissing().map((p) => p.selector)).toEqual(["body", "document.fonts"]);
  });
});

describe("textLinkUnderline", () => {
  const page = (style: string) => `<p class="inbox-need-head">PR <a href="https://github.com/o/r/pull/1" style="${style}">r#1</a> waits</p>`;

  it("passes an underlined link and names one without, or a missing one", () => {
    layOut(page("text-decoration-line: underline"));
    expect(textLinkUnderline()).toEqual([]);
    layOut(page("text-decoration-line: none"));
    expect(textLinkUnderline().map((p) => p.detail)).toEqual(["text-decoration-line is none"]);
    layOut("");
    expect(textLinkUnderline()).toHaveLength(1);
  });
});

describe("the Board's checks", () => {
  const TOKENS = { "--panel": "rgb(1, 1, 1)", "--line": "rgb(2, 2, 2)", "--bg": "rgb(3, 3, 3)", "--accent-soft": "rgb(4, 4, 4)", "--warn-edge": "rgb(5, 5, 5)", "--radius": "12px", "--space-7": "20px" };
  beforeEach(() => {
    for (const [name, value] of Object.entries(TOKENS)) document.documentElement.style.setProperty(name, value);
  });
  afterEach(() => document.documentElement.removeAttribute("style"));
  const tools = boardTools();

  const LINE = "1px solid rgb(2, 2, 2)";
  const BLOCK = `background-color: rgb(1, 1, 1); border: ${LINE}; border-radius: 12px; padding: 16px`;
  const BESIDE = ["17,17,100,90", "140,17,100,50", "250,17,100,50", "360,17,100,50", "470,17,100,50"];
  interface Track {
    readonly name?: string;
    readonly style?: string;
    readonly box?: string;
    readonly boxes?: readonly string[];
    readonly nameSize?: string;
    readonly trackStyle?: string;
    readonly stages?: string;
    readonly heading?: string;
    readonly inside?: string;
  }
  const track = ({ name = "Portal", style = BLOCK, box = "0,0,600,124", boxes = BESIDE, nameSize = "20px", trackStyle = "", stages = `border-left: ${LINE}; padding-left: 12px`, heading = 'data-box="140,17,90,20" style="font-size: 14px"', inside = "" }: Track = {}) => {
    const [part = "", ...rest] = boxes;
    return `<article class="now-board" style="${style}" data-box="${box}">
      <header class="now-track" style="${trackStyle}" data-box="${part}"><h2><a style="font-size: ${nameSize}">${name}</a></h2><p style="font-size: 14px">no manager running</p></header>
      ${rest.length === 0 ? "" : `<div class="now-stages" style="${stages}" data-box="130,17,453,90">${rest.map((b) => `<section class="now-stage" data-box="${b}"><h3 ${heading}>Building</h3>${inside}</section>`).join("")}</div>`}
    </article>`;
  };
  const list = (tracks: readonly string[], box = "0,0,600,268") => layOut(`<div class="now-tracks" data-box="${box}">${tracks.join("")}</div>`);
  const second = "0,144,600,124";
  const lines = (problems: ReturnType<typeof boardColumns>) => problems.map((p) => `${p.selector} ${p.detail}`);

  it("boardColumns passes five columns side by side in every track that has stages, and names the one that fails", () => {
    list([track({ boxes: BESIDE.slice(0, 1) }), track()]);
    expect(boardColumns(tools)).toEqual([]);
    for (const [boxes, detail] of [
      [[...BESIDE.slice(0, 4), "140,80,100,50"], "columns: not side by side"],
      [[...BESIDE.slice(0, 4), "400,17,100,50"], "columns: not side by side"],
      [BESIDE.slice(0, 4), "columns: 4, not 5"],
    ] as const) {
      list([track(), track({ name: "Calm", boxes })]);
      expect(lines(boardColumns(tools))).toEqual([`.now-board "Calm" ${detail}`]);
    }
    list([track({ boxes: BESIDE.slice(0, 1) })]);
    expect(lines(boardColumns(tools))).toEqual([".now-board columns: no track has stages"]);
  });

  it("trackBlocks passes two blocks alike, and names a missing one, a wrong look, a wrong space and a small name", () => {
    const board = (count: number) => trackBlocks({ tools, block: ".now-board", name: "h2 a", count });
    list([track(), track({ box: second })]);
    expect(board(2)).toEqual([]);
    expect(lines(board(5))).toEqual([".now-board 2 tracks, not 5"]);
    const broken = (first: Track, wrap?: string) => {
      list([track(first), track({ name: "Calm", box: second })], wrap);
      return lines(board(2)).map((l) => l.replace('.now-board "Portal" ', ""));
    };
    expect(broken({ style: BLOCK.replace("(1, 1, 1)", "(9, 9, 9)") })).toEqual(["background rgb(9, 9, 9), not --panel (rgb(1, 1, 1))"]);
    expect(broken({ style: `${BLOCK}; border-left: 2px solid rgb(2, 2, 2)` })).toEqual(["border-left 2px solid rgb(2, 2, 2), not 1px solid --line (rgb(2, 2, 2))"]);
    expect(broken({ style: BLOCK.replace("12px", "8px") })).toHaveLength(4);
    expect(broken({ box: "0,0,600,120" })).toEqual(["24px to the next track, not --space-7 (20px)"]);
    expect(broken({}, "0,-16,600,300")).toEqual(["16px before the first track", '.now-board "Calm" 16px after the last track']);
    expect(broken({ nameSize: "14px" })[0]).toBe('its name of 14px is not larger than "no manager running" of 14px');
  });

  it("boardHeadSpace passes a first block clear of the buttons above it, and names one too near and a missing part", () => {
    const ADD = '<button data-box="0,0,100,40">Add a track</button>';
    const STRIP = '<div class="now-jobs"><button data-box="0,60,100,40">Start</button><button data-box="110,60,100,40">Check</button></div>';
    const page = (top: number, head = ADD, strip = STRIP) => {
      layOut(`<section class="now"><div class="now-tools">${head}</div>${strip}<article class="now-board" data-box="0,${top},600,124"></article><article class="now-board" data-box="0,400,600,124"></article></section>`);
      return lines(boardHeadSpace(16));
    };
    expect(page(116)).toEqual([]);
    expect(page(120)).toEqual([]);
    expect(page(100)).toEqual(['.now-jobs "Start" 0px above the first track, not at least 16px', '.now-jobs "Check" 0px above the first track, not at least 16px']);
    expect(page(116, '<button data-box="0,70,100,40">Add a track</button>')).toEqual(['.now-tools "Add a track" 6px above the first track, not at least 16px']);
    expect(page(116, "")).toEqual([".now-tools no buttons in the head"]);
    expect(page(116, ADD, "")).toEqual([".now-jobs 0 buttons in the jobs' strip, not 2"]);
    expect(page(116, ADD, '<div class="now-jobs"><button data-box="0,60,100,40">Start</button></div>')).toEqual([".now-jobs 1 buttons in the jobs' strip, not 2"]);
    layOut(`<section class="now"><div class="now-tools">${ADD}</div>${STRIP}</section>`);
    expect(lines(boardHeadSpace(16))).toEqual([".now-tools no track under the head"]);
  });

  it("boardPanelTop passes an open ticket level with the search field, and names one that is not and a missing part", () => {
    const page = (block: string, panel: string) => {
      layOut(`${block}${panel}`);
      return lines(boardPanelTop());
    };
    const block = '<div class="now-search" data-box="0,116,600,60"></div>';
    const panel = (top: number) => `<aside class="k-side-panel" data-box="620,${top},300,400"></aside>`;
    expect(page(block, panel(117))).toEqual([]);
    expect(page(block, panel(100))).toEqual([".k-side-panel starts -16px from the top of the search field"]);
    expect(page(block, "")).toEqual([".k-side-panel no open ticket"]);
    expect(page("", panel(116))).toEqual([".k-side-panel no search field beside the open ticket"]);
  });

  it("boardButtonText passes a button as wide as its text, and names one whose text is wider", () => {
    layOut('<div class="now-aside"><button class="k-button">Start</button><button class="k-button">Check and merge</button></div>');
    const [start, check] = document.querySelectorAll("button");
    const widths = (el: Element | undefined, scrollWidth: number) => Object.defineProperties(el, { scrollWidth: { value: scrollWidth, configurable: true }, clientWidth: { value: 100, configurable: true } });
    widths(start, 100);
    widths(check, 100);
    expect(boardButtonText()).toEqual([]);
    widths(check, 130);
    expect(lines(boardButtonText())).toEqual(['.now-aside "Check and merge" its text is 130px wide in 100px']);
  });

  it("boardStages passes a line in both layouts and none without stages, and names a hidden heading and a wrong line", () => {
    const stacked = { boxes: ["17,17,500,40", ...BESIDE.slice(1)], stages: `border-top: ${LINE}; padding-top: 12px` };
    const none = { boxes: BESIDE.slice(0, 1) };
    const broken = (first: Track) => {
      list([track(first), track({ name: "Calm" })]);
      return lines(boardStages(tools)).map((l) => l.replace('.now-board "Portal" ', ""));
    };
    expect(broken({})).toEqual([]);
    expect(broken(none)).toEqual([]);
    layOut(track(stacked).replace('data-box="130,17,453,90"', 'data-box="17,69,566,90"'));
    expect(boardStages(tools)).toEqual([]);
    layOut(track({ ...stacked, stages: "" }).replace('data-box="130,17,453,90"', 'data-box="17,69,566,90"'));
    expect(boardStages(tools).map((p) => p.detail.split(":")[0])).toEqual(["top of the stages", "12px before the line and 0px after it"]);

    expect(broken({ heading: 'data-box="140,17,1,1"' })).toHaveLength(4);
    expect(broken({ heading: 'data-box="140,17,90,20" style="clip-path: inset(50%)"' })).toEqual(Array(4).fill('the heading "Building" of a stage does not show'));
    expect(broken({ stages: `border-left: ${LINE}; border-bottom: ${LINE}; padding-left: 12px` })).toEqual(["the stages have a line at another side than their left"]);
    expect(broken({ boxes: BESIDE.slice(0, 4) })).toEqual(["3 stages, not 4"]);
    expect(broken({ ...none, trackStyle: `border-bottom: ${LINE}` })).toEqual(["a line at the track's own part"]);
    expect(broken({ ...none, box: "0,0,600,136" })).toEqual(["no stages, but 12px of space or another part under its own"]);
    list([track(none)]);
    expect(lines(boardStages(tools))).toEqual([".now-board no track has stages"]);
  });

  it("boardCards passes cards on their surface, the open one and one that needs the owner, and names each that is not", () => {
    const card = (n: number, background: number, extra = "") => `<button class="now-ticket${n === 1 ? " now-ticket-needs" : ""}" title="o/r#${n}" style="background-color: rgb(${background}, ${background}, ${background}); border: 1px solid rgb(5, 5, 5)" ${extra}></button>`;
    const read = (cards: string, open = false) => {
      layOut(`<div class="now-board">${cards}</div>`);
      return lines(boardCards({ tools, within: ".now-board", surface: "--bg", open }));
    };
    const pressed = 'aria-pressed="true"';
    expect(read(card(1, 3) + card(2, 3))).toEqual([]);
    expect(read(card(1, 4, pressed) + card(2, 3), true)).toEqual([]);
    expect(read(card(1, 3) + card(2, 1))).toEqual(['.now-ticket "o/r#2" background rgb(1, 1, 1), not --bg (rgb(3, 3, 3))']);
    expect(read(card(1, 3, pressed), true)).toEqual(['.now-ticket "o/r#1" background rgb(3, 3, 3), not --accent-soft (rgb(4, 4, 4))']);
    expect(read(card(1, 3), true)).toEqual([".now-board .now-ticket none is open"]);
    expect(read(card(1, 3).replace("solid rgb(5, 5, 5)", "solid rgb(2, 2, 2)"))).toEqual(['.now-ticket "o/r#1" border rgb(2, 2, 2), not --warn-edge (rgb(5, 5, 5))']);
    expect(read(card(2, 3))).toEqual([".now-board .now-ticket-needs missing"]);
    expect(read("")).toHaveLength(2);
  });

  it("boardInside passes what stays inside the padding, and names a box past it, a block that scrolls and a missing one", () => {
    list([track({ inside: '<button class="now-ticket" data-box="470,40,113,40"></button>' })]);
    expect(boardInside(tools)).toEqual([]);
    list([track({ boxes: [...BESIDE.slice(0, 4), "470,17,120,50"] })]);
    expect(lines(boardInside(tools))).toEqual(['.now-board "Portal" section.now-stage 470,17 to 590,67, outside 17,17 to 583,107']);
    list([track()]);
    Object.defineProperty(document.querySelector(".now-board"), "scrollWidth", { value: 700, configurable: true });
    expect(lines(boardInside(tools))).toEqual(['.now-board "Portal" scrollWidth 700 > clientWidth 0']);
    layOut("");
    expect(boardInside(tools)).toHaveLength(1);
  });
});

describe("session-list's checks", () => {
  const TOKENS = { "--panel": "rgb(1, 1, 1)", "--line": "rgb(2, 2, 2)", "--bg": "rgb(3, 3, 3)", "--accent-soft": "rgb(4, 4, 4)", "--accent": "rgb(5, 5, 5)", "--radius": "12px", "--space-2": "4px", "--space-7": "20px" };
  beforeEach(() => {
    for (const [name, value] of Object.entries(TOKENS)) document.documentElement.style.setProperty(name, value);
  });
  afterEach(() => document.documentElement.removeAttribute("style"));
  const tools = boardTools();
  const lines = (problems: ReturnType<typeof stuckHeading>) => problems.map((p) => `${p.selector} ${p.detail}`);

  const LINE = "1px solid rgb(2, 2, 2)";
  interface Group {
    readonly name?: string;
    readonly box?: string;
    readonly heading?: string;
    readonly headingBox?: string;
    readonly rows?: readonly string[];
  }
  /** One group: its heading's style and box, and the box of each of its rows. */
  const group = ({ name = "Portal", box = "0,-60,300,220", heading = `font-size: 16px; background-color: rgb(1, 1, 1); border-bottom: ${LINE}`, headingBox = "1,0,298,40", rows = ["9,-50,282,49", "9,50,282,49", "9,99,282,49"] }: Group = {}) =>
    `<div class="session-group" style="background-color: rgb(1, 1, 1); border: ${LINE}; border-radius: 12px" data-box="${box}"><h2 style="${heading}" data-box="${headingBox}">${name}</h2>
      <div class="session-rows">${rows.map((b, i) => `<button class="k-row" data-box="${b}"><span class="k-row-title" style="font-size: 14px">Row ${i + 1}</span></button>`).join("")}</div></div>`;

  it("trackBlocks takes the Sessions list's groups, and names one by its heading", () => {
    const blocks = (first: Group = {}) => {
      layOut(`<div class="session-groups" data-box="0,0,300,240">${group({ box: "0,0,300,110", ...first })}${group({ name: "No track", box: "0,130,300,110" })}</div>`);
      return lines(trackBlocks({ tools, block: ".session-group", name: "h2", count: 2 }));
    };
    expect(blocks()).toEqual([]);
    expect(blocks({ box: "0,0,300,106" })).toEqual(['.session-group "Portal" 24px to the next track, not --space-7 (20px)']);
  });

  it("sessionHeadings passes a line under each heading, and names a heading without one and a missing part", () => {
    layOut(group() + group({ name: "No track" }));
    expect(sessionHeadings(tools)).toEqual([]);
    layOut(group() + group({ name: "Calm", heading: "border-bottom: 2px solid rgb(2, 2, 2)" }));
    expect(lines(sessionHeadings(tools))).toEqual(['.session-group "Calm" 2px solid rgb(2, 2, 2) under its heading, not 1px solid rgb(2, 2, 2) (--line)']);
    layOut('<div class="session-group"></div>');
    expect(lines(sessionHeadings(tools))).toEqual([".session-group has no heading"]);
    layOut("");
    expect(lines(sessionHeadings(tools))).toEqual([".session-group missing"]);
  });

  it("stuckHeading passes a heading at the window's top over its rows, and names each way it is not", () => {
    // The boxes are those after the scroll; `shows` is what the browser would find in the heading's box.
    const stuck = (first: Group = {}, shows = "h2") => {
      layOut(group({ name: "Short", rows: ["9,-300,282,49"] }) + group(first));
      const scrolled = vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
      const found = [...document.querySelectorAll(`.session-group ${shows}`)].at(-1) ?? null;
      Object.defineProperty(document, "elementFromPoint", { value: () => found, configurable: true });
      try {
        return lines(stuckHeading(tools)).map((l) => l.replace('.session-group "Portal" ', ""));
      } finally {
        scrolled.mockRestore();
        Reflect.deleteProperty(document, "elementFromPoint");
      }
    };
    expect(stuck()).toEqual([]);
    expect(stuck({ rows: ["9,-20,282,49", "9,50,282,49", "9,99,282,49"] })).toEqual(["its first row still ends at 29px, inside the window"]);
    expect(stuck({ headingBox: "1,-60,298,40" })).toEqual(["its heading is at -60px, not at the window's top"]);
    expect(stuck({ heading: "background-color: rgb(9, 9, 9)" })).toEqual(["its heading's background is rgb(9, 9, 9), not --panel (rgb(1, 1, 1))"]);
    expect(stuck({ headingBox: "9,0,282,40" })).toEqual(["its heading goes from 9 to 291px, not from 1 to 299px"]);
    expect(stuck({}, ".k-row-title")).toEqual(['the row "Row 3" shows in its heading at 2,1']);
    expect(stuck({ rows: ["9,-50,282,49"] })).toEqual([".session-group none has a heading and three rows"]);
  });

  it("rowUnderHeading passes a focused row clear of the heading, and names one whose outline is under it and one without the focus", () => {
    const focused = (row: string, index = 0) => {
      layOut(group({ rows: [row, "9,99,282,49"] }));
      document.querySelector<HTMLElement>(".k-row")?.focus();
      return lines(rowUnderHeading(index));
    };
    expect(focused("9,44,282,49")).toEqual([]);
    expect(focused("9,42,282,49")).toEqual(['.k-row "Row 1" its focus outline starts at 38px, under its group\'s heading, which ends at 40px']);
    expect(focused("9,44,282,49", 1)).toEqual(['.k-row "Row 2" does not have the focus']);
    expect(focused("9,44,282,49", 2)).toEqual([".session-group .k-row no row 3 in a group with a heading"]);
  });

  it("openRow passes an open row with its bar beside a hovered one, and names a wrong ground, a wrong bar, moved text and a missing row", () => {
    const BAR = "background-color: rgb(4, 4, 4); box-shadow: rgb(5, 5, 5) 4px 0px 0px 0px inset";
    const PLAIN = "background-color: rgb(3, 3, 3); box-shadow: none";
    const read = (open = BAR, other = PLAIN, left = 30) => {
      const row = (id: string, pressed: boolean, style: string, x: number) => `<button class="k-row" id="${id}" aria-pressed="${pressed}" style="${style}"><span class="k-row-title" data-box="${x},0,100,20">t</span></button>`;
      layOut(`<div class="session-group">${row("a", true, open, 30)}${row("b", false, other, left)}</div>`);
      return lines(openRow({ tools, hovered: "#b" })).map((l) => l.replace(".session-group .k-row ", ""));
    };
    expect(read()).toEqual([]);
    expect(read("background-color: rgb(4, 4, 4); box-shadow: none")).toEqual(["the open row: box-shadow none, not rgb(5, 5, 5) 4px 0px 0px 0px inset"]);
    expect(read(PLAIN.replace("none", "rgb(5, 5, 5) 4px 0px 0px 0px inset"))).toEqual(["the open row: background rgb(3, 3, 3), not --accent-soft (rgb(4, 4, 4))"]);
    expect(read(BAR, BAR)).toHaveLength(2);
    expect(read(BAR, PLAIN, 34)).toEqual(["the open row's text starts at 30px, the other's at 34px"]);
    expect(lines(openRow({ tools, hovered: "#none" }))).toEqual(["#none no row that is not open is under the pointer"]);
    layOut("");
    expect(lines(openRow({ tools, hovered: "#b" }))).toEqual([".session-group .k-row none is open"]);
  });
});

describe("wide's checks", () => {
  // The window is 1920px wide and the sidebar 208px, so the view's content goes from 228 to 1900px.
  const MAIN = "208,0,1712,900";
  const FULL = "228,20,1672,800";
  const page = ({ main = MAIN, padding = "20px", view = FULL, part = FULL, row = "228,60,1160,40", held = "setting-row" } = {}) =>
    layOut(
      `<div class="app"><header class="side" data-box="0,0,208,900"></header><main style="padding-left: 20px; padding-right: ${padding}" data-box="${main}">
        <section class="view" data-box="${view}"><div data-box="${FULL}"><div class="k-tabpanel" data-box="${part}"><div class="${held}" data-box="${row}"></div></div></div></section>
        <p hidden data-box="0,0,0,0"></p>
      </main></div>`,
    );
  const found = (over: Partial<ViewWidth> = {}) => viewWidth({ held: HELD, expected: [".setting-row"], fills: true, parts: FILLED, ...over }).map((p) => `${p.selector} ${p.detail.split(":")[0]}`);

  beforeEach(() => {
    Element.prototype.checkVisibility = function (this: Element) {
      return this.closest("[hidden]") === null;
    };
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1920);
    // A root of 14.5px, as the app's: --row-width is 1160px and --read-width 652.5px.
    document.documentElement.style.cssText = "font-size: 14.5px; --read-width: 45rem; --row-width: 80rem";
  });
  afterEach(() => document.documentElement.removeAttribute("style"));

  it("viewWidth passes a view from the sidebar to the window's edge with a held row", () => {
    page();
    expect(found()).toEqual([]);
  });

  it("viewWidth names a cap, a gap at the sidebar and an unequal padding", () => {
    page({ main: "208,0,1200,900", view: "228,20,1160,800", part: FULL });
    expect(found()).toEqual([".app > main end"]);
    page({ main: "220,0,1700,900", view: "240,20,1660,800" });
    expect(found()).toEqual([".app > main start"]);
    page({ padding: "40px", view: "228,20,1652,800" });
    expect(found()).toEqual([".app > main padding"]);
  });

  it("viewWidth names a view and an inner part narrower than what they stand in, but where they may be", () => {
    page({ view: "228,20,580,800" });
    expect(found()).toEqual(["section.view fill"]);
    expect(found({ fills: false })).toEqual([]);
    page({ part: "228,20,1160,800" });
    expect(found()).toEqual([".k-tabpanel fill"]);
    expect(found({ parts: [] })).toEqual([]);
  });

  it("viewWidth names a held element that is too wide, by its own token, and one that is missing", () => {
    page({ row: "228,60,1161,40" });
    expect(found()).toEqual([".setting-row held"]);
    page({ held: "inbox-need", row: "228,60,652,40" });
    expect(found({ expected: [".inbox-need"] })).toEqual([]);
    page({ held: "inbox-need", row: "228,60,660,40" });
    expect(found({ expected: [".inbox-need"] })).toEqual([".inbox-need held"]);
    page();
    expect(found({ expected: [".health-row"] })).toEqual([".health-row expected"]);
  });

  it("viewWidth names a token that is not there, a page with no view, and one with no sidebar", () => {
    page();
    document.documentElement.style.removeProperty("--row-width");
    expect(viewWidth({ held: HELD, expected: [], fills: true, parts: FILLED })).toEqual([{ selector: ":root", detail: '--row-width is "", not a width in rem' }]);
    document.documentElement.style.setProperty("--row-width", "80rem");
    document.querySelector(".view")?.setAttribute("hidden", "");
    expect(found({ expected: [] })).toEqual([".app > main view"]);
    document.querySelector(".side")?.remove();
    expect(found()).toEqual([".app > .side missing"]);
  });

  it("trackToolsLine passes two parts on one line, and names two lines and a page with nothing to compare", () => {
    const tools = (second: string) => layOut(`<div class="now-track-tools"><a data-box="0,0,100,24">Open terminal</a><span data-box="${second}">Options</span></div><div class="now-track-tools"><span data-box="0,90,60,24">Options</span></div>`);
    tools("108,1,60,22");
    expect(trackToolsLine()).toEqual([]);
    tools("0,32,60,22");
    expect(trackToolsLine().map((p) => p.detail)).toEqual(["its parts stand on two lines"]);
    tools("0,0,0,0");
    expect(trackToolsLine().map((p) => p.detail)).toEqual(["no track has two parts"]);
  });

  it("viewWidth takes a part in the nearest place it names, as the terminal in its column, and names a narrower and a missing one", () => {
    const terminal = { expected: [".terminal-screen"], parts: [{ part: ".terminal-screen", within: ".k-list-detail-item" }] };
    const session = (box: string, column = "k-list-detail-item") => {
      page();
      document.querySelector(".k-tabpanel")?.insertAdjacentHTML("beforeend", `<div class="${column}" style="padding-left: 20px; padding-right: 20px" data-box="600,0,1000,800"><div><div class="terminal-screen" data-box="${box}"></div></div></div>`);
    };
    session("620,0,960,700");
    expect(found(terminal)).toEqual([]);
    session("620,0,800,700");
    expect(found(terminal)).toEqual([".terminal-screen fill"]);
    session("620,0,960,700", "other");
    expect(found(terminal)).toEqual([".terminal-screen fill"]);
    page();
    expect(found(terminal)).toEqual([".terminal-screen expected"]);
  });

  it("findingButtons names a finding whose buttons stand on two lines or end before its row, and a page where none has two", () => {
    const row = (...boxes: string[]) => layOut(`<ul><li class="improve-finding" data-box="0,0,1000,60"><div class="improve-actions">${boxes.map((box) => `<button data-box="${box}"></button>`).join("")}</div></li></ul>`);
    row("780,10,120,24", "920,10,80,24");
    expect(findingButtons()).toEqual([]);
    row("780,0,120,24", "780,24,80,24");
    expect(findingButtons().map((p) => p.detail)).toEqual(["its buttons stand on two lines", "its buttons end 100px before the row"]);
    row("920,10,80,24");
    expect(findingButtons().map((p) => p.detail)).toEqual(["no finding has two buttons"]);
  });
});

describe("navigationProblems", () => {
  /** A header with one text box per link, on the lines given; the last element of the view ends at `end`. */
  const page = (header: string, links: ReadonlyArray<{ box: string; href?: string; lines?: number }>, end: number) => {
    layOut(
      `<header data-box="${header}"><nav aria-label="Views">${links.map((l, i) => `<a href="${l.href ?? "/x"}" data-box="${l.box}" data-lines="${l.lines ?? 1}">p${i}</a>`).join("")}</nav></header>
      <main data-box="0,0,360,${end}"><p id="last" data-box="0,0,360,${end}">x</p></main>`,
    );
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      const lines = Number(this.startContainer.parentElement?.getAttribute("data-lines") ?? 1);
      return Array.from({ length: lines }, (_, i) => new DOMRect(0, i * 20, 40, 18)) as unknown as DOMRectList;
    });
  };
  const at = (width: number) => {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", 900);
  };
  const broken = () => navigationProblems().map((p) => p.detail.split(":")[0]);
  const HIDDEN = "0,0,0,0";
  const ROW = ["0,846,80,46", "90,846,80,46", "180,846,80,46", "270,846,80,46"].map((box) => ({ box }));

  afterEach(() => void vi.unstubAllGlobals());

  it("passes a sidebar 208px wide and as high as the window, and names each rule one breaks", () => {
    at(1280);
    document.documentElement.style.setProperty("--side-width", "208px");
    page("0,0,208,900", [{ box: "12,70,184,38" }, { box: HIDDEN, href: "/more" }], 2000);
    expect(broken()).toEqual([]);
    page("20,0,64,60", [{ box: "20,0,64,40", lines: 2 }, { box: "20,40,64,20", href: "/more" }], 2000);
    expect(broken()).toEqual(["link-lines", "header-width", "header-left", "header-height", "more-hidden"]);
    document.documentElement.style.removeProperty("--side-width");
    page("0,0,208,900", [{ box: "12,70,184,38" }], 2000);
    expect(broken()).toEqual(["header-width"]);
  });

  it("passes a bar at the window's bottom below the view, and names each rule one breaks", () => {
    at(360);
    document.documentElement.style.scrollPaddingBottom = "62px";
    page("0,838,360,62", [...ROW, { box: HIDDEN }], 800);
    expect(broken()).toEqual([]);
    document.documentElement.style.scrollPaddingBottom = "61px";
    expect(broken()).toEqual(["focus-room"]);
    document.documentElement.style.scrollPaddingBottom = "";
    page("0,0,64,60", [{ box: "0,0,64,40", lines: 2 }, { box: "0,40,64,20" }], 800);
    expect(broken()).toEqual(["link-lines", "header-bottom", "focus-room", "link-count", "link-row", "view-above"]);
  });

  it("counts what an open details holds, and not what a closed one does", () => {
    allVisible();
    at(360);
    document.documentElement.style.scrollPaddingBottom = "62px";
    page("0,838,360,62", [...ROW, { box: HIDDEN }], 800);
    const main = document.querySelector("main");
    main?.insertAdjacentHTML("beforeend", '<details style="overflow-y: visible" data-box="0,700,360,46"><summary data-box="0,700,360,46">Details</summary><p data-box="0,746,360,300">Text</p></details>');
    expect(broken()).toEqual([]);
    main?.querySelector("details")?.setAttribute("open", "");
    expect(broken()).toEqual(["view-above"]);
    document.documentElement.style.scrollPaddingBottom = "";
  });

  it("fails a page with no header", () => {
    at(1280);
    layOut("<main></main>");
    expect(navigationProblems()).toHaveLength(1);
  });
});

describe("listDetailState", () => {
  /** A demo as /design shows it; an open item is a side panel at `item`. */
  const page = (list: string, item?: { box: string; back: string; close: string }) =>
    `<section class="design-component"><h3>ListRow</h3><figure class="design-demo"><figcaption>chosen</figcaption></figure></section>
    <section class="design-component"><h3>ListDetail</h3><figure class="design-demo"><figcaption>chosen</figcaption><div class="k-list-detail">
      <section class="k-list-detail-list" data-box="${list}"><button class="k-row">a</button><button class="k-row">b</button></section>
      ${item === undefined ? "" : `<div class="k-list-detail-item" data-box="${item.box}"><button class="k-list-detail-back" data-box="${item.back}">Back</button><button class="k-side-panel-close" data-box="${item.close}">Close</button></div>`}
    </div></figure></section>`;

  it("reads a list alone, and nothing for a demo that is not there", () => {
    layOut(page("0,0,300,200"));
    expect(listDetailState("chosen")).toEqual({ listShown: true, listWidth: 300, open: false, beside: false, backShown: false, closeShown: false, focus: "body", chosen: null });
    expect(listDetailState("panel open")).toBeNull();
    layOut("");
    expect(listDetailState("chosen")).toBeNull();
  });

  it("tells an item beside its list from one that took its place, and one below it", () => {
    layOut(page("0,0,300,200", { box: "300,0,500,400", back: "0,0,0,0", close: "700,0,44,40" }));
    expect(listDetailState("chosen")).toMatchObject({ listShown: true, open: true, beside: true, backShown: false, closeShown: true });
    layOut(page("0,0,0,0", { box: "0,0,360,400", back: "0,0,44,46", close: "0,0,0,0" }));
    expect(listDetailState("chosen")).toMatchObject({ listShown: false, open: true, backShown: true, closeShown: false });
    layOut(page("0,0,300,200", { box: "0,200,300,400", back: "0,200,44,46", close: "0,0,0,0" }));
    expect(listDetailState("chosen")).toMatchObject({ beside: false });
  });

  it("names where the focus is", () => {
    layOut(page("0,0,300,200", { box: "300,0,500,400", back: "300,0,44,46", close: "700,0,44,40" }));
    for (const [selector, name] of [
      [".k-row:nth-child(2)", "row 2"],
      [".k-list-detail-back", "Back"],
      [".k-side-panel-close", "Close"],
    ] as const) {
      document.querySelector<HTMLElement>(`.k-list-detail ${selector}`)?.focus();
      expect(listDetailState("chosen")?.focus).toBe(name);
    }
  });
});

describe("session-open's own checks", () => {
  it("fails for a box that is missing or does not scroll sideways, and leaves one that does where it was", () => {
    layOut('<div id="box"></div>');
    const box = document.querySelector("#box") as HTMLElement;
    let left = 0;
    let most = 0;
    Object.defineProperty(box, "scrollLeft", { get: () => left, set: (n: number) => (left = Math.min(n, most)) });
    expect(stuckSideways("#none")).toEqual([{ selector: "#none", detail: "missing" }]);
    expect(stuckSideways("#box")).toHaveLength(1);
    most = 300;
    expect(stuckSideways("#box")).toEqual([]);
    expect(left).toBe(0);
  });

  it("finds the header's buttons under the title or on two lines, and passes one line", () => {
    const head = (tools: string, second: string) => {
      layOut(`<div class="session-head-text" data-box="0,100,200,60"></div><div class="session-tools" data-box="${tools}"><a href="/x" data-box="220,115,90,26">a</a><button data-box="${second}">b</button></div>`);
      return sessionHeadLine().map((p) => p.detail);
    };
    expect(head("220,115,300,26", "320,116,90,26")).toEqual([]);
    expect(head("0,160,300,26", "320,115,90,26")).toEqual(["starts at 160px, under the title, which ends at 160px"]);
    expect(head("220,115,300,60", "220,149,90,26")).toEqual(["its controls stand 34px apart, not on one line"]);
    layOut("<main></main>");
    expect(sessionHeadLine().map((p) => p.detail)).toEqual(["missing"]);
  });

  it("finds two of the header's buttons that overlap, and none outside it", () => {
    allVisible();
    layOut('<button data-box="0,0,50,20">x</button><button data-box="10,0,50,20">y</button><div class="session-tools"><button id="a" data-box="0,40,50,20">a</button><button id="b" data-box="45,40,50,20">b</button></div>');
    expect(overlap(".session-tools").map((p) => p.selector)).toEqual(["#a"]);
    expect(overlap()).toHaveLength(2);
  });
});

describe("dialogProblems", () => {
  const page = (box: string, scrollWidth = 0) => {
    vi.stubGlobal("innerWidth", 360);
    vi.stubGlobal("innerHeight", 900);
    layOut(`<dialog open data-box="${box}"></dialog>`);
    Object.defineProperty(document.querySelector("dialog"), "scrollWidth", { value: scrollWidth });
    return dialogProblems().map((p) => p.detail);
  };
  afterEach(() => vi.unstubAllGlobals());

  it("passes a dialog inside the window", () => {
    expect(page("0,100,360,400")).toEqual([]);
  });

  it("finds one past an edge, one that scrolls sideways, and none open", () => {
    expect(page("10,100,360,400")).toEqual(["from 10,100 to 370,500, outside the window of 360x900"]);
    expect(page("0,600,360,400")).toHaveLength(1);
    expect(page("-1,100,360,400")).toHaveLength(1);
    expect(page("0,100,360,400", 500)).toEqual(["scrolls sideways: scrollWidth 500 > clientWidth 0"]);
    layOut("<dialog></dialog>");
    expect(dialogProblems().map((p) => p.detail)).toEqual(["missing"]);
  });
});

describe("saveBarProblems", () => {
  const page = (bar: string, control: string) => {
    vi.stubGlobal("innerWidth", 360);
    layOut(`<header class="side" data-box="0,840,360,60"></header><div class="settings-body"><button data-box="${control}"></button></div><div class="setting-bar" data-box="${bar}"></div>`);
    document.querySelector("button")?.focus();
    return saveBarProblems({ selector: ".setting-bar", within: ".settings-body" }).map((p) => p.detail);
  };
  afterEach(() => vi.unstubAllGlobals());

  it("passes a bar above the navigation with the focused control above it", () => {
    expect(page("0,740,360,100", "0,690,100,44")).toEqual([]);
  });

  it("finds a bar over the navigation, a control under the bar, and no bar", () => {
    expect(page("0,800,360,100", "0,690,100,44")).toEqual(["ends at 900px, under what starts at 840px"]);
    expect(page("0,740,360,100", "0,720,100,44")).toEqual(["covers the focused control, at 720px to 764px, from 740px"]);
    expect(page("0,0,0,0", "0,690,100,44")).toEqual(["does not show"]);
  });
});
