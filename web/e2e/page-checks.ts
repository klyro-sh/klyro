/**
 * The layout checks `./zuke webcheck` runs inside the page. Each function is
 * self-contained, with no closures and no imports, because `page.evaluate`
 * sends only the function's source to the browser; helpers are declared
 * inside each one, but for those the Board's checks share, which each
 * takes as an argument (`boardTools`).
 */

/** One problem a check found: the element, as a selector, and what is wrong. */
export interface Problem {
  readonly selector: string;
  readonly detail: string;
}

/** `page-scroll`: the page scrolls sideways. */
export function pageScroll(): Problem[] {
  const root = document.documentElement;
  if (root.scrollWidth <= root.clientWidth) return [];
  // Name the element that reaches furthest past the right edge, so the line says where to look.
  // Below a box that clips or scrolls sideways, overflow stays in that box and cannot scroll the page,
  // so those elements are skipped, as `escapes` skips them.
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  let widest: Element | undefined;
  let right = root.clientWidth;
  const walk = (el: Element): void => {
    for (const child of el.children) {
      const r = child.getBoundingClientRect();
      if (r.right > right + 1) {
        right = r.right;
        widest = child;
      }
      if (getComputedStyle(child).overflowX !== "visible") continue;
      walk(child);
    }
  };
  walk(document.body);
  return [{ selector: widest === undefined ? "html" : name(widest), detail: `scrollWidth ${root.scrollWidth} > clientWidth ${root.clientWidth}` }];
}

/**
 * `escapes`: a visible element with no ancestor that clips or scrolls sideways
 * (`overflow-x` other than `visible`), whose box goes past the page's left or
 * right edge by more than 1px. Only the outermost escaping element of a branch
 * is reported, so one wide box is one line.
 */
export function escapes(): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const width = document.documentElement.clientWidth;
  const out: Problem[] = [];
  const walk = (el: Element): void => {
    for (const child of el.children) {
      const style = getComputedStyle(child);
      if (style.display === "none") continue;
      const r = child.getBoundingClientRect();
      const visible = style.visibility !== "hidden" && r.width > 0 && r.height > 0;
      if (visible && (r.left < -1 || r.right > width + 1)) {
        out.push({ selector: name(child), detail: `left ${Math.round(r.left)} right ${Math.round(r.right)} outside 0..${width}` });
        continue;
      }
      // Below a box that clips or scrolls sideways, overflow is that box's business: `clipped` covers it.
      if (style.overflowX !== "visible") continue;
      walk(child);
    }
  };
  walk(document.body);
  return out;
}

/**
 * `clipped`: an element that hides its own sideways overflow, unless it ends
 * the text with an ellipsis. A box of 1x1px or less is the visually-hidden
 * pattern (`.sr-only`), which hides its text on purpose, and is skipped.
 */
export function clipped(): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const out: Problem[] = [];
  for (const el of document.body.querySelectorAll("*")) {
    const style = getComputedStyle(el);
    if (style.overflowX !== "hidden" && style.overflowX !== "clip") continue;
    if (style.textOverflow === "ellipsis") continue;
    if (el.clientWidth <= 1 && el.clientHeight <= 1) continue;
    if (el.scrollWidth > el.clientWidth + 1) {
      out.push({ selector: name(el), detail: `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}` });
    }
  }
  return out;
}

/** What hides a part of the revision on the page that approves a draft: a text cut or in a scroll area of its own, anything folded or hidden, a last line that the bar still covers with the page at its end, and a line of the bar under the phone's own bar. */
export function hiddenRevision(): Problem[] {
  const part = document.querySelector(".studio-whole");
  const bar = document.querySelector(".studio-sign");
  const texts = part?.querySelectorAll(".studio-text") ?? [];
  if (part === null || bar === null || texts.length === 0) return [{ selector: ".studio-whole", detail: "the revision or the bar does not show" }];
  const out: Problem[] = [];
  for (const el of [part, ...part.querySelectorAll("*")]) {
    const selector = `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join("")}`;
    if (el.matches("details, [hidden]")) out.push({ selector, detail: "folded or hidden" });
    // An inline box has no size of its own.
    if (getComputedStyle(el).display === "inline") continue;
    if (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) out.push({ selector, detail: `scroll size ${el.scrollWidth}x${el.scrollHeight} above ${el.clientWidth}x${el.clientHeight}` });
  }
  scrollTo(0, document.documentElement.scrollHeight);
  const [end, top] = [texts[texts.length - 1]?.getBoundingClientRect().bottom ?? 0, bar.getBoundingClientRect().top];
  // At the top of the page the bar sticks above the phone's own, which holds the connection line here.
  scrollTo(0, 0);
  const words = Math.max(...[...bar.querySelectorAll("p, button")].map((el) => el.getBoundingClientRect().bottom));
  const phoneBar = document.querySelector(".side")?.getBoundingClientRect();
  if (phoneBar !== undefined && phoneBar.top > 0 && words > phoneBar.top) out.push({ selector: ".studio-sign", detail: `its last line ends at ${words}, under the phone's bar at ${phoneBar.top}` });
  if (end > top) out.push({ selector: ".studio-sign", detail: `covers the revision's last line at the page's end: ${top} is above ${end}` });
  return out;
}

/** `overlap`: two visible interactive elements whose boxes cross by more than 1px on both axes, where neither holds the other. */
export function overlap(within = "body"): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const items: Array<{ el: Element; r: DOMRect }> = [];
  for (const el of document.querySelectorAll('a[href], button, input, .k-select, textarea, [tabindex]:not([tabindex="-1"])')) {
    if (el.closest(within) === null) continue;
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (style.visibility === "hidden" || style.display === "none" || r.width === 0 || r.height === 0) continue;
    if (el.closest("[hidden], [inert]") !== null) continue;
    // What a closed <details> holds keeps its boxes, over what follows it, though nobody sees it.
    if (!el.checkVisibility()) continue;
    items.push({ el, r });
  }
  const out: Problem[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (a === undefined || b === undefined) continue;
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (x > 1 && y > 1) out.push({ selector: name(a.el), detail: `overlaps ${name(b.el)} by ${Math.round(x)}x${Math.round(y)}px` });
    }
  }
  return out;
}

/**
 * `axe`: runs axe-core's WCAG 2.0 and 2.1 A and AA rules (colour contrast
 * included) on the whole document. axe-core must already be in the page.
 */
export async function axeCheck(): Promise<Problem[]> {
  interface AxeNode {
    target: unknown[];
  }
  interface AxeResult {
    violations: Array<{ id: string; help: string; nodes: AxeNode[] }>;
  }
  const axe = (window as unknown as { axe: { run(context: Document, options: unknown): Promise<AxeResult> } }).axe;
  const result = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const out: Problem[] = [];
  for (const violation of result.violations) {
    for (const node of violation.nodes) {
      const target = node.target[node.target.length - 1];
      const el = typeof target === "string" ? document.querySelector(target) : null;
      out.push({ selector: el === null ? String(target) : name(el), detail: `${violation.id}: ${violation.help}` });
    }
  }
  return out;
}

/**
 * `navigation`: the header is a sidebar above 720px wide, and up to it a bar at the window's bottom edge, which a
 * page scrolled to its end must show below the view. Each detail starts with the name of the rule it breaks.
 */
export function navigationProblems(): Problem[] {
  const out: Problem[] = [];
  const add = (selector: string, rule: string, detail: string) => void out.push({ selector, detail: `${rule}: ${detail}` });
  const off = (a: number, b: number) => Math.abs(a - b) > 1;
  const header = document.querySelector("header:not(main header):not(article header)");
  if (header === null) return [{ selector: "header", detail: "missing: the page has no header" }];
  const box = header.getBoundingClientRect();
  const label = (a: Element) => `a "${(a.textContent ?? "").replace(/\s+/g, " ").trim()}"`;
  const links = [...header.querySelectorAll('nav[aria-label="Views"] a')]
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.width > 0 && r.height > 0);

  // A line is a run of text boxes that overlap vertically, so a label and its smaller count are one line.
  for (const { el } of links) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const boxes: DOMRect[] = [];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = node.parentElement;
      // A box of 1x1px holds words for a screen reader only.
      if (parent === null || (parent !== el && parent.getBoundingClientRect().width <= 1)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      boxes.push(...[...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    boxes.sort((a, b) => a.top - b.top);
    let lines = 0;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const r of boxes) {
      if (r.top >= bottom - 1) lines++;
      bottom = Math.max(bottom, r.bottom);
    }
    if (lines !== 1) add(label(el), "link-lines", `text on ${lines} lines`);
  }

  if (innerWidth > 720) {
    // No token counts as 0, which no header that shows is.
    const side = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--side-width")) || 0;
    if (off(box.width, side)) add("header", "header-width", `${box.width}px, not --side-width (${side}px)`);
    if (off(box.left, 0)) add("header", "header-left", `left edge at ${box.left}px`);
    if (off(box.top, 0) || off(box.height, innerHeight)) add("header", "header-height", `${box.height}px from ${box.top}px, in a window of ${innerHeight}px`);
    if (links.length === 0) add("nav", "link-lines", "no link shows");
    for (const { el } of links) if (el.getAttribute("href") === "/more") add(label(el), "more-hidden", "More shows beside the places it leads to");
    return out;
  }

  if (off(box.bottom, innerHeight)) add("header", "header-bottom", `bottom edge at ${box.bottom}px, in a window of ${innerHeight}px`);
  // What the page keeps free at its bottom for a control that takes the focus; "auto" keeps nothing.
  const room = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0;
  if (room < box.height) add("html", "focus-room", `scroll-padding-bottom is ${room}px, less than the header's ${box.height}px`);
  if (links.length !== 4) add("nav", "link-count", `${links.length} links show, not 4`);
  const tops = new Set(links.map(({ r }) => Math.round(r.top)));
  if (tops.size > 1) add("nav", "link-row", `links in ${tops.size} rows`);
  // Below a box that clips or scrolls, what goes past its bottom does not show.
  let last: { el: Element; bottom: number } | undefined;
  const walk = (el: Element): void => {
    for (const child of el.children) {
      const style = getComputedStyle(child);
      if (style.display === "none") continue;
      const r = child.getBoundingClientRect();
      // As in overlap: what a closed details holds has a box in Chrome, but does not show. Its children are still walked,
      // since an element with display: contents has no box of its own and theirs count.
      if (style.visibility !== "hidden" && child.checkVisibility() && r.width > 1 && r.height > 1 && (last === undefined || r.bottom > last.bottom)) last = { el: child, bottom: r.bottom };
      if (style.overflowY === "visible") walk(child);
    }
  };
  const main = document.querySelector("main");
  if (main !== null) walk(main);
  if (last === undefined) add("main", "view-above", "the view shows nothing");
  else if (last.bottom > box.top + 1) add(last.el.id !== "" ? `#${last.el.id}` : last.el.tagName.toLowerCase(), "view-above", `ends at ${last.bottom}px, under the header at ${box.top}px`);
  return out;
}

/** A visible control `controlHeights` measured: which kind of control it is, the element, and its height in px. */
export interface ControlHeight {
  readonly kind: "button" | "field" | "small-button" | "icon-button" | "icon-button-sm" | "toggle" | "checkbox" | "radio" | "link-row";
  readonly selector: string;
  readonly height: number;
}

/**
 * `control-size`: every visible button, one-line field, small button, icon button, toggle, checkbox,
 * radio and link row, with its height. Tabs, menu items and textareas are left out: no height is set for them.
 */
export function controlHeights(): ControlHeight[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const kindOf = (el: Element): ControlHeight["kind"] | undefined => {
    if (el.matches(".k-tab, .k-menu-item")) return undefined;
    if (el.matches(".k-link-row")) return "link-row";
    if (el.matches(".k-toggle")) return "toggle";
    if (el.matches('input[type="checkbox"]')) return "checkbox";
    if (el.matches('input[type="radio"]')) return "radio";
    // Before the buttons: a dropdown is as high as a field, whatever element it is.
    if (el.matches(".k-select")) return "field";
    if (el.matches(".k-icon-button-sm")) return "icon-button-sm";
    if (el.matches(".k-icon-button")) return "icon-button";
    // A text button keeps the full height when small.
    if (el.matches(".k-button-text, .k-button-text-danger")) return "button";
    // On a phone settings.css makes the buttons of a setting's list as high as any other button.
    if (innerWidth <= 720 && el.matches(".setting-row .k-list-item .k-button")) return "button";
    if (el.matches(".k-button-sm")) return "small-button";
    if (el.matches("button")) return "button";
    // The one-line text types; another input, such as a range or a file, is no text field and is not measured.
    return el instanceof HTMLInputElement && ["text", "search", "email", "password", "tel", "url", "number", "date", "time"].includes(el.type) ? "field" : undefined;
  };
  const out: ControlHeight[] = [];
  for (const el of document.querySelectorAll("button, input, .k-select, .k-link-row")) {
    const kind = kindOf(el);
    const r = el.getBoundingClientRect();
    if (kind === undefined || r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") continue;
    out.push({ kind, selector: name(el), height: Math.round(r.height * 100) / 100 });
  }
  return out;
}

/** `control-size`: --control-height as the page has it at its width, such as "40px"; "" when no stylesheet sets it. */
export function controlHeightToken(): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--control-height").trim();
}

/**
 * `thumb`: something to tap that is under `least` px high by its own box: a button, a summary, a field, a link, or an
 * element with the role button, tab or menuitem. For a checkbox, a switch or a radio the box of its label counts. A
 * disabled control counts too, since it can turn on. A link in the running text of a paragraph does not, nor does what
 * xterm draws. A page whose `main` shows nothing to tap is a problem as well.
 */
export function lowTargets(least: number): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const words = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const inText = (el: Element): boolean => {
    if (!el.matches("a") || getComputedStyle(el).display !== "inline") return false;
    let block = el.parentElement;
    while (block !== null && ["inline", "contents"].includes(getComputedStyle(block).display)) block = block.parentElement;
    return block !== null && block.matches("p") && words(block) !== words(el);
  };
  const out: Problem[] = [];
  let inMain = 0;
  for (const el of document.querySelectorAll('button, summary, .k-select, textarea, input, a[href], [role="button"], [role="tab"], [role="menuitem"]')) {
    const own = el.getBoundingClientRect();
    if (own.width <= 1 || own.height <= 1 || getComputedStyle(el).visibility === "hidden" || !el.checkVisibility()) continue;
    if (el.closest("[hidden], [inert], .terminal-screen") !== null) continue;
    if (el.closest("main") !== null) inMain++;
    if (inText(el)) continue;
    const label = el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type) ? el.labels?.[0] : undefined;
    const height = Math.round((label ?? el).getBoundingClientRect().height * 100) / 100;
    if (height < least) out.push({ selector: name(el), detail: `${height}px high${label === undefined ? "" : " with its label"}, under ${least}px` });
  }
  if (inMain === 0) out.push({ selector: "main", detail: "shows nothing to tap" });
  return out;
}

/** `field-text`: a dropdown, a textarea or an input that takes text, whose text is under `least` px: iOS zooms into it. */
export function smallFieldText(least: number): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    return `${el.tagName.toLowerCase()}${classes}`;
  };
  const out: Problem[] = [];
  for (const el of document.querySelectorAll(".k-select, textarea, input")) {
    if (el instanceof HTMLInputElement && ["checkbox", "radio", "range", "file", "color", "button", "submit", "reset", "image", "hidden"].includes(el.type)) continue;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (box.width <= 1 || box.height <= 1 || style.visibility === "hidden" || !el.checkVisibility()) continue;
    if (el.closest("[hidden], [inert], .terminal-screen") !== null) continue;
    const size = Number.parseFloat(style.fontSize);
    if (size < least) out.push({ selector: name(el), detail: `text of ${size}px, under ${least}px` });
  }
  return out;
}

/** `session-open`: the box `selector` finds is not there, or does not scroll sideways inside itself. */
export function stuckSideways(selector: string): Problem[] {
  const box = document.querySelector(selector);
  if (box === null) return [{ selector, detail: "missing" }];
  const before = box.scrollLeft;
  box.scrollLeft = before + 40;
  const moved = box.scrollLeft > before;
  box.scrollLeft = before;
  return moved ? [] : [{ selector, detail: `does not scroll sideways: scrollWidth ${box.scrollWidth}, clientWidth ${box.clientWidth}` }];
}

/** `session-open`: the open session's title and its buttons do not share one line, or the buttons take more than one. */
export function sessionHeadLine(): Problem[] {
  const selector = ".session-tools";
  const tools = document.querySelector(selector)?.getBoundingClientRect();
  const text = document.querySelector(".session-head-text")?.getBoundingClientRect();
  const tops = [...document.querySelectorAll(`${selector} a, ${selector} button`)].map((el) => el.getBoundingClientRect().top);
  if (tools === undefined || text === undefined || tops.length === 0) return [{ selector, detail: "missing" }];
  const out: Problem[] = [];
  if (tools.top >= text.bottom) out.push({ selector, detail: `starts at ${tools.top}px, under the title, which ends at ${text.bottom}px` });
  const apart = Math.max(...tops) - Math.min(...tops);
  if (apart > 1) out.push({ selector, detail: `its controls stand ${apart}px apart, not on one line` });
  return out;
}

/** `field-text`: the field `selector` finds, which `smallFieldText` leaves out as it stands out of sight, has text under `least` px, or is not there. */
export function hiddenFieldText({ selector, least }: { readonly selector: string; readonly least: number }): Problem[] {
  const field = document.querySelector(selector);
  if (field === null) return [{ selector, detail: "missing" }];
  const size = Number.parseFloat(getComputedStyle(field).fontSize);
  return size >= least ? [] : [{ selector, detail: `text of ${size}px, under ${least}px` }];
}

/** `action-dialog`, `phone-run`: no dialog is open, or the open one goes past the window or scrolls sideways, or a box in it other than a `pre` does. */
export function dialogProblems(): Problem[] {
  const selector = "dialog[open]";
  const dialog = document.querySelector(selector);
  if (dialog === null) return [{ selector, detail: "missing" }];
  const out: Problem[] = [];
  const r = dialog.getBoundingClientRect();
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) {
    out.push({ selector, detail: `from ${r.left},${r.top} to ${r.right},${r.bottom}, outside the window of ${innerWidth}x${innerHeight}` });
  }
  for (const box of [dialog, ...dialog.querySelectorAll("*")]) {
    if (box.scrollWidth <= box.clientWidth) continue;
    // Of what is in the dialog, only a box that scrolls: what sticks out of any other widens one around it.
    if (box !== dialog && (box.closest("pre") !== null || !["auto", "scroll"].includes(getComputedStyle(box).overflowX))) continue;
    const name = box === dialog ? selector : `${selector} ${[box.tagName.toLowerCase(), ...box.classList].join(".")}`;
    out.push({ selector: name, detail: `scrolls sideways: scrollWidth ${box.scrollWidth} > clientWidth ${box.clientWidth}` });
  }
  return out;
}

/** `control-beside`: the control of the setting `key` does not stand at the right of its name, level with its text. */
export function controlBeside(key: string): Problem[] {
  const selector = `[data-setting="${key}"]`;
  const row = document.querySelector(selector);
  const name = row?.querySelector(".setting-name")?.getBoundingClientRect();
  const text = row?.querySelector(".setting-text")?.getBoundingClientRect();
  const control = row?.querySelector(".setting-control input, .setting-control .k-select")?.getBoundingClientRect();
  if (name === undefined || text === undefined || control === undefined || control.width === 0) return [{ selector, detail: "shows no name or no control" }];
  if (control.left >= name.right && control.left >= text.right && control.top < text.bottom && control.bottom > text.top) return [];
  return [{ selector, detail: `the control at ${Math.round(control.left)},${Math.round(control.top)} is not at the right of the text, which ends at ${Math.round(text.right)},${Math.round(text.bottom)}` }];
}

/** `font`: the page's text is not set in Archivo, or no Archivo face has loaded. */
export function fontMissing(): Problem[] {
  const out: Problem[] = [];
  const family = getComputedStyle(document.body).fontFamily;
  if (!/^["']?Archivo["']?\s*(,|$)/.test(family)) out.push({ selector: "body", detail: `font-family is ${family}` });
  const faces = [...document.fonts].filter((f) => f.family.replace(/["']/g, "") === "Archivo");
  if (!faces.some((f) => f.status === "loaded")) out.push({ selector: "document.fonts", detail: `Archivo is ${faces[0]?.status ?? "not declared"}` });
  return out;
}

/** `link-underline`: the pull request's link in the text of a failed merge question, open on the Inbox, has no underline, or is not there. */
export function textLinkUnderline(): Problem[] {
  const selector = "p.inbox-need-head a";
  const link = document.querySelector(selector);
  if (link === null) return [{ selector, detail: "not in the open item's text" }];
  const line = getComputedStyle(link).textDecorationLine;
  return line.includes("underline") ? [] : [{ selector, detail: `text-decoration-line is ${line}` }];
}

/** What the Board's checks share. It lives in the page: `check.ts` makes it with `evaluateHandle` and passes it to each. */
export interface BoardTools {
  /** A colour token in the form the browser gives a computed colour. */
  readonly colour: (token: string) => string;
  /** The selector a problem names a track's block by. */
  readonly blockSelector: (block: Element) => string;
  /** One side of an element's border, as "width style colour". */
  readonly edge: (el: Element, side: string) => string;
}

/** Makes the tools the Board's checks below take. */
export function boardTools(): BoardTools {
  return {
    colour: (token) => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    },
    blockSelector: (block) => `.now-board "${(block.querySelector("h2")?.textContent ?? "").trim()}"`,
    edge: (el, side) => ["width", "style", "color"].map((part) => getComputedStyle(el).getPropertyValue(`border-${side}-${part}`)).join(" "),
  };
}

/** `board-open`: a track with stages does not show its part and its four stages side by side, in their order, or no track has stages. */
export function boardColumns({ blockSelector }: BoardTools): Problem[] {
  const blocks = [...document.querySelectorAll(".now-board")].filter((b) => b.querySelector(".now-stage") !== null);
  if (blocks.length === 0) return [{ selector: ".now-board", detail: "columns: no track has stages" }];
  return blocks.flatMap((block) => {
    const selector = blockSelector(block);
    const boxes = [...block.querySelectorAll(".now-track, .now-stage")].map((e) => e.getBoundingClientRect());
    if (boxes.length !== 5) return [{ selector, detail: `columns: ${boxes.length}, not 5` }];
    const beside = boxes.every((box, i) => {
      const before = boxes[i - 1];
      return box.width > 0 && (before === undefined || (box.left >= before.right && Math.abs(box.top - before.top) <= 1));
    });
    return beside ? [] : [{ selector, detail: "columns: not side by side" }];
  });
}

/** How `trackBlocks` finds a page's tracks: the selector of a block, and in it that of the track's name. */
export interface TrackBlocks {
  readonly tools: BoardTools;
  readonly block: string;
  readonly name: string;
  readonly count: number;
}

/**
 * `board-open`, `session-list`: there are not `count` tracks, one is no block (`--panel`, a 1px `--line` on four sides,
 * `--radius`), two do not stand `--space-7` apart, there is space before the first or after the last, or a track's name
 * is not the largest text in its block.
 */
export function trackBlocks({ tools: { colour, edge }, block: blocksOf, name: nameOf, count }: TrackBlocks): Problem[] {
  const blocks = [...document.querySelectorAll(blocksOf)];
  if (blocks.length !== count) return [{ selector: blocksOf, detail: `${blocks.length} tracks, not ${count}` }];
  const root = getComputedStyle(document.documentElement);
  const px = (token: string) => Number.parseFloat(root.getPropertyValue(token));
  const [panel, line] = [colour("--panel"), colour("--line")];
  const out: Problem[] = [];
  blocks.forEach((block, i) => {
    const name = block.querySelector(nameOf);
    const selector = `${blocksOf} "${(name?.textContent ?? "").trim()}"`;
    const add = (detail: string) => void out.push({ selector, detail });
    const style = getComputedStyle(block);
    if (style.backgroundColor !== panel) add(`background ${style.backgroundColor}, not --panel (${panel})`);
    for (const side of ["top", "right", "bottom", "left"]) {
      const found = edge(block, side);
      if (found !== `1px solid ${line}`) add(`border-${side} ${found}, not 1px solid --line (${line})`);
    }
    for (const corner of ["top-left", "top-right", "bottom-right", "bottom-left"]) {
      const radius = style.getPropertyValue(`border-${corner}-radius`);
      if (Number.parseFloat(radius) !== px("--radius")) add(`border-${corner}-radius ${radius}, not --radius (${px("--radius")}px)`);
    }

    const box = block.getBoundingClientRect();
    const next = blocks[i + 1]?.getBoundingClientRect();
    const list = block.parentElement?.getBoundingClientRect();
    if (next !== undefined && Math.abs(next.top - box.bottom - px("--space-7")) > 0.5) add(`${next.top - box.bottom}px to the next track, not --space-7 (${px("--space-7")}px)`);
    if (i === 0 && list !== undefined && Math.abs(box.top - list.top) > 0.5) add(`${box.top - list.top}px before the first track`);
    if (next === undefined && list !== undefined && Math.abs(list.bottom - box.bottom) > 0.5) add(`${list.bottom - box.bottom}px after the last track`);

    const size = name === null ? 0 : Number.parseFloat(getComputedStyle(name).fontSize);
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const holder = node.parentElement;
      const text = (node.textContent ?? "").trim();
      if (holder === null || text === "" || name?.contains(holder) === true) continue;
      const other = Number.parseFloat(getComputedStyle(holder).fontSize);
      if (!(other < size)) add(`its name of ${size}px is not larger than "${text.slice(0, 40)}" of ${other}px`);
    }
  });
  return out;
}

/** `session-list`: a group of the Sessions list has no heading, or its heading no 1px `--line` under it. */
export function sessionHeadings({ colour, edge }: BoardTools): Problem[] {
  const line = `1px solid ${colour("--line")}`;
  const groups = [...document.querySelectorAll(".session-group")];
  if (groups.length === 0) return [{ selector: ".session-group", detail: "missing" }];
  return groups.flatMap((group) => {
    const heading = group.querySelector("h2");
    if (heading === null) return [{ selector: ".session-group", detail: "has no heading" }];
    const found = edge(heading, "bottom");
    return found === line ? [] : [{ selector: `.session-group "${(heading.textContent ?? "").trim()}"`, detail: `${found} under its heading, not ${line} (--line)` }];
  });
}

/**
 * `session-list`: scrolls until the first row of a group with three rows or more has left the window. Its heading is then
 * not at the window's top, not on `--panel`, not as wide as the block's inside, or a row shows in the heading's box.
 */
export function stuckHeading({ colour, edge }: BoardTools): Problem[] {
  const group = [...document.querySelectorAll(".session-group")].find((g) => g.querySelectorAll(".k-row").length >= 3);
  const heading = group?.querySelector("h2");
  const first = group?.querySelector(".k-row");
  if (group === undefined || !heading || !first) return [{ selector: ".session-group", detail: "none has a heading and three rows" }];
  scrollBy(0, first.getBoundingClientRect().bottom + 1);
  const selector = `.session-group "${(heading.textContent ?? "").trim()}"`;
  const out: Problem[] = [];
  const add = (detail: string) => void out.push({ selector, detail });
  const { bottom } = first.getBoundingClientRect();
  if (bottom > 0) add(`its first row still ends at ${bottom}px, inside the window`);
  const box = heading.getBoundingClientRect();
  if (Math.abs(box.top) > 0.5) add(`its heading is at ${box.top}px, not at the window's top`);
  const background = getComputedStyle(heading).backgroundColor;
  if (background !== colour("--panel")) add(`its heading's background is ${background}, not --panel (${colour("--panel")})`);
  const block = group.getBoundingClientRect();
  const [left, right] = [block.left + Number.parseFloat(edge(group, "left")), block.right - Number.parseFloat(edge(group, "right"))];
  if (Math.abs(box.left - left) > 0.5 || Math.abs(box.right - right) > 0.5) add(`its heading goes from ${box.left} to ${box.right}px, not from ${left} to ${right}px`);
  for (const y of [box.top + 1, (box.top + box.bottom) / 2, box.bottom - 1]) {
    for (let x = box.left + 1; x < box.right; x += 8) {
      const row = document.elementFromPoint(x, y)?.closest(".k-row");
      if (!row) continue;
      add(`the row "${(row.textContent ?? "").trim().slice(0, 40)}" shows in its heading at ${x},${y}`);
      return out;
    }
  }
  return out;
}

/** `session-list`: the row at `index` among all of the list's does not have the focus, or it or its 4px of focus outline is under its group's heading. */
export function rowUnderHeading(index: number): Problem[] {
  const row = document.querySelectorAll(".session-group .k-row")[index];
  const heading = row?.closest(".session-group")?.querySelector("h2");
  if (row === undefined || !heading) return [{ selector: ".session-group .k-row", detail: `no row ${index + 1} in a group with a heading` }];
  const selector = `.k-row "${(row.textContent ?? "").trim().slice(0, 40)}"`;
  if (document.activeElement !== row) return [{ selector, detail: "does not have the focus" }];
  const [top, end] = [row.getBoundingClientRect().top - 4, heading.getBoundingClientRect().bottom];
  return top >= end - 0.5 ? [] : [{ selector, detail: `its focus outline starts at ${top}px, under its group's heading, which ends at ${end}px` }];
}

/**
 * `session-list`: the open session's row is not on `--accent-soft` with the bar in `--accent` at its left, the row
 * `hovered` finds, which is not open, is not on `--bg` or has a bar, or the text of the two does not start at one place.
 */
export function openRow({ tools: { colour }, hovered }: { readonly tools: BoardTools; readonly hovered: string }): Problem[] {
  const open = document.querySelector('.session-group .k-row[aria-pressed="true"]');
  const other = document.querySelector(hovered);
  if (open === null) return [{ selector: ".session-group .k-row", detail: "none is open" }];
  if (other === null || other === open) return [{ selector: hovered, detail: "no row that is not open is under the pointer" }];
  const width = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--space-2"));
  const out: Problem[] = [];
  for (const [row, which, token, bar] of [
    [open, "the open row", "--accent-soft", `${colour("--accent")} ${width}px 0px 0px 0px inset`],
    [other, "the row under the pointer", "--bg", "none"],
  ] as const) {
    const { backgroundColor, boxShadow } = getComputedStyle(row);
    if (backgroundColor !== colour(token)) out.push({ selector: ".session-group .k-row", detail: `${which}: background ${backgroundColor}, not ${token} (${colour(token)})` });
    if (boxShadow !== bar) out.push({ selector: ".session-group .k-row", detail: `${which}: box-shadow ${boxShadow}, not ${bar}` });
  }
  const start = (row: Element) => row.querySelector(".k-row-title")?.getBoundingClientRect().left ?? Number.NaN;
  if (!(Math.abs(start(open) - start(other)) <= 0.5)) out.push({ selector: ".session-group .k-row", detail: `the open row's text starts at ${start(open)}px, the other's at ${start(other)}px` });
  return out;
}

/**
 * `board-open`: a button above the first track's block, in the page's head or in the jobs' strip under it, stands less
 * than `space` px above the block, the head has no button, or the strip has not its two.
 */
export function boardHeadSpace(space: number): Problem[] {
  const block = document.querySelector(".now-board");
  if (block === null) return [{ selector: ".now-tools", detail: "no track under the head" }];
  const { top } = block.getBoundingClientRect();
  const head = [...document.querySelectorAll(".now-tools button")];
  const strip = [...document.querySelectorAll(".now > .now-jobs button")];
  const out: Problem[] = [];
  if (head.length === 0) out.push({ selector: ".now-tools", detail: "no buttons in the head" });
  if (strip.length !== 2) out.push({ selector: ".now-jobs", detail: `${strip.length} buttons in the jobs' strip, not 2` });
  for (const [where, buttons] of [[".now-tools", head], [".now-jobs", strip]] as const) {
    for (const button of buttons) {
      const gap = top - button.getBoundingClientRect().bottom;
      if (gap < space - 0.5) out.push({ selector: `${where} "${(button.textContent ?? "").trim()}"`, detail: `${gap}px above the first track, not at least ${space}px` });
    }
  }
  return out;
}

/** `board-open`: the open ticket's panel does not start at the height of the search field, the first thing beside it, with the page at its top. */
export function boardPanelTop(): Problem[] {
  const search = document.querySelector(".now-search");
  const panel = document.querySelector(".k-side-panel");
  if (search === null || panel === null) return [{ selector: ".k-side-panel", detail: search === null ? "no search field beside the open ticket" : "no open ticket" }];
  const off = panel.getBoundingClientRect().top - search.getBoundingClientRect().top;
  return Math.abs(off) <= 1 ? [] : [{ selector: ".k-side-panel", detail: `starts ${off}px from the top of the search field` }];
}

/** `board-open`: a button under a phone's stages has text wider than itself. */
export function boardButtonText(): Problem[] {
  return [...document.querySelectorAll(".now-aside .k-button")].flatMap((button) =>
    button.scrollWidth <= button.clientWidth ? [] : [{ selector: `.now-aside "${(button.textContent ?? "").trim()}"`, detail: `its text is ${button.scrollWidth}px wide in ${button.clientWidth}px` }],
  );
}

/**
 * `board-open`: a track's stage has no heading that shows, no 1px `--line` with space on both sides divides a track's
 * part from its stages (at their left where they stand beside it, else at their top), or a track without stages has a
 * line or empty space. The triage's block has the line, and no stages.
 */
export function boardStages({ blockSelector, colour, edge }: BoardTools): Problem[] {
  const line = colour("--line");
  const out: Problem[] = [];
  let withStages = 0;
  for (const block of document.querySelectorAll(".now-board")) {
    const selector = blockSelector(block);
    const add = (detail: string) => void out.push({ selector, detail });
    const lined = (el: Element, side: string) => Number.parseFloat(getComputedStyle(el).getPropertyValue(`border-${side}-width`)) > 0;
    const track = block.querySelector(".now-track");
    const stages = block.querySelector(".now-stages");
    if (track === null) {
      add("has no part of its own");
      continue;
    }
    const part = track.getBoundingClientRect();
    if (["top", "right", "bottom", "left"].some((side) => lined(track, side))) add("a line at the track's own part");
    if (stages === null) {
      const style = getComputedStyle(block);
      const end = block.getBoundingClientRect().bottom - (Number.parseFloat(style.borderBottomWidth) || 0) - (Number.parseFloat(style.paddingBottom) || 0);
      if (block.children.length > 1 || Math.abs(end - part.bottom) > 1) add(`no stages, but ${end - part.bottom}px of space or another part under its own`);
      continue;
    }
    withStages++;
    const sections = [...stages.querySelectorAll(".now-stage")];
    // The triage's block has its cards in place of the stages.
    if (!stages.matches(".now-triage") && sections.length !== 4) add(`${sections.length} stages, not 4`);
    for (const section of sections) {
      const heading = section.querySelector("h3");
      const box = heading?.getBoundingClientRect();
      const clip = heading === null ? "none" : getComputedStyle(heading).clipPath;
      if (box === undefined || box.width <= 1 || box.height <= 1 || (clip !== "" && clip !== "none")) add(`the heading "${heading?.textContent ?? ""}" of a stage does not show`);
    }
    const box = stages.getBoundingClientRect();
    const beside = box.left >= part.right;
    const [side, other] = beside ? ["left", "top"] : ["top", "left"];
    if (edge(stages, side) !== `1px solid ${line}`) add(`${side} of the stages: ${edge(stages, side)}, not 1px solid --line (${line})`);
    if ([other, "right", "bottom"].some((s) => lined(stages, s))) add(`the stages have a line at another side than their ${side}`);
    const before = beside ? box.left - part.right : box.top - part.bottom;
    const after = Number.parseFloat(getComputedStyle(stages).getPropertyValue(`padding-${side}`)) || 0;
    if (before < 4 || after < 4) add(`${before}px before the line and ${after}px after it`);
  }
  if (withStages === 0) out.push({ selector: ".now-board", detail: "no track has stages" });
  return out;
}

/**
 * `board-open`: a ticket's card in `within` has another background than the token `surface`; with `open`, no card is
 * the open one, on `--accent-soft`; or a card that needs the owner has no `--warn-edge` border, or there is none.
 */
export function boardCards({ tools: { colour }, within, surface, open }: { readonly tools: BoardTools; readonly within: string; readonly surface: string; readonly open: boolean }): Problem[] {
  const cards = [...document.querySelectorAll(`${within} .now-ticket`)];
  const out: Problem[] = [];
  const isOpen = (card: Element) => card.getAttribute("aria-pressed") === "true";
  if (cards.length === 0) out.push({ selector: `${within} .now-ticket`, detail: "missing" });
  if (cards.some(isOpen) !== open) out.push({ selector: `${within} .now-ticket`, detail: open ? "none is open" : "one is open" });
  if (!cards.some((c) => c.matches(".now-ticket-needs"))) out.push({ selector: `${within} .now-ticket-needs`, detail: "missing" });
  for (const card of cards) {
    const selector = `.now-ticket "${card.getAttribute("title") ?? ""}"`;
    const style = getComputedStyle(card);
    const token = isOpen(card) ? "--accent-soft" : surface;
    if (style.backgroundColor !== colour(token)) out.push({ selector, detail: `background ${style.backgroundColor}, not ${token} (${colour(token)})` });
    const edge = style.getPropertyValue("border-top-color");
    if (card.matches(".now-ticket-needs") && edge !== colour("--warn-edge")) out.push({ selector, detail: `border ${edge}, not --warn-edge (${colour("--warn-edge")})` });
  }
  return out;
}

/** `board-open`: a track's block scrolls sideways, a box inside it goes past the block's content edge, or there is no block. */
export function boardInside({ blockSelector }: BoardTools): Problem[] {
  const blocks = [...document.querySelectorAll(".now-board")];
  if (blocks.length === 0) return [{ selector: ".now-board", detail: "missing" }];
  const out: Problem[] = [];
  for (const block of blocks) {
    const selector = blockSelector(block);
    if (block.scrollWidth > block.clientWidth) out.push({ selector, detail: `scrollWidth ${block.scrollWidth} > clientWidth ${block.clientWidth}` });
    const style = getComputedStyle(block);
    const inset = (side: string) => (Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) || 0) + (Number.parseFloat(style.getPropertyValue(`padding-${side}`)) || 0);
    const box = block.getBoundingClientRect();
    const [left, top, right, bottom] = [box.left + inset("left"), box.top + inset("top"), box.right - inset("right"), box.bottom - inset("bottom")];
    for (const el of block.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left >= left - 1 && r.right <= right + 1 && r.top >= top - 1 && r.bottom <= bottom + 1) continue;
      const name = [el.tagName.toLowerCase(), ...el.classList].join(".");
      out.push({ selector: `${selector} ${name}`, detail: `${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)}, outside ${Math.round(left)},${Math.round(top)} to ${Math.round(right)},${Math.round(bottom)}` });
    }
  }
  return out;
}

/** `long-question`: the state on a ticket's card is not `text`, or takes more lines than it needs: one where it fits the card's content width or `oneLine` says so, else two. */
export function cardStateLines({ ticket, text, oneLine }: { readonly ticket: string; readonly text: string; readonly oneLine: boolean }): Problem[] {
  const states = [...document.querySelectorAll<HTMLElement>(".now-ticket")].filter((card) => card.title === ticket).flatMap((card) => [...card.querySelectorAll<HTMLElement>(".now-ticket-state")]);
  const selector = `.now-ticket "${ticket}" .now-ticket-state`;
  if (states.length !== 1) return [{ selector, detail: `${states.length} on the page, not one` }];
  const out: Problem[] = [];
  for (const state of states) {
    if (state.textContent !== text) out.push({ selector, detail: `says "${state.textContent}", not "${text}"` });
    const range = document.createRange();
    range.selectNodeContents(state);
    const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    // The state is as wide as the card's content, and its text on one line as wide as the range then is.
    const room = state.getBoundingClientRect().width;
    const before = state.style.whiteSpace;
    state.style.whiteSpace = "nowrap";
    const wide = range.getBoundingClientRect().width;
    state.style.whiteSpace = before;
    const most = oneLine || wide <= room ? 1 : 2;
    if (lines < 1 || lines > most) out.push({ selector, detail: `takes ${lines} lines, not ${most} at most: the text is ${Math.round(wide)}px wide, the card's content ${Math.round(room)}px` });
  }
  return out;
}

/** `long-question`: the open ticket does not say `text`, or a line of it goes past the panel. */
export function panelHolds(text: string): Problem[] {
  const selector = ".k-side-panel .now-standing";
  const said = document.querySelector(selector);
  const panel = said?.closest(".k-side-panel");
  if (said === null || panel === null || panel === undefined) return [{ selector, detail: "missing" }];
  const out: Problem[] = [];
  if (!said.textContent.includes(text)) out.push({ selector, detail: "does not hold the whole question" });
  if (panel.scrollWidth > panel.clientWidth) out.push({ selector: ".k-side-panel", detail: `scrollWidth ${panel.scrollWidth} > clientWidth ${panel.clientWidth}` });
  const box = panel.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(said);
  const past = [...range.getClientRects()].filter((r) => r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1);
  if (past.length > 0) out.push({ selector, detail: `${past.length} of its lines go past the panel` });
  return out;
}

/** What each width token holds: no element of these selectors is wider than the token (docs/design.md, "Width"). */
export const HELD = {
  "--read-width": [".inbox-decision", ".inbox-need", ".studio-approve"],
  "--row-width": [
    ...[".setting-row", ".health-row", ".health-group > summary", ".health-fix summary", ".health-needs .k-banner", ".improve-row", ".improve-bar", ".memory-item", ".setting-bar"],
    ...[".memory-filters", ".environments-row", ".environments-head", ".environments-said", "form.setting-form", ".setting-prompt"],
    ...[".updates-list", ".setting-history", ".setting-note", ".setting-runtime-status"],
  ],
} as const;
export type HeldSelector = (typeof HELD)[keyof typeof HELD][number];

/** A part that is as wide as the content of what it stands in: its parent, or the nearest `within` around it. */
export interface FilledPart {
  readonly part: string;
  readonly within?: string;
}

/** The parts that fill what they stand in on every view but `/design`. */
export const FILLED: readonly FilledPart[] = [{ part: ".k-tabpanel" }, { part: ".k-list-detail" }, { part: ".now-tracks" }, { part: ".k-table-wrap" }];

/** How `viewWidth` reads a view. */
export interface ViewWidth {
  /** HELD, passed in because the function runs in the page. */
  readonly held: Readonly<Record<string, readonly string[]>>;
  /** The elements that must show, so that no view passes for lack of them. */
  readonly expected: readonly string[];
  /** False where the view has a limit of its own (`/more`). */
  readonly fills: boolean;
  /** The parts that must fill what they stand in. */
  readonly parts: readonly FilledPart[];
}

/**
 * `wide`: the view's column does not reach from the sidebar to the window's edge or has unequal paddings, the view or
 * one of `parts` is not as wide as what it stands in,
 * or an element a width token holds is wider than the token, or an expected one does not show.
 */
export function viewWidth({ held, expected, fills, parts }: ViewWidth): Problem[] {
  const main = document.querySelector(".app > main");
  const side = document.querySelector(".app > .side");
  if (main === null || side === null) return [{ selector: main === null ? ".app > main" : ".app > .side", detail: "missing" }];
  const out: Problem[] = [];
  const px = (value: string): number => Number.parseFloat(value) || 0;
  /** The left and right edges of an element's content. */
  const content = (el: Element): readonly [number, number] => {
    const [box, style] = [el.getBoundingClientRect(), getComputedStyle(el)];
    const inset = (at: string) => px(style.getPropertyValue(`border-${at}-width`)) + px(style.getPropertyValue(`padding-${at}`));
    return [box.left + inset("left"), box.right - inset("right")];
  };
  const filled = (el: Element, within: Element, selector: string): void => {
    const [box, [left, right]] = [el.getBoundingClientRect(), content(within)];
    if (Math.abs(box.left - left) > 1 || Math.abs(box.right - right) > 1) out.push({ selector, detail: `fill: ${box.left} to ${box.right}px, not ${left} to ${right}px` });
  };

  const [box, start, end] = [main.getBoundingClientRect(), side.getBoundingClientRect().right, document.documentElement.clientWidth];
  if (Math.abs(box.left - start) > 1) out.push({ selector: ".app > main", detail: `start: ${box.left}px, not the sidebar's edge at ${start}px` });
  if (Math.abs(box.right - end) > 1) out.push({ selector: ".app > main", detail: `end: ${box.right}px, not the window's ${end}px` });
  const style = getComputedStyle(main);
  if (px(style.paddingLeft) !== px(style.paddingRight)) out.push({ selector: ".app > main", detail: `padding: ${style.paddingLeft} at the left, ${style.paddingRight} at the right` });

  const view = [...main.children].findLast((el) => el.checkVisibility());
  if (view === undefined) out.push({ selector: ".app > main", detail: "view: none shows" });
  else if (fills) filled(view, main, [view.tagName.toLowerCase(), ...view.classList].join("."));
  for (const { part, within } of parts) {
    for (const el of main.querySelectorAll(part)) {
      const around = within === undefined ? el.parentElement : el.closest(within);
      if (around === null) out.push({ selector: part, detail: `fill: not in ${within ?? "an element"}` });
      else if (el.checkVisibility()) filled(el, around, part);
    }
  }
  for (const selector of expected) if (![...main.querySelectorAll(selector)].some((el) => el.checkVisibility())) out.push({ selector, detail: "expected: none shows" });

  const root = getComputedStyle(document.documentElement);
  for (const [token, selectors] of Object.entries(held)) {
    const value = root.getPropertyValue(token).trim();
    const most = /^[\d.]+rem$/.test(value) ? Number.parseFloat(value) * px(root.fontSize) : 0;
    if (most === 0) out.push({ selector: ":root", detail: `${token} is "${value}", not a width in rem` });
    for (const selector of selectors) {
      if (most === 0) continue;
      for (const el of main.querySelectorAll(selector)) {
        if (!el.checkVisibility()) continue;
        const { width } = el.getBoundingClientRect();
        if (width > most + 0.5) out.push({ selector, detail: `held: ${width}px wide, over ${token} (${most}px)` });
      }
    }
  }
  return out;
}

/** `settings-section`: two blocks of the open tab of Settings that follow each other do not stand `--space-7` apart, or no two do. */
export function blockGaps(): Problem[] {
  const block = ".setting-block";
  const wanted = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--space-7"));
  const gaps = [...document.querySelectorAll(block)].flatMap((above) => {
    const below = above.nextElementSibling;
    return below?.matches(block) && above.checkVisibility() ? [below.getBoundingClientRect().top - above.getBoundingClientRect().bottom] : [];
  });
  if (gaps.length === 0) return [{ selector: block, detail: "no two blocks follow each other" }];
  return gaps.filter((gap) => !(Math.abs(gap - wanted) <= 0.5)).map((gap) => ({ selector: block, detail: `${gap}px to the next block, not --space-7 (${wanted}px)` }));
}

/** `wide`: the parts beside each other under a track's name ("Open terminal" and "Options") stand on two lines, or no track has two. */
export function trackToolsLine(): Problem[] {
  const selector = ".now-track-tools";
  const rows = [...document.querySelectorAll(selector)].map((tools) => [...tools.children].map((part) => part.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0));
  if (!rows.some((parts) => parts.length > 1)) return [{ selector, detail: "no track has two parts" }];
  return rows.flatMap((parts) => {
    const [top, bottom] = [Math.max(...parts.map((r) => r.top)), Math.min(...parts.map((r) => r.bottom))];
    return parts.length < 2 || top < bottom ? [] : [{ selector, detail: "its parts stand on two lines" }];
  });
}

/** `wide`: the buttons of a finding stand on two lines or end before its row does, or no finding has two. */
export function findingButtons(): Problem[] {
  const selector = ".improve-finding .improve-actions";
  const rows = [...document.querySelectorAll(".improve-finding")].map((row) => ({
    right: row.getBoundingClientRect().right,
    buttons: [...row.querySelectorAll(".improve-actions > button")].map((button) => button.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0),
  }));
  if (!rows.some(({ buttons }) => buttons.length > 1)) return [{ selector, detail: "no finding has two buttons" }];
  return rows.flatMap(({ right, buttons }) => {
    if (buttons.length === 0) return [];
    const [top, bottom] = [Math.max(...buttons.map((r) => r.top)), Math.min(...buttons.map((r) => r.bottom))];
    const short = right - Math.max(...buttons.map((r) => r.right));
    return [...(top < bottom ? [] : [{ selector, detail: "its buttons stand on two lines" }]), ...(short <= 1 ? [] : [{ selector, detail: `its buttons end ${short}px before the row` }])];
  });
}

/** What a ListDetail demo on /design shows now, as `list-detail` reads it. */
export interface ListDetailState {
  readonly listShown: boolean;
  readonly listWidth: number;
  /** An item is open: its Back is on the page, shown or not. */
  readonly open: boolean;
  /** The open item is on screen, right of the list and level with it. */
  readonly beside: boolean;
  readonly backShown: boolean;
  readonly closeShown: boolean;
  /** Where the focus is: "Back", "Close", "row 2", "body", or the tag of another element. */
  readonly focus: string;
  /** The address's design-item, or null. */
  readonly chosen: string | null;
}

/** `list-detail`: reads the ListDetail demo whose caption is `caption`, or null when the page has none. */
export function listDetailState(caption: string): ListDetailState | null {
  const section = [...document.querySelectorAll(".design-component")].find((s) => s.querySelector("h3")?.textContent === "ListDetail");
  const figure = [...(section?.querySelectorAll(".design-demo") ?? [])].find((f) => f.querySelector("figcaption")?.textContent === caption);
  const demo = figure?.querySelector(".k-list-detail");
  const list = demo?.querySelector(".k-list-detail-list");
  if (!demo || !list) return null;
  const shown = (el: Element | null): boolean => {
    const r = el?.getBoundingClientRect();
    return r !== undefined && r.width > 0 && r.height > 0;
  };
  const item = demo.querySelector(".k-list-detail-item");
  const back = demo.querySelector(".k-list-detail-back");
  const close = demo.querySelector(".k-side-panel-close");
  const l = list.getBoundingClientRect();
  const i = item?.getBoundingClientRect();
  const active = document.activeElement;
  const row = active === null ? -1 : [...list.querySelectorAll(".k-row")].indexOf(active);
  let focus = active?.tagName.toLowerCase() ?? "body";
  if (row >= 0) focus = `row ${row + 1}`;
  else if (active !== null && active === back) focus = "Back";
  else if (active !== null && active === close) focus = "Close";
  return {
    listShown: shown(list),
    listWidth: l.width,
    open: back !== null,
    beside: back !== null && item !== null && shown(item) && i !== undefined && i.left >= l.right - 1 && i.top < l.bottom && i.bottom > l.top,
    backShown: shown(back),
    closeShown: shown(close),
    focus,
    chosen: new URLSearchParams(location.search).get("design-item"),
  };
}

/** A bar over the page's end, and what holds the controls it must not cover. */
export interface OverEnd {
  readonly selector: string;
  readonly within: string;
}

/**
 * `save-bar`: Settings' bar with the one Save, or the one of the selected findings, as the page stands with a control
 * of `within` focused: the bar must show, end above a navigation at the window's bottom, and leave the focused control in sight above itself.
 */
export function saveBarProblems({ selector, within }: OverEnd): Problem[] {
  const bar = document.querySelector(selector)?.getBoundingClientRect();
  if (bar === undefined || bar.height === 0) return [{ selector, detail: "does not show" }];
  const out: Problem[] = [];
  const header = document.querySelector("header.side")?.getBoundingClientRect();
  const floor = header === undefined || innerWidth > 720 ? innerHeight : header.top;
  if (bar.bottom > floor + 1) out.push({ selector, detail: `ends at ${bar.bottom}px, under what starts at ${floor}px` });
  const last = document.activeElement;
  if (last === null || last === document.body || last.closest(within) === null) return [...out, { selector, detail: `no control of ${within} has the focus` }];
  const box = last.getBoundingClientRect();
  if (box.bottom > bar.top + 1 || box.top < -1) out.push({ selector, detail: `covers the focused control, at ${box.top}px to ${box.bottom}px, from ${bar.top}px` });
  return out;
}

/** A part of the picture of an element, in whole pixels from the picture's top left corner. */
interface PictureArea {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** What `terminal-frame` looks at in a picture of the open terminal's box. */
export interface TerminalSpace {
  /** The computed background of the box: rgb. */
  readonly colour: [number, number, number];
  /** The space around the text on each side that shows: the left one while the box is scrolled to its start, the right one while it is at its end. */
  readonly sides: Partial<Record<"top" | "right" | "bottom" | "left", PictureArea>>;
}

/**
 * `terminal-frame`: the space around the live terminal's text, scrolled sideways to its `start` or its `end`: the padding of
 * `.xterm`, and at the bottom also what is left down to the border. It starts 1px inside the border and leaves out the round
 * corners. A string says why there is none.
 */
export function terminalSpace(scrolled: "start" | "end"): TerminalSpace | string {
  const box = document.querySelector(".terminal-screen");
  const xterm = box?.querySelector(".terminal-fit > .xterm");
  if (box === null || xterm === null || xterm === undefined) return "no live terminal";
  // A box wide enough for the whole terminal does not move: both sides show at once.
  box.scrollLeft = scrolled === "start" ? 0 : box.scrollWidth - box.clientWidth;
  const style = getComputedStyle(box);
  const colour = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(style.backgroundColor);
  if (colour === null) return `the background is ${style.backgroundColor}`;
  const b = box.getBoundingClientRect();
  // The picture starts at the whole pixel the box starts in.
  const x0 = Math.floor(b.left);
  const y0 = Math.floor(b.top);
  const left = b.left + box.clientLeft + 1;
  const top = b.top + box.clientTop + 1;
  const right = b.left + box.clientLeft + box.clientWidth - 1;
  const bottom = b.top + box.clientTop + box.clientHeight - 1;
  const radius = Number.parseFloat(style.borderTopLeftRadius);
  const t = xterm.getBoundingClientRect();
  const pad = getComputedStyle(xterm);
  const text = {
    left: t.left + Number.parseFloat(pad.paddingLeft),
    top: t.top + Number.parseFloat(pad.paddingTop),
    right: t.right - Number.parseFloat(pad.paddingRight),
    bottom: t.bottom - Number.parseFloat(pad.paddingBottom),
  };
  const area = (l: number, u: number, r: number, d: number) => ({ left: Math.ceil(l - x0), top: Math.ceil(u - y0), right: Math.floor(r - x0), bottom: Math.floor(d - y0) });
  const across = [b.left + radius, b.right - radius] as const;
  const down = [b.top + radius, b.bottom - radius] as const;
  return {
    colour: [Number(colour[1]), Number(colour[2]), Number(colour[3])],
    sides: {
      top: area(across[0], top, across[1], text.top),
      bottom: area(across[0], text.bottom, across[1], bottom),
      ...(scrolled === "start" ? { left: area(left, down[0], text.left, down[1]) } : { right: area(text.right, down[0], right, down[1]) }),
    },
  };
}

/** `terminal-frame`: a last column or row of the live terminal that is cut off: its text goes past the padding, or its padding past the box it was fitted to, by more than 1px. */
export function terminalCutOff(): Problem[] {
  const fit = document.querySelector(".terminal-fit");
  const xterm = fit?.querySelector(":scope > .xterm");
  const screen = xterm?.querySelector(".xterm-screen");
  if (fit === null || xterm === null || xterm === undefined || screen === null || screen === undefined) return [{ selector: ".xterm-screen", detail: "missing" }];
  const out: Problem[] = [];
  const s = screen.getBoundingClientRect();
  const pad = getComputedStyle(xterm);
  const right = xterm.getBoundingClientRect().right - Number.parseFloat(pad.paddingRight);
  if (s.width === 0 || s.height === 0) out.push({ selector: ".xterm-screen", detail: "has no size" });
  if (s.right > right + 1) out.push({ selector: ".xterm-screen", detail: `the last column ends at ${s.right}px, past ${right}px` });
  const bottom = s.bottom + Number.parseFloat(pad.paddingBottom);
  const floor = fit.getBoundingClientRect().bottom;
  if (bottom > floor + 1) out.push({ selector: ".xterm-screen", detail: `the last row and the space under it end at ${bottom}px, past ${floor}px` });
  return out;
}

/** `terminal-frame`: the frame of the terminal's box is not the one at `rest`, or not the one while it takes keys (`typing`). */
export function terminalFrame(state: "rest" | "typing"): Problem[] {
  const selector = ".terminal-screen";
  const box = document.querySelector(selector);
  if (box === null) return [{ selector, detail: "missing" }];
  const token = (name: string): string => {
    const probe = document.createElement("i");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  };
  const out: Problem[] = [];
  const style = getComputedStyle(box);
  const name = state === "typing" ? "--warn" : "--line";
  const wanted = `1px solid ${token(name)}`;
  for (const side of ["top", "right", "bottom", "left"]) {
    const got = ["width", "style", "color"].map((p) => style.getPropertyValue(`border-${side}-${p}`)).join(" ");
    if (got !== wanted) out.push({ selector, detail: `border-${side} is ${got}, not ${wanted} (${name}), at ${state}` });
  }
  const outline = `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor} at ${style.outlineOffset}`;
  if (state === "typing") {
    const ring = `2px solid ${token("--warn")} at 0px`;
    if (outline !== ring) out.push({ selector, detail: `outline is ${outline}, not ${ring}, while typing` });
  } else if (style.outlineStyle !== "none") out.push({ selector, detail: `outline is ${outline}, not none, at rest` });
  return out;
}

/**
 * `tabs`: how the page's tabs look, each in the state it is in, and how they stand. `states` are selectors that must
 * each find a tab, so that a state such as the pointer's is there to be read. Each detail starts with the rule it breaks.
 */
export function tabProblems(states: readonly string[] = []): Problem[] {
  const name = (el: Element): string => {
    if (el.id !== "") return `#${el.id}`;
    const classes = [...el.classList].map((c) => `.${c}`).join("");
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${classes}${text === "" ? "" : ` "${text}"`}`;
  };
  const px = (value: string) => Number.parseFloat(value) || 0;
  const round = (n: number) => Math.round(n * 100) / 100;
  const out: Problem[] = [];
  const add = (selector: string, rule: string, detail: string) => void out.push({ selector, detail: `${rule}: ${detail}` });

  // The colours as this browser writes them, read from an element that has them.
  const probe = document.createElement("span");
  document.body.append(probe);
  const read = (value: string): string => {
    probe.style.backgroundColor = value;
    return getComputedStyle(probe).backgroundColor;
  };
  const token = (property: string): string => {
    if (getComputedStyle(document.documentElement).getPropertyValue(property).trim() === "") add(":root", "token", `no ${property}`);
    return read(`var(${property})`);
  };
  const accent = token("--accent");
  const accentText = token("--accent-text");
  const accentSoft = token("--accent-soft");
  const text = token("--text");
  const muted = token("--muted");
  const transparent = read("transparent");
  probe.remove();

  const lists = [...document.querySelectorAll('[role="tablist"]')]
    .map((list) => ({
      list,
      tabs: [...list.querySelectorAll('[role="tab"]')].map((el) => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.width > 0 && r.height > 0),
    }))
    .filter(({ tabs }) => tabs.length > 0);
  if (lists.length === 0) add('[role="tablist"]', "count", "no tab shows");
  for (const state of states) if (!lists.some(({ tabs }) => tabs.some(({ el }) => el.matches(state)))) add(state, "state", "finds no tab");

  for (const { list, tabs } of lists) {
    const label = `tablist "${list.getAttribute("aria-label") ?? ""}"`;
    const selectedTabs = tabs.filter(({ el }) => el.getAttribute("aria-selected") === "true").length;
    if (tabs.length < 2) add(label, "count", `${tabs.length} tab shows, not two or more`);
    if (selectedTabs !== 1) add(label, "count", `${selectedTabs} tabs are selected, not one`);

    for (const { el, r } of tabs) {
      const style = getComputedStyle(el);
      const selected = el.getAttribute("aria-selected") === "true";
      const hovered = el.matches(":hover") || el.closest(".k-demo-hover") !== null;
      const focused = el.matches(":focus-visible") || el.closest(".k-demo-focus") !== null;
      const [rule, background, color] = selected ? ["selected", accent, accentText] : hovered ? ["hover", accentSoft, text] : ["rest", transparent, muted];
      if (style.backgroundColor !== background || style.color !== color) {
        add(name(el), rule, `${style.color} on ${style.backgroundColor}, not ${color} on ${background}`);
      }
      const borders = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
      if (borders.some((width) => px(width) > 0)) add(name(el), "border", `has one of ${borders.join(" ")}`);
      const outline = `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor} at ${style.outlineOffset}`;
      const wanted = `2px solid ${accent} at 2px`;
      if (focused && outline !== wanted) add(name(el), "focus", `the outline is ${outline}, not ${wanted}`);
      if (r.left < -1 || r.right > document.documentElement.clientWidth + 1) {
        add(name(el), "inside", `left ${round(r.left)} right ${round(r.right)} outside 0..${document.documentElement.clientWidth}`);
      }
    }

    tabs.forEach((a, i) => {
      for (const b of tabs.slice(i + 1)) {
        const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        // Two that share some height stand in one row; the others are in two, and `y` is how far apart, below 0.
        if (y > 0 && x > 0) add(name(a.el), "crossing", `overlaps ${name(b.el)} by ${round(x)}x${round(y)}px`);
        else if (y <= 0 && round(-y) < 6) add(name(a.el), "rows", `${round(-y)}px from the row of ${name(b.el)}, under 6px`);
      }
    });
    const line = list.getBoundingClientRect().bottom - px(getComputedStyle(list).borderBottomWidth);
    const room = round(line - Math.max(...tabs.map(({ r }) => r.bottom)));
    if (room < 6) add(label, "line", `the last row ends ${room}px above the line, under 6px`);
  }
  return out;
}

/** Where one tab stands on the page: its name, its left and top edges and its width, in px. */
export interface TabBox {
  readonly name: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

/** `tabs`: where each tab of the page stands, in their order. */
export function tabBoxes(): TabBox[] {
  return [...document.querySelectorAll('[role="tab"]')].map((el) => {
    const r = el.getBoundingClientRect();
    return { name: (el.textContent ?? "").trim(), left: r.left + scrollX, top: r.top + scrollY, width: r.width };
  });
}

/** `select-open`: what is wrong with the open list of the dropdown `field` finds. `above` wants it over the field, and `least` is the least height of an option in px. */
export function openListProblems({ field, above, least }: { readonly field: string; readonly above: boolean; readonly least: number }): Problem[] {
  const button = document.querySelector(field);
  const list = button?.nextElementSibling;
  if (button === null || !list?.matches(".k-select-list")) return [{ selector: field, detail: "missing" }];
  const f = button.getBoundingClientRect();
  const r = list.getBoundingClientRect();
  if (button.getAttribute("aria-expanded") !== "true" || r.width === 0 || r.height === 0) return [{ selector: field, detail: "its list is not open" }];
  const out: Problem[] = [];
  const add = (detail: string) => void out.push({ selector: `${field} + .k-select-list`, detail });
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) add(`from ${r.left},${r.top} to ${r.right},${r.bottom}, outside the window of ${innerWidth}x${innerHeight}`);
  if (r.width < f.width - 0.5) add(`${r.width}px wide, less than its field's ${f.width}px`);
  if (r.top < f.bottom && r.bottom > f.top) add(`from ${r.top}px to ${r.bottom}px covers its field, from ${f.top}px to ${f.bottom}px`);
  if (above && r.bottom > f.top) add(`from ${r.top}px, not above its field at ${f.top}px`);
  const marks = [...list.children].map((o) => (o.querySelector(".k-select-check > svg")?.getBoundingClientRect().width ?? 0) > 0);
  const chosen = [...list.children].map((o) => o.getAttribute("aria-selected") === "true");
  if (chosen.filter(Boolean).length !== 1 || marks.join() !== chosen.join()) add("the chosen option, and it alone, has no mark");
  for (const option of list.children) {
    const { height } = option.getBoundingClientRect();
    if (height < least) add(`"${option.textContent}" is ${height}px high, under ${least}px`);
  }
  return out;
}

/** `select-open`: a closed dropdown whose arrow is not as far from the right edge as its text from the left, or whose text does not end before the arrow. With `cut`, some label must be too long for its field. */
export function closedFieldProblems(cut: boolean): Problem[] {
  const out: Problem[] = [];
  const fields = [...document.querySelectorAll(".k-select")].filter((el) => el.getBoundingClientRect().width > 0);
  if (fields.length === 0) return [{ selector: ".k-select", detail: "none shows" }];
  let long = 0;
  for (const field of fields) {
    const add = (detail: string) => void out.push({ selector: `.k-select "${(field.textContent ?? "").slice(0, 40)}"`, detail });
    const text = field.querySelector(".k-select-text");
    const arrow = field.querySelector(".k-select-arrow")?.getBoundingClientRect();
    if (text === null || arrow === undefined) {
      add("has no text or no arrow");
      continue;
    }
    const box = field.getBoundingClientRect();
    const words = text.getBoundingClientRect();
    const [left, right] = [words.left - box.left, box.right - arrow.right];
    if (Math.abs(left - right) > 1) add(`its text is ${left}px from the left edge, its arrow ${right}px from the right one`);
    if (arrow.left - words.right < 7.5) add(`its text ends ${arrow.left - words.right}px before the arrow, not 8px`);
    if (text.scrollWidth <= text.clientWidth) continue;
    long++;
    const style = getComputedStyle(text);
    if (style.overflowX !== "hidden" || style.textOverflow !== "ellipsis") add("its long text is not cut with an ellipsis");
  }
  if (cut && long === 0) out.push({ selector: ".k-select", detail: "no label is too long for its field" });
  return out;
}
