// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ComponentGallery, DEMOS, LONG_REF, missingDemos, SHOWN_WITH } from "./design-components";

afterEach(cleanup);

/** Goal 3 of klyro-sh/klyro#203: each component's states, in order. */
const STATES: Record<string, string[]> = {
  Button: ["default", "secondary", "danger", "text", "text danger", "small", "hover", "focus", "disabled", "loading"],
  IconButton: ["default", "small", "hover", "focus", "pressed", "disabled"],
  TextField: ["default", "hint", "focus", "disabled", "error", "label hidden", "multiline"],
  Select: ["default", "focus", "disabled", "error", "long label", "open"],
  NumberField: ["default", "focus", "at an end", "disabled", "error"],
  Checkbox: ["default", "checked", "focus", "disabled"],
  Toggle: ["default", "checked", "focus", "disabled"],
  ListField: ["empty", "items", "choices", "error", "disabled"],
  Badge: ["neutral", "accent", "good", "warn", "bad"],
  Card: ["default", "untitled"],
  Table: ["default", "empty"],
  EmptyState: ["default"],
  LoadingState: ["loading"],
  ErrorState: ["error", "no retry"],
  FactList: ["default"],
  Banner: ["default", "no action"],
  SaveBar: ["default", "loading", "several", "not valid"],
  LinkButton: ["new tab", "small", "app", "hover", "focus"],
  LinkRow: ["app", "new tab", "hover", "focus", "unsafe"],
  ListDetail: ["nothing chosen", "chosen", "panel closed", "panel open"],
  ListRow: ["default", "status", "dots", "chosen", "hover", "focus", "disabled"],
  SidePanel: ["default"],
  Dialog: ["default"],
  Menu: ["default", "icon", "hints", "focus"],
  Tabs: ["default", "hover", "focus"],
  ToastHost: ["default"],
};

describe("the component registry", () => {
  it("has a demo or a SHOWN_WITH entry for every export of the index, and nothing else", async () => {
    const names = Object.keys(await import("../components"));
    expect(names.length).toBeGreaterThanOrEqual(18);
    expect(missingDemos(names)).toEqual([]);
    for (const key of [...Object.keys(DEMOS), ...Object.keys(SHOWN_WITH)]) expect(names, key).toContain(key);
    for (const shownBy of Object.values(SHOWN_WITH)) expect(Object.hasOwn(DEMOS, shownBy), shownBy).toBe(true);
  });

  it("names what lacks a demo, in order, and finds no object's own key", () => {
    expect(missingDemos(["Button", "Nope", "useToast"])).toEqual(["Nope"]);
    expect(missingDemos(["constructor"])).toEqual(["constructor"]);
    expect(missingDemos(["toString", "__proto__"])).toEqual(["toString", "__proto__"]);
  });

  it("lists exactly the states of each component, in order", () => {
    expect(Object.fromEntries(Object.entries(DEMOS).map(([name, demos]) => [name, demos.map((d) => d.state)]))).toEqual(STATES);
  });
});

/** The gallery's section for one export. */
function sectionFor(name: string): HTMLElement {
  const heading = [...document.querySelectorAll("section.design-component > h3")].find((h) => h.textContent === name);
  return heading?.parentElement as HTMLElement;
}

/** The figure of one state, by its caption. */
function figureFor(name: string, state: string): HTMLElement {
  const figures = [...sectionFor(name).querySelectorAll("figure.design-demo")];
  return figures.find((f) => f.querySelector("figcaption")?.textContent === state) as HTMLElement;
}

describe("the gallery", () => {
  it("shows one section per demo, none for a helper, and no missing demo", () => {
    render(<ComponentGallery />);
    const headings = [...document.querySelectorAll("section.design-component > h3")].map((h) => h.textContent);
    expect(headings).toEqual(Object.keys(DEMOS).sort());
    expect(headings).not.toContain("placePopover");
    expect(headings).not.toContain("useToast");
    expect(headings).not.toContain("useChosen");
    expect(screen.queryByText(/No demo for/)).toBeNull();
  });

  it("shows each state as its figure says", () => {
    render(<ComponentGallery />);
    for (const [name, demos] of Object.entries(DEMOS)) {
      for (const { state } of demos) {
        const figure = figureFor(name, state);
        const where = `${name} ${state}`;
        expect(figure, where).toBeDefined();
        const has = (selector: string) => figure.querySelector(selector) !== null;
        if (state === "hover") expect(has(".k-demo-hover"), where).toBe(true);
        if (state === "focus") expect(has(".k-demo-focus"), where).toBe(true);
        if (state !== "hover" && state !== "focus") expect(has(".k-demo-hover, .k-demo-focus"), where).toBe(false);
        if (state === "disabled") {
          const controls = [...figure.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, .k-select, textarea")];
          expect(controls.some((c) => c.disabled) || has('[aria-disabled="true"]'), where).toBe(true);
        }
        if (state === "error") expect(has('[aria-invalid="true"], [role="alert"]'), where).toBe(true);
        if (state === "loading") {
          const status = figure.querySelector('[role="status"]');
          expect(has('[aria-busy="true"]') || status?.textContent === "Loading…", where).toBe(true);
        }
        if (state === "pressed") expect(has('[aria-pressed="true"]'), where).toBe(true);
        if (state === "checked") expect([...figure.querySelectorAll("input")].some((i) => i.checked), where).toBe(true);
        if (state === "multiline") expect(has("textarea"), where).toBe(true);
        if (name === "Badge") expect(has(`.k-badge-${state}`), where).toBe(true);
      }
    }
    expect(figureFor("Checkbox", "default").querySelector("input")?.checked).toBe(false);
    const dataRows = (figure: HTMLElement) => figure.querySelectorAll("tbody tr td:not([colspan])").length;
    expect(dataRows(figureFor("Table", "default"))).toBe(4);
    expect(dataRows(figureFor("Table", "empty"))).toBe(0);
    expect(figureFor("Table", "empty").textContent).toContain("Nothing here");
    expect(within(figureFor("ErrorState", "error")).queryByRole("button", { name: "Try again" })).not.toBeNull();
    expect(within(figureFor("ErrorState", "no retry")).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("gives the facts, banner, list with detail and save bar demos the gallery's whole row, and no other", () => {
    render(<ComponentGallery />);
    const wide = [...document.querySelectorAll("figure.design-demo-wide")].map((f) => `${f.closest("section")?.querySelector("h3")?.textContent} ${f.querySelector("figcaption")?.textContent}`);
    expect(wide).toEqual(["Banner default", "Banner no action", "FactList default", "ListDetail nothing chosen", "ListDetail chosen", "ListDetail panel closed", "ListDetail panel open", "SaveBar default", "SaveBar loading", "SaveBar several", "SaveBar not valid"]);
  });

  it("puts an unbroken 60-character ref in every text of each new part's first state", () => {
    render(<ComponentGallery />);
    expect(LONG_REF).toMatch(/^\S{60}$/);
    const holds = (name: string, state: string, selector: string) => [...figureFor(name, state).querySelectorAll(selector)].some((e) => e.textContent?.includes(LONG_REF));
    for (const [name, state, selector] of [
      ["FactList", "default", "dt"],
      ["FactList", "default", "dd"],
      ["LinkRow", "app", ".k-link-row-label"],
      ["LinkRow", "app", ".k-link-row-value"],
      ["Banner", "default", "h3"],
      ["Banner", "default", "p"],
      ["SaveBar", "default", "p:first-child"],
      ["SaveBar", "default", "code"],
      ["ListRow", "default", ".k-row-title"],
      ["ListRow", "default", ".k-row-meta"],
      ["ListDetail", "nothing chosen", ".k-row-title"],
      ["ListDetail", "nothing chosen", ".k-row-meta"],
      ["ListDetail", "chosen", ".k-list-detail-item p"],
      ["ListDetail", "panel open", ".k-side-panel p"],
      ["SidePanel", "default", "h3"],
      ["SidePanel", "default", "p"],
    ] as const) {
      expect(holds(name, state, selector), `${name} ${selector}`).toBe(true);
    }
  });

  it("shows a dropdown's list open in the page, with a chosen, an active and a disabled option, and does nothing on a click", () => {
    render(<ComponentGallery />);
    const list = within(figureFor("Select", "open")).getByRole("listbox", { name: "Priority (open)" });
    expect([list.hasAttribute("popover"), list.hasAttribute("hidden")]).toEqual([false, false]);
    expect([...list.querySelectorAll('[aria-selected="true"]')].map((o) => o.textContent)).toEqual(["Low"]);
    expect([...list.querySelectorAll(".k-select-option-active")].map((o) => o.textContent)).toEqual(["High"]);
    expect([...list.querySelectorAll('[aria-disabled="true"]')].map((o) => o.textContent)).toEqual(["No priority"]);
    const before = list.outerHTML;
    for (const option of list.children) fireEvent.click(option);
    expect(list.outerHTML).toBe(before);
    expect(figureFor("Select", "long label").querySelector(".k-select")?.textContent).toContain(LONG_REF);
  });

  it("gives every field its own label", () => {
    render(<ComponentGallery />);
    const labels = [...document.querySelectorAll("label")].map((l) => l.textContent);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).toContain("Title (error)");
  });

  it("opens nothing until a trigger is pressed", () => {
    render(<ComponentGallery />);
    expect(document.querySelector("dialog")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.querySelector(".k-toast")).toBeNull();
  });

  it("holds a checkbox's and a tab's value, so they work when clicked", () => {
    render(<ComponentGallery />);
    const box = within(figureFor("Checkbox", "default")).getByRole("checkbox");
    fireEvent.click(box);
    expect((box as HTMLInputElement).checked).toBe(true);
    const tabs = within(figureFor("Tabs", "default"));
    expect(tabs.getByRole("tab", { selected: true }).textContent).toBe("Second");
    fireEvent.click(tabs.getByRole("tab", { name: "Third" }));
    expect(tabs.getByRole("tab", { selected: true }).textContent).toBe("Third");
  });

  it("shows three rows in each list, each dot, and an item only where its state says one is open", () => {
    render(<ComponentGallery />);
    const shown = (state: string) => {
      const figure = figureFor("ListDetail", state);
      return { rows: figure.querySelectorAll(".k-row").length, open: figure.querySelector(".k-list-detail-open") !== null, panel: figure.querySelector("aside") !== null };
    };
    expect(shown("nothing chosen")).toEqual({ rows: 3, open: false, panel: false });
    expect(shown("chosen")).toEqual({ rows: 3, open: true, panel: false });
    expect(shown("panel closed")).toEqual({ rows: 3, open: false, panel: false });
    expect(shown("panel open")).toEqual({ rows: 3, open: true, panel: true });
    for (const dot of ["good", "warn", "bad", "idle"]) expect(figureFor("ListRow", "dots").querySelector(`.k-row-dot-${dot}`), dot).not.toBeNull();
  });

  it("keeps the first list's choice in the address, and opens nothing for an unknown id", () => {
    history.replaceState(null, "", "/design?design-item=nope");
    try {
      render(<ComponentGallery />);
      const figure = figureFor("ListDetail", "nothing chosen");
      expect(figure.querySelector(".k-list-detail-open")).toBeNull();
      fireEvent.click(figure.querySelectorAll(".k-row")[1] as Element);
      expect(figure.querySelector(".k-list-detail-open")).not.toBeNull();
      expect(location.search).toBe("?design-item=clerk");
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("opens the dialog from its button, and Cancel closes it", () => {
    render(<ComponentGallery />);
    fireEvent.click(screen.getByRole("button", { name: "Open the dialog" }));
    const dialog = screen.getByRole("dialog", { name: "Rename the track" });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the menu from its trigger, with three items, one disabled, and a choice shows a toast", () => {
    render(<ComponentGallery />);
    fireEvent.click(within(figureFor("Menu", "default")).getByRole("button", { name: "Actions" }));
    const menu = screen.getByRole("menu", { name: "Actions" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.getAttribute("aria-disabled") === "true")).toHaveLength(1);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pause" }));
    expect(document.querySelector(".k-toast-region")?.textContent).toContain("Pause chosen");
  });

  it("shows a toast of the tone its button names", () => {
    render(<ComponentGallery />);
    fireEvent.click(screen.getByRole("button", { name: "Show good toast" }));
    expect(document.querySelector(".k-toast-region .k-toast-good")).not.toBeNull();
  });
});
