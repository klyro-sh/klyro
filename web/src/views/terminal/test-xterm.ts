/** A stand-in for xterm.js, which needs a real browser's layout: it keeps the options it was given, and a suite resizes it. */
type Size = { cols: number; rows: number };

export class FakeTerminal {
  options: Record<string, unknown>;
  cols = 80;
  rows = 24;
  /** What xterm takes the keys through: a suite gives it the focus and takes it away. */
  readonly textarea = document.createElement("textarea");
  modes = { applicationCursorKeysMode: false };
  private readonly onSize = new Set<(size: Size) => void>();
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    made.push(this);
  }
  /** Changes the size, as the fit addon does when the page's layout changes. */
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    for (const fn of this.onSize) fn({ cols, rows });
  }
  loadAddon() {}
  open(parent: HTMLElement) {
    parent.append(this.textarea);
  }
  attachCustomKeyEventHandler() {}
  onData() {
    return { dispose() {} };
  }
  onBinary() {
    return { dispose() {} };
  }
  onResize(fn: (size: Size) => void) {
    this.onSize.add(fn);
    return { dispose: () => void this.onSize.delete(fn) };
  }
  write() {}
  reset() {}
  blur() {
    this.textarea.blur();
  }
  focus() {
    this.textarea.focus();
  }
  dispose() {
    this.textarea.remove();
  }
}

/** The terminals made so far; a suite empties it before each test. */
export const made: FakeTerminal[] = [];

// What each vi.mock factory answers: vi.mock itself is hoisted, so every suite calls it.
export const xterm = { Terminal: FakeTerminal };
export const addonFit = { FitAddon: class { proposeDimensions() { return fits.size; } } };
/** What the box has room for, as the fit addon measures it; undefined while nothing is laid out. */
export const fits: { size: Size | undefined } = { size: undefined };
export const addonSearch = { SearchAddon: class { findNext() {} findPrevious() {} } };
export const addonWebLinks = { WebLinksAddon: class {} };
