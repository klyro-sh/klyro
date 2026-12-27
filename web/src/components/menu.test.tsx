// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AnchorRect, Dialog, Menu, type MenuItem, placePopover, type Size } from "./index";

const PHONE: Size = { width: 360, height: 640 };
const DESKTOP: Size = { width: 1280, height: 800 };
const anchor = (top: number, left: number): AnchorRect => ({ top, left, width: 40, height: 30 });

describe("placePopover", () => {
  it("goes below the anchor, aligned to its left edge, by default", () => {
    expect(placePopover(anchor(20, 20), { width: 200, height: 150 }, PHONE)).toEqual({ top: 54, left: 20, side: "below" });
  });

  it("goes above the anchor near the viewport's bottom", () => {
    expect(placePopover(anchor(580, 20), { width: 200, height: 150 }, PHONE)).toEqual({ top: 426, left: 20, side: "above" });
  });

  it("aligns its right edge to the anchor's near the viewport's right edge", () => {
    // The anchor's right edge is at 350; the panel's left is 350 - 200.
    expect(placePopover(anchor(20, 310), { width: 200, height: 150 }, PHONE)).toEqual({ top: 54, left: 150, side: "below" });
  });

  it("clamps to EDGE when neither side fits", () => {
    expect(placePopover(anchor(340, 20), { width: 200, height: 600 }, PHONE)).toEqual({ top: 8, left: 20, side: "above" });
    expect(placePopover(anchor(300, 20), { width: 400, height: 700 }, PHONE)).toEqual({ top: 8, left: 8, side: "below" });
  });

  it("keeps every panel up to 280x300 inside the viewport less 8px, wherever the anchor is", () => {
    for (const viewport of [PHONE, DESKTOP]) {
      for (let top = 0; top <= viewport.height; top += 20) {
        for (let left = 0; left <= viewport.width; left += 20) {
          for (const width of [40, 160, 280]) {
            for (const height of [40, 170, 300]) {
              const at = { top, left, width: 32, height: 28 };
              const p = placePopover(at, { width, height }, viewport);
              const where = JSON.stringify({ viewport, at, width, height, p });
              expect(p.top, where).toBeGreaterThanOrEqual(8);
              expect(p.left, where).toBeGreaterThanOrEqual(8);
              expect(p.top + height, where).toBeLessThanOrEqual(viewport.height - 8);
              expect(p.left + width, where).toBeLessThanOrEqual(viewport.width - 8);
            }
          }
        }
      }
    }
  });
});

const SHOW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "showPopover");
let showPopover: ReturnType<typeof vi.fn>;

beforeEach(() => {
  showPopover = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "showPopover", { configurable: true, writable: true, value: showPopover });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (SHOW === undefined) delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
  else Object.defineProperty(HTMLElement.prototype, "showPopover", SHOW);
});

function items(overrides: Partial<Record<number, Partial<MenuItem>>> = {}): MenuItem[] {
  return ["Pause", "Resume", "Stop", "Remove"].map((label, i) => ({ label, onSelect: vi.fn(), ...overrides[i] }));
}

const trigger = () => screen.getByRole("button", { name: "Actions" });
const item = (name: string) => screen.getByRole("menuitem", { name });
const openMenu = () => fireEvent.click(trigger());

describe("Menu", () => {
  it("opens on a trigger click: shows the popover, a menu named by its label with one item each, and focuses the first enabled item", () => {
    render(<Menu label="Actions" items={items({ 0: { disabled: true } })} />);
    expect(trigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().hasAttribute("aria-controls")).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
    openMenu();
    expect(showPopover).toHaveBeenCalledTimes(1);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(menu.className).toBe("k-menu");
    expect(menu.getAttribute("popover")).toBe("auto");
    expect(trigger().getAttribute("aria-controls")).toBe(menu.id);
    expect(screen.getAllByRole("menuitem")).toHaveLength(4);
    expect(document.activeElement).toBe(item("Resume"));
  });

  it("takes another accessible name for the trigger and the menu, and still shows the label", () => {
    const { unmount } = render(<Menu label="Options" accessibleName="Options for Portal" items={items()} />);
    const trigger = screen.getByRole("button", { name: "Options for Portal" });
    expect(trigger.textContent).toBe("Options");
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Options for Portal" })).toBeDefined();
    unmount();
    render(<Menu label="Options" accessibleName="Options for Portal" icon="⋯" items={items()} />);
    expect(screen.getByRole("button", { name: "Options for Portal" })).toBeDefined();
  });

  it("shows the label on a secondary small Button without an icon, and an IconButton with one", () => {
    const { unmount } = render(<Menu label="Actions" items={items()} />);
    expect(trigger().className).toBe("k-button k-button-secondary k-button-sm");
    expect(trigger().textContent).toBe("Actions");
    unmount();
    render(<Menu label="Actions" icon="⋯" items={items()} className="row-menu" />);
    expect(trigger().className).toBe("k-icon-button");
    expect(trigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger().parentElement?.className).toBe("k-menu-root row-menu");
  });

  it("marks a danger item", () => {
    render(<Menu label="Actions" items={items({ 3: { tone: "danger" } })} />);
    openMenu();
    expect(item("Remove").className).toBe("k-menu-item k-menu-item-danger");
    expect(item("Stop").className).toBe("k-menu-item");
  });

  it("shows an item's hint as its description, not in its name, and moves over it as before", () => {
    render(<Menu label="Actions" items={items({ 0: { hint: "Starts no new worker." }, 2: { hint: "Ends it." } })} />);
    openMenu();
    const described = (name: string) => document.getElementById(item(name).getAttribute("aria-describedby") ?? "")?.textContent;
    expect([described("Pause"), described("Stop")]).toEqual(["Starts no new worker.", "Ends it."]);
    expect(item("Pause").querySelector(".k-menu-item-hint")?.textContent).toBe("Starts no new worker.");
    expect(item("Resume").outerHTML).toBe('<button type="button" role="menuitem" class="k-menu-item">Resume</button>');
    expect(document.activeElement).toBe(item("Pause"));
    for (const [key, name] of [["ArrowDown", "Resume"], ["ArrowDown", "Stop"], ["End", "Remove"], ["ArrowDown", "Pause"], ["ArrowUp", "Remove"], ["Home", "Pause"]] as const) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key });
      expect(document.activeElement, key).toBe(item(name));
    }
  });

  it("places the panel inside the window from the trigger's and the panel's rectangles", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (this.classList.contains("k-menu")) return DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 150 });
      return DOMRect.fromRect({ x: w - 48, y: h - 38, width: 40, height: 30 });
    });
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    const menu = screen.getByRole("menu");
    const at = { top: menu.style.top, left: menu.style.left };
    const top = Number.parseFloat(at.top);
    const left = Number.parseFloat(at.left);
    expect(at.top).toMatch(/px$/);
    expect(at.left).toMatch(/px$/);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top + 150).toBeLessThanOrEqual(window.innerHeight);
    expect(left + 200).toBeLessThanOrEqual(window.innerWidth);
    expect(top + 150).toBeLessThanOrEqual(window.innerHeight - 38);
  });

  it("moves focus over enabled items with ArrowDown, ArrowUp, Home and End, wrapping", () => {
    render(<Menu label="Actions" items={items({ 2: { disabled: true } })} />);
    openMenu();
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(item("Pause"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Resume"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Remove"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Pause"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item("Remove"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(document.activeElement).toBe(item("Pause"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(item("Remove"));
    expect(menu.isConnected).toBe(true);
  });

  it("calls an item's onSelect once on click, closes and focuses the trigger", () => {
    const list = items();
    render(<Menu label="Actions" items={list} />);
    openMenu();
    fireEvent.click(item("Stop"));
    expect(list[2]?.onSelect).toHaveBeenCalledTimes(1);
    expect(list[0]?.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on Escape and focuses the trigger", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    fireEvent.keyDown(item("Pause"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on a light dismiss (toggle to closed) and focuses the trigger", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    const opened = new Event("toggle");
    Object.defineProperty(opened, "newState", { value: "open" });
    fireEvent(screen.getByRole("menu"), opened);
    expect(screen.queryByRole("menu")).not.toBeNull();
    const toggle = new Event("toggle");
    Object.defineProperty(toggle, "newState", { value: "closed" });
    fireEvent(screen.getByRole("menu"), toggle);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("leaves focus where a click outside put it on a light dismiss", () => {
    const outside = document.createElement("input");
    document.body.append(outside);
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    outside.focus();
    const toggle = new Event("toggle");
    Object.defineProperty(toggle, "newState", { value: "closed" });
    fireEvent(screen.getByRole("menu"), toggle);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("does not reopen when a trigger press caused the light dismiss", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    fireEvent.pointerDown(trigger());
    const toggle = new Event("toggle");
    Object.defineProperty(toggle, "newState", { value: "closed" });
    fireEvent(screen.getByRole("menu"), toggle);
    fireEvent.click(trigger());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    fireEvent.pointerDown(trigger());
    fireEvent.click(trigger());
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  it("opens on a keyboard click after a press that ended without a click", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    fireEvent.pointerDown(trigger());
    const toggle = new Event("toggle");
    Object.defineProperty(toggle, "newState", { value: "closed" });
    fireEvent(screen.getByRole("menu"), toggle);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(trigger(), { key: "Enter" });
    fireEvent.click(trigger());
    expect(screen.queryByRole("menu")).not.toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });

  it("closes only itself on Escape inside a Dialog", () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="Ticket" onClose={onClose}>
        <Menu label="Actions" items={items()} />
      </Dialog>,
    );
    openMenu();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    fireEvent(item("Pause"), escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Ticket" })).not.toBeNull();
  });

  it("closes on a second trigger click", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    openMenu();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Tab without preventing it, so focus moves on", () => {
    render(<Menu label="Actions" items={items()} />);
    openMenu();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    fireEvent(item("Pause"), tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("with every item disabled, focuses the first item, ignores arrows, and selects nothing", () => {
    const list = items({ 0: { disabled: true }, 1: { disabled: true }, 2: { disabled: true }, 3: { disabled: true } });
    render(<Menu label="Actions" items={list} />);
    openMenu();
    expect(document.activeElement).toBe(item("Pause"));
    fireEvent.keyDown(item("Pause"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Pause"));
    expect(item("Pause").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item("Pause"));
    expect(list[0]?.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  it("stays on the trigger when there are no items", () => {
    render(<Menu label="Actions" items={[]} />);
    trigger().focus();
    openMenu();
    expect(screen.getByRole("menu")).not.toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("still opens and places itself without showPopover", () => {
    Object.defineProperty(HTMLElement.prototype, "showPopover", { configurable: true, writable: true, value: undefined });
    render(<Menu label="Actions" items={items()} />);
    expect(() => openMenu()).not.toThrow();
    expect(screen.getByRole("menu")).not.toBeNull();
    expect(screen.getByRole("menu").style.top).toMatch(/px$/);
    expect(document.activeElement).toBe(item("Pause"));
  });
});
