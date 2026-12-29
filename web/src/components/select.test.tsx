// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chosen, optionsOf } from "../test-select";
import { Dialog, Select, type SelectOption, type SelectProps, SidePanel } from "./index";

/** Disabled ones at both ends and in the middle, so each key has one to skip. */
const OPTIONS: readonly SelectOption[] = [
  { value: "off", label: "Bare", disabled: true },
  { value: "a", label: "Alpha" },
  { value: "b1", label: "Beta one" },
  { value: "x", label: "Beta off", disabled: true },
  { value: "b2", label: "Beta two" },
  { value: "g", label: "Gamma" },
  { value: "z", label: "Zed", disabled: true },
];

const onChange = vi.fn<(value: string) => void>();
/** A Select that takes what is chosen, as a page's does. */
function Page({ initial = "b1", ...rest }: Partial<SelectProps> & { initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <Select
      label="Letter"
      options={OPTIONS}
      value={value}
      {...rest}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
    />
  );
}

const field = () => screen.getByRole<HTMLButtonElement>("combobox", { name: "Letter" });
const list = () => document.querySelector<HTMLElement>(".k-select-list")!;
const option = (value: string) => list().querySelector<HTMLElement>(`[data-value="${value}"]`)!;
const isOpen = () => {
  expect(list().hidden).toBe(field().getAttribute("aria-expanded") !== "true");
  return !list().hidden;
};
/** The active option's value, which the class and the button must agree on. */
const active = () => {
  const marked = [...list().querySelectorAll<HTMLElement>(".k-select-option-active")];
  expect(marked.map((o) => o.id)).toEqual([field().getAttribute("aria-activedescendant")].filter((id) => id !== null));
  return marked[0]?.dataset.value;
};
/** Presses a key; whether the browser may still act on it. */
const press = (key: string, more: KeyboardEventInit = {}) => fireEvent.keyDown(field(), { key, ...more });
const type = (text: string) => {
  for (const key of text) press(key);
};
const click = () => {
  fireEvent.pointerDown(field());
  fireEvent.click(field());
};
const toggled = (newState: string) => fireEvent(list(), Object.assign(new Event("toggle"), { newState }));
const calls = () => onChange.mock.calls.map(([value]) => value);

const showPopover = vi.fn();
const hidePopover = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  for (const [name, value] of Object.entries({ showPopover, hidePopover })) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, writable: true, value });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const mock of [onChange, showPopover, hidePopover]) mock.mockReset();
  for (const name of ["showPopover", "hidePopover"]) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
});

describe("the closed field", () => {
  it("is a button with the role combobox, its label, description, error, name and value", () => {
    render(<Page hint="Pick one" error="Required" name="letter" describedBy="more" className="mine" />);
    const button = field();
    expect([button.tagName, button.type, button.name, button.value, button.className]).toEqual(["BUTTON", "button", "letter", "b1", "k-input k-select"]);
    expect(button.getAttribute("aria-describedby")).toBe(`more ${button.id}-hint ${button.id}-error`);
    expect(button.getAttribute("aria-invalid")).toBe("true");
    expect(button.textContent).toBe("Beta one");
    expect(button.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(button.closest(".k-field")?.className).toBe("k-field mine");
    for (const name of ["aria-controls", "aria-activedescendant"]) expect(button.hasAttribute(name)).toBe(false);
    expect(isOpen()).toBe(false);
  });

  it("keeps its options in the page, hidden, right after the button", () => {
    render(<Page />);
    expect(field().nextElementSibling).toBe(list());
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(optionsOf(field())).toEqual(OPTIONS.map((o) => ({ disabled: false, ...o })));
  });

  it.each([
    ["nowhere", "nowhere"],
    ["", "Choose…"],
  ])("shows the value %j, which no option has, as %j, and opens with none chosen", (value, shown) => {
    render(<Page initial={value} />);
    expect(field().textContent).toBe(shown);
    press("Enter");
    expect(list().querySelector('[aria-selected="true"], .k-select-check > svg')).toBeNull();
    expect(active()).toBe("a");
  });

  it("shows the label of an option whose value is empty", () => {
    render(<Page initial="" options={[{ value: "", label: "All" }]} />);
    expect(field().textContent).toBe("All");
  });

  it("takes the focus from a press on its label, and does not open", () => {
    render(<Page />);
    fireEvent.click(screen.getByText("Letter"));
    expect(document.activeElement).toBe(field());
    expect(isOpen()).toBe(false);
  });

  it("does not open while it is disabled", () => {
    render(<Page disabled />);
    expect(field().disabled).toBe(true);
    click();
    expect(isOpen()).toBe(false);
  });

  it("shows markup in a label as text, closed and open", () => {
    const label = "<mark onclick=alert(1)>All</mark>";
    render(<Page initial="m" options={[{ value: "m", label }]} />);
    press("Enter");
    expect([field().textContent, option("m").textContent]).toEqual([label, label]);
    expect(document.querySelector("mark")).toBeNull();
  });
});

describe("the open list", () => {
  it("is a popover named by the label, whose options say which is chosen, active and disabled", () => {
    render(<Page />);
    click();
    expect(isOpen()).toBe(true);
    expect(showPopover).toHaveBeenCalledTimes(1);
    expect(list().getAttribute("popover")).toBe("auto");
    expect(screen.getByRole("listbox", { name: "Letter" })).toBe(list());
    expect(field().getAttribute("aria-controls")).toBe(list().id);
    expect(active()).toBe("b1");
    const marked = (is: (o: HTMLElement) => boolean) => [...list().querySelectorAll<HTMLElement>("li")].filter(is).map((o) => o.dataset.value);
    expect(marked((o) => o.getAttribute("aria-selected") === "true")).toEqual(["b1"]);
    expect(marked((o) => o.querySelector(".k-select-check > svg") !== null)).toEqual(["b1"]);
    expect(marked((o) => o.getAttribute("aria-disabled") === "true")).toEqual(["off", "x", "z"]);
  });

  it("gives the button the focus when a click opens it, without a scroll, so that Down and Escape work", () => {
    render(
      <>
        <button type="button">Beside</button>
        <Page />
      </>,
    );
    screen.getByRole("button", { name: "Beside" }).focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    click();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(field());
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(active()).toBe("b2");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(field());
    expect(calls()).toEqual([]);
  });

  it("keeps the focus on the button through a press inside the list", () => {
    render(<Page />);
    click();
    expect(fireEvent.mouseDown(option("a"))).toBe(false);
  });

  it("stands beside the field, at least as wide, never wider than the window less 8px on each side", () => {
    let width = 200;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches(".k-select-list") ? DOMRect.fromRect({ width: 240, height: 100 }) : DOMRect.fromRect({ x: 20, y: 50, width, height: 40 });
    });
    const { rerender } = render(<Page />);
    click();
    const { style } = list();
    expect([style.top, style.left, style.minWidth]).toEqual(["94px", "20px", "200px"]);
    // Placed again after a render.
    width = 5000;
    rerender(<Page hint="New" />);
    expect(style.minWidth).toBe(`${window.innerWidth - 16}px`);
  });

  it("brings the active option into sight on opening and on a key, never on a pointer move", () => {
    render(<Page />);
    const HEIGHT = 30;
    Object.defineProperty(list(), "clientHeight", { value: 60 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const index = [...list().children].indexOf(this);
      return index < 0 ? DOMRect.fromRect({ height: 60 }) : DOMRect.fromRect({ y: index * HEIGHT - list().scrollTop, height: HEIGHT });
    });
    click();
    expect(list().scrollTop).toBe(30);
    press("End");
    expect(list().scrollTop).toBe(120);
    fireEvent.pointerMove(option("a"));
    expect([active(), list().scrollTop]).toEqual(["a", 120]);
    press("ArrowDown");
    expect([active(), list().scrollTop]).toEqual(["b1", 60]);
    // A key that stays on the active option brings it back too, and leaves nothing for the next pointer move to do.
    for (const [key, there, top] of [["End", "g", 120], ["ArrowDown", "g", 120], ["Home", "a", 30], ["ArrowUp", "a", 30]] as const) {
      press(key);
      list().scrollTop = 75;
      press(key);
      expect([key, active(), list().scrollTop]).toEqual([key, there, top]);
      list().scrollTop = 75;
      fireEvent.pointerMove(option("b2"));
      expect([key, active(), list().scrollTop]).toEqual([key, "b2", 75]);
      press(key === "ArrowDown" ? "End" : key === "ArrowUp" ? "Home" : key);
    }
  });

  it("works where the browser has no popover", () => {
    for (const name of ["showPopover", "hidePopover"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, writable: true, value: undefined });
    render(<Page />);
    click();
    expect(isOpen()).toBe(true);
    press("Escape");
    expect(isOpen()).toBe(false);
  });

  it("closes on a press elsewhere where the browser has no popover, and listens for one only while it is open", () => {
    for (const name of ["showPopover", "hidePopover"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, writable: true, value: undefined });
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const presses = (spy: typeof added | typeof removed) => spy.mock.calls.filter(([type]) => type === "pointerdown").map(([, listener]) => listener);
    const { unmount } = render(<Page />);
    // React's own listeners, if any, are there before the list opens.
    added.mockClear();
    click();
    expect(presses(added)).toHaveLength(1);
    // A press in the list or on the field is not one elsewhere.
    fireEvent.pointerDown(option("b2"));
    fireEvent.pointerDown(field().querySelector(".k-select-text")!);
    expect([isOpen(), presses(removed)]).toEqual([true, []]);
    fireEvent.pointerDown(document.body);
    expect([isOpen(), calls()]).toEqual([false, []]);
    expect(presses(removed)).toEqual(presses(added));
    // The field still closes an open list on a second press, and a choice still counts.
    click();
    click();
    expect(isOpen()).toBe(false);
    click();
    fireEvent.pointerDown(option("b2"));
    fireEvent.click(option("b2"));
    expect([isOpen(), calls()]).toEqual([false, ["b2"]]);
    click();
    unmount();
    expect(presses(added)).toHaveLength(4);
    expect(presses(removed)).toEqual(presses(added));
  });

  it("leaves a press elsewhere to the popover where the browser has one", () => {
    const added = vi.spyOn(document, "addEventListener");
    render(<Page />);
    added.mockClear();
    click();
    expect(added.mock.calls.filter(([type]) => type === "pointerdown")).toEqual([]);
  });
});

describe("the keys on the closed field", () => {
  it.each(["Enter", " ", "ArrowDown", "ArrowUp"])("%j opens on the chosen option, and else on the first that is not disabled", (key) => {
    const { unmount } = render(<Page />);
    expect(press(key)).toBe(false);
    expect([isOpen(), active()]).toEqual([true, "b1"]);
    unmount();
    render(<Page initial="x" />);
    press(key);
    expect([isOpen(), active()]).toEqual([true, "a"]);
    expect(calls()).toEqual([]);
  });

  it("Home and End open on the first and the last that is not disabled", () => {
    render(<Page />);
    expect(press("Home")).toBe(false);
    expect([isOpen(), active()]).toEqual([true, "a"]);
    press("Escape");
    press("End");
    expect([isOpen(), active()]).toEqual([true, "g"]);
  });

  it("a character opens and goes to the next option that starts with it, whatever its case, past a disabled one", () => {
    render(<Page />);
    expect(press("B")).toBe(false);
    expect([isOpen(), active()]).toEqual([true, "b2"]);
    press("Escape");
    press("q");
    expect([isOpen(), active()]).toEqual([true, "b1"]);
  });

  it("leaves Escape, Tab, Page Down and a key with Ctrl, Meta or Alt alone", () => {
    const outer = vi.fn();
    render(
      <main onKeyDown={outer}>
        <Page />
      </main>,
    );
    const keys: Array<[string, KeyboardEventInit]> = [["Escape", {}], ["Tab", {}], ["PageDown", {}], ["a", { ctrlKey: true }], ["ArrowDown", { altKey: true }], ["Enter", { metaKey: true }]];
    for (const [key, more] of keys) expect(press(key, more), key).toBe(true);
    expect(outer).toHaveBeenCalledTimes(keys.length);
    expect(isOpen()).toBe(false);
  });
});

describe("the keys on the open list", () => {
  it.each(["Enter", " "])("%j chooses the active option once and closes; on the chosen one it only closes", (key) => {
    render(<Page />);
    press(key);
    press("ArrowDown");
    expect(press(key)).toBe(false);
    expect([isOpen(), calls(), chosen(field())]).toEqual([false, ["b2"], "b2"]);
    press(key);
    press(key);
    expect([isOpen(), calls()]).toEqual([false, ["b2"]]);
  });

  it("a key held down chooses nothing, and Space does not click the button as it comes up", () => {
    render(<Page />);
    press("Enter");
    expect(press("Enter", { repeat: true })).toBe(false);
    expect(isOpen()).toBe(true);
    expect(fireEvent.keyUp(field(), { key: " " })).toBe(false);
    expect(fireEvent.keyUp(field(), { key: "Enter" })).toBe(true);
  });

  it("Down and Up go to the next option that is not disabled, and stop at the ends", () => {
    render(<Page />);
    press("Enter");
    const walk = (key: string, times: number) =>
      Array.from({ length: times }, () => {
        press(key);
        return active();
      });
    expect(walk("ArrowDown", 3)).toEqual(["b2", "g", "g"]);
    expect(walk("ArrowUp", 4)).toEqual(["b2", "b1", "a", "a"]);
  });

  it("Home and End go to the first and the last that is not disabled, and Page Up and Page Down do nothing", () => {
    render(<Page />);
    press("Enter");
    press("End");
    expect(active()).toBe("g");
    expect([press("PageUp"), press("PageDown"), active()]).toEqual([false, false, "g"]);
    press("Home");
    expect(active()).toBe("a");
  });

  it("the same letter goes on to the next match, and round to the first", () => {
    render(<Page />);
    press("Enter");
    press("b");
    expect(active()).toBe("b2");
    press("b");
    expect(active()).toBe("b1");
  });

  it("a text typed within 500 ms finds its option, its space with it; after that Space chooses", () => {
    render(<Page initial="a" />);
    press("Enter");
    type("beta t");
    expect([isOpen(), active()]).toEqual([true, "b2"]);
    act(() => vi.advanceTimersByTime(499));
    press("w");
    expect(active()).toBe("b2");
    act(() => vi.advanceTimersByTime(500));
    press("g");
    expect(active()).toBe("g");
    act(() => vi.advanceTimersByTime(500));
    press(" ");
    expect([isOpen(), calls()]).toEqual([false, ["g"]]);
  });

  it("a disabled option is not found by its text", () => {
    render(<Page />);
    press("Enter");
    press("z");
    expect(active()).toBe("b1");
  });

  it("leaves a key with Ctrl, Meta or Alt alone", () => {
    render(<Page />);
    press("Enter");
    for (const more of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) for (const key of ["Enter", "ArrowDown", "g"]) expect(press(key, more)).toBe(true);
    expect([isOpen(), active(), calls()]).toEqual([true, "b1", []]);
  });

  it("Tab closes without a change and moves on", () => {
    render(<Page />);
    press("Enter");
    press("ArrowDown");
    expect(press("Tab")).toBe(true);
    expect([isOpen(), calls()]).toEqual([false, []]);
  });

  it("with every option disabled, no key chooses", () => {
    render(<Page initial="" options={[{ value: "a", label: "Alpha", disabled: true }]} />);
    press("Enter");
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "a"]) press(key);
    expect([isOpen(), active()]).toEqual([true, undefined]);
    press("Enter");
    expect([isOpen(), calls()]).toEqual([false, []]);
  });
});

describe("Escape in what holds the field", () => {
  it.each<[string, (onClose: () => void, children: ReactNode) => ReactNode]>([
    ["Dialog", (onClose, children) => <Dialog open title="Ticket" onClose={onClose}>{children}</Dialog>],
    ["SidePanel", (onClose, children) => <SidePanel title="Ticket" onClose={onClose}>{children}</SidePanel>],
  ])("closes only the list in a %s", (name, holder) => {
    const onClose = vi.fn();
    render(holder(onClose, <Page />));
    press("Enter");
    expect(press("Escape")).toBe(false);
    expect([isOpen(), calls()]).toEqual([false, []]);
    expect(onClose).not.toHaveBeenCalled();
    // The next one is the dialog's own; a side panel leaves a field's Escape alone, as before.
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(name === "Dialog" ? 1 : 0);
  });
});

describe("the pointer", () => {
  it("chooses an option with a click, and closes; the chosen one again changes nothing", () => {
    render(<Page />);
    click();
    fireEvent.click(option("g"));
    expect([isOpen(), calls(), field().textContent]).toEqual([false, ["g"], "Gamma"]);
    click();
    fireEvent.click(option("g"));
    expect([isOpen(), calls()]).toEqual([false, ["g"]]);
  });

  it("does nothing on a disabled option", () => {
    render(<Page />);
    click();
    fireEvent.pointerMove(option("x"));
    fireEvent.click(option("x"));
    expect([isOpen(), active(), calls()]).toEqual([true, "b1", []]);
  });

  it("makes the option it moves over the only active one, and not the one that comes under it", () => {
    render(<Page />);
    click();
    fireEvent.pointerEnter(option("g"));
    fireEvent.pointerOver(option("g"));
    expect(active()).toBe("b1");
    fireEvent.pointerMove(option("g"));
    expect(active()).toBe("g");
  });

  it("closes with a press elsewhere, without a change", () => {
    render(<Page />);
    click();
    toggled("open");
    expect(isOpen()).toBe(true);
    toggled("closed");
    expect([isOpen(), calls()]).toEqual([false, []]);
  });

  it("closes with a press on the open field, which does not open it again, and opens with the next", () => {
    render(<Page />);
    click();
    fireEvent.pointerDown(field());
    toggled("closed");
    fireEvent.click(field());
    expect(isOpen()).toBe(false);
    click();
    expect(isOpen()).toBe(true);
    // Where the browser closes nothing by itself.
    click();
    expect(isOpen()).toBe(false);
  });

  it("opens with a screen reader's click after a press that ended without one", () => {
    render(<Page />);
    click();
    fireEvent.pointerDown(field());
    toggled("closed");
    fireEvent.pointerCancel(field());
    fireEvent.click(field());
    expect(isOpen()).toBe(true);
  });
});

describe("what changes around an open list", () => {
  it("closes on a scroll of the window or of a box that holds the field, not on another's or its own", () => {
    render(
      <>
        <div data-testid="around">
          <Page />
        </div>
        <div data-testid="beside" />
      </>,
    );
    click();
    fireEvent.scroll(list());
    fireEvent.scroll(screen.getByTestId("beside"));
    expect(isOpen()).toBe(true);
    for (const box of [screen.getByTestId("around"), document, window]) {
      if (!isOpen()) click();
      fireEvent.scroll(box);
      expect(isOpen()).toBe(false);
    }
    expect(calls()).toEqual([]);
  });

  it("closes on a new window size", () => {
    render(<Page />);
    click();
    fireEvent(window, new Event("resize"));
    expect(isOpen()).toBe(false);
  });

  it("closes when it is disabled, and stays closed after", () => {
    const { rerender } = render(<Page />);
    click();
    rerender(<Page disabled />);
    expect(isOpen()).toBe(false);
    expect(hidePopover).toHaveBeenCalledTimes(1);
    rerender(<Page />);
    expect(isOpen()).toBe(false);
  });

  it("keeps the active option by its value, and takes the chosen one, then the first that is not disabled, once it is gone or disabled", () => {
    const { rerender } = render(<Page />);
    click();
    press("End");
    rerender(<Page options={OPTIONS.map((o) => ({ ...o }))} />);
    expect([isOpen(), active()]).toEqual([true, "g"]);
    rerender(<Page options={[{ value: "new", label: "New" }, ...OPTIONS]} />);
    expect(active()).toBe("g");
    rerender(<Page options={OPTIONS.map((o) => (o.value === "g" ? { ...o, disabled: true } : o))} />);
    expect(active()).toBe("b1");
    // It does not go back by itself.
    rerender(<Page />);
    expect(active()).toBe("b1");
    rerender(<Page options={OPTIONS.filter((o) => o.value !== "b1")} />);
    expect(active()).toBe("a");
    expect([isOpen(), calls(), showPopover.mock.calls.length]).toEqual([true, [], 1]);
  });
});
