// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListField, type ListFieldProps } from "./index";
import { choose, optionsOf } from "../test-select";

afterEach(cleanup);

const LABEL = "Allowed hosts";
const ADD = `Add to ${LABEL}`;
const CHOICES = [
  { value: "a", label: "A" },
  { value: "b", label: "B" },
  { value: "c", label: "C" },
] as const;

type Props = Partial<ListFieldProps>;

function renderList(props: Props = {}) {
  const onChange = vi.fn<(items: string[]) => void>();
  const view = render(<ListField label={LABEL} items={["github.com"]} onChange={onChange} {...props} />);
  return { onChange, ...view };
}

/** A parent that keeps the items, as a view would. */
function Stateful({ initial, ...rest }: Omit<Props, "items" | "onChange"> & { initial: string[] }) {
  const [items, setItems] = useState(initial);
  return <ListField label={LABEL} {...rest} items={items} onChange={setItems} />;
}

const status = () => screen.getByRole("status").textContent;
const input = () => screen.getByLabelText(ADD) as HTMLInputElement;
const addButton = () => screen.getByRole("button", { name: "Add" });
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const enter = () => fireEvent.keyDown(input(), { key: "Enter" });

/** The text of each element the control's aria-describedby names. */
function describedBy(control: HTMLElement): string[] {
  return (control.getAttribute("aria-describedby") ?? "").split(" ").filter((s) => s !== "").map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);
}

describe("adding", () => {
  it("trims the draft, calls onChange once, clears the field and announces the item", () => {
    const { onChange } = renderList();
    type(" example.com ");
    fireEvent.click(addButton());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(["github.com", "example.com"]);
    expect(input().value).toBe("");
    expect(status()).toBe("Added example.com.");
  });

  it("shows an item's hidden characters as codes, in its text and its Remove button, and gives them back as they came", () => {
    const hidden = `a${String.fromCharCode(0x202e)}b${String.fromCharCode(0x200b)}.example`;
    const { onChange } = renderList({ items: [hidden, "github.com"] });
    expect(screen.getByText("a\\u202eb\\u200b.example")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove a\\u202eb\\u200b.example" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove github.com" }));
    expect(onChange).toHaveBeenCalledWith([hidden]);
  });

  it("adds on Enter without submitting an enclosing form", () => {
    const onChange = vi.fn();
    const submit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <form onSubmit={submit}>
        <ListField label={LABEL} items={["github.com"]} onChange={onChange} />
      </form>,
    );
    type(" example.com ");
    enter();
    expect(onChange).toHaveBeenCalledWith(["github.com", "example.com"]);
    expect(submit).not.toHaveBeenCalled();
  });

  const refusals: Array<[string, string, string]> = [
    ["an empty draft", "", "Enter an item."],
    ["a blank draft", "   ", "Enter an item."],
    ["a duplicate", " github.com ", "github.com is already in the list."],
    ["a draft validate refuses", "bad host", "Must be a host, with no spaces."],
  ];
  const validate = (item: string) => (item.includes(" ") ? "Must be a host, with no spaces." : undefined);

  for (const [what, draft, message] of refusals) {
    for (const how of ["Add", "Enter"] as const) {
      it(`refuses ${what} on ${how}, shows why, announces it and calls nothing`, () => {
        const { onChange } = renderList({ validate });
        type(draft);
        if (how === "Add") fireEvent.click(addButton());
        else enter();
        expect(onChange).not.toHaveBeenCalled();
        expect(input().getAttribute("aria-invalid")).toBe("true");
        expect(describedBy(input())).toContain(message);
        expect(status()).toBe(message);
        type("x");
        expect(input().getAttribute("aria-invalid")).toBeNull();
      });
    }
  }

  it("calls validate only for a new, non-empty item, with the trimmed text", () => {
    const check = vi.fn(() => undefined);
    const { onChange } = renderList({ validate: check });
    type("  ");
    fireEvent.click(addButton());
    type("github.com");
    fireEvent.click(addButton());
    expect(check).not.toHaveBeenCalled();
    type("  example.com ");
    fireEvent.click(addButton());
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith("example.com");
    expect(onChange).toHaveBeenCalledWith(["github.com", "example.com"]);
  });

  it("shows the error prop on the add field until its own refusal replaces it", () => {
    renderList({ error: "The server refused this list." });
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(input())).toEqual(["The server refused this list."]);
    fireEvent.click(addButton());
    expect(describedBy(input())).toEqual(["Enter an item."]);
    type("x");
    expect(describedBy(input())).toEqual(["The server refused this list."]);
  });
});

describe("the status", () => {
  it("announces the same message again: a repeat remounts its text", () => {
    renderList();
    fireEvent.click(addButton());
    const first = screen.getByRole("status").firstElementChild;
    fireEvent.click(addButton());
    const second = screen.getByRole("status").firstElementChild;
    expect(second?.textContent).toBe("Enter an item.");
    expect(first?.textContent).toBe("Enter an item.");
    expect(second).not.toBe(first);
  });
});

describe("markup and names", () => {
  it("is a group and a list named by its label, with a named Remove per item", () => {
    renderList({ items: ["a", "b"] });
    const group = screen.getByRole("group", { name: LABEL });
    const list = within(group).getByRole("list", { name: LABEL });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Remove a" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Remove b" })).toBeDefined();
    expect(screen.getByRole("textbox", { name: ADD })).toBeDefined();
  });

  it("shows No items. and no list when empty", () => {
    renderList({ items: [] });
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("No items.")).toBeDefined();
  });

  it("puts className on the group after k-field", () => {
    renderList({ className: "extra" });
    expect(screen.getByRole("group", { name: LABEL }).className).toBe("k-field extra");
  });
});

describe("removing", () => {
  it("removes only the clicked index and announces it", () => {
    const { onChange } = renderList({ items: ["a", "b", "c"] });
    fireEvent.click(screen.getByRole("button", { name: "Remove b" }));
    expect(onChange).toHaveBeenCalledWith(["a", "c"]);
    expect(status()).toBe("Removed b.");
  });

  it("removes one copy of a duplicate", () => {
    const { onChange } = renderList({ items: ["x", "x"] });
    fireEvent.click(screen.getAllByRole("button", { name: "Remove x" })[1] as HTMLElement);
    expect(onChange).toHaveBeenCalledWith(["x"]);
  });
});

describe("focus", () => {
  it("moves to the button that took the removed item's place", () => {
    render(<Stateful initial={["a", "b", "c"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove b" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove c" }));
  });

  it("moves to the last Remove after removing the last item", () => {
    render(<Stateful initial={["a", "b", "c"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove c" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove b" }));
  });

  it("moves to the add input after removing the only item", () => {
    render(<Stateful initial={["a"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    expect(document.activeElement).toBe(input());
  });

  it("stays on the add input after Enter adds", () => {
    render(<Stateful initial={["a"]} />);
    input().focus();
    type("b");
    enter();
    expect(screen.getByRole("button", { name: "Remove b" })).toBeDefined();
    expect(document.activeElement).toBe(input());
  });

  it("does not move when the parent changes the items", () => {
    const onChange = vi.fn();
    const { rerender } = render(<ListField label={LABEL} items={["a", "b"]} onChange={onChange} />);
    input().focus();
    rerender(<ListField label={LABEL} items={["b"]} onChange={onChange} />);
    expect(document.activeElement).toBe(input());
    const other = screen.getByRole("button", { name: "Remove b" });
    other.focus();
    rerender(<ListField label={LABEL} items={["b", "c"]} onChange={onChange} />);
    expect(document.activeElement).toBe(other);
  });

  it("does not pull focus back when the parent applies a Remove only after focus left", () => {
    const onChange = vi.fn();
    const outside = () => (
      <ListField label="Other" items={[]} onChange={() => {}} />
    );
    const { rerender } = render(
      <>
        <ListField label={LABEL} items={["a", "b"]} onChange={onChange} />
        {outside()}
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    expect(onChange).toHaveBeenCalledWith(["b"]);
    const elsewhere = screen.getByLabelText("Add to Other");
    elsewhere.focus();
    rerender(
      <>
        <ListField label={LABEL} items={["b"]} onChange={onChange} />
        {outside()}
      </>,
    );
    expect(document.activeElement).toBe(elsewhere);
  });

  it("drops a Remove the parent refused, so a later change to items moves no focus", () => {
    const onChange = vi.fn();
    const { rerender } = render(<ListField label={LABEL} items={["a", "b"]} onChange={onChange} />);
    input().focus();
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    expect(onChange).toHaveBeenCalledWith(["b"]);
    rerender(<ListField label={LABEL} items={["a", "b", "c"]} onChange={onChange} />);
    expect(document.activeElement).toBe(input());
  });

  it("keeps focus on the add input when an add follows a Remove the parent refused", () => {
    function AddsOnly() {
      const [items, setItems] = useState(["a", "b"]);
      return <ListField label={LABEL} items={items} onChange={(next) => next.length > items.length && setItems(next)} />;
    }
    render(<AddsOnly />);
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    input().focus();
    type("c");
    enter();
    expect(screen.getByRole("button", { name: "Remove c" })).toBeDefined();
    expect(document.activeElement).toBe(input());
  });
});

describe("choices", () => {
  const select = () => screen.getByRole("combobox", { name: ADD });

  it("offers the choices not yet listed, and no textbox", () => {
    renderList({ items: ["a"], choices: CHOICES });
    expect(optionsOf(select()).map((o) => o.label)).toEqual(["Choose…", "B", "C"]);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("adds the chosen value and refuses Choose…", () => {
    const { onChange } = renderList({ items: ["a"], choices: CHOICES });
    fireEvent.click(addButton());
    expect(onChange).not.toHaveBeenCalled();
    expect(select().getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(select())).toEqual(["Choose an item."]);
    expect(status()).toBe("Choose an item.");
    choose(select(), "b");
    fireEvent.click(addButton());
    expect(onChange).toHaveBeenCalledWith(["a", "b"]);
  });

  it("shows each item by its choice's label", () => {
    renderList({ items: ["b"], choices: CHOICES });
    expect(screen.getByText("B")).toBeDefined();
    expect(screen.getByRole("button", { name: "Remove B" })).toBeDefined();
  });

  it("moves focus to the last Remove when the last choice is added", () => {
    render(<Stateful initial={["a", "b"]} choices={CHOICES} />);
    choose(select(), "c");
    fireEvent.click(addButton());
    expect(select()).toHaveProperty("disabled", true);
    expect(addButton()).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove C" }));
  });

  it("disables the Select and Add with every choice listed", () => {
    renderList({ items: ["a", "b", "c"], choices: CHOICES });
    expect(select()).toHaveProperty("disabled", true);
    expect(addButton()).toHaveProperty("disabled", true);
  });
});

describe("disabled", () => {
  for (const choices of [undefined, CHOICES]) {
    it(`disables every control${choices ? " with choices" : ""}`, () => {
      const { container } = renderList({ items: ["a", "b"], disabled: true, choices });
      const controls = [...container.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input, .k-select")];
      expect(controls.length).toBeGreaterThanOrEqual(4);
      for (const c of controls) expect(c.disabled, c.outerHTML).toBe(true);
    });
  }
});

describe("safe rendering", () => {
  const MARKUP = "<b>bold</b><script>alert(1)</script>";

  it("renders markup in every text prop as literal text", () => {
    const { container } = render(
      <>
        <ListField label={MARKUP} items={[MARKUP]} onChange={() => {}} hint={MARKUP} error={MARKUP} />
        <ListField label="Scanners" items={["x"]} onChange={() => {}} choices={[{ value: "x", label: MARKUP }]} />
        <ListField label="Hosts" items={[]} onChange={() => {}} validate={() => MARKUP} />
      </>,
    );
    const hosts = screen.getByRole("group", { name: "Hosts" });
    fireEvent.change(within(hosts).getByRole("textbox"), { target: { value: "y" } });
    fireEvent.click(within(hosts).getByRole("button", { name: "Add" }));
    expect(container.querySelector("b, script")).toBeNull();
    // label, item, hint, error prop, choice label, validate's error and its status.
    expect(screen.getAllByText(MARKUP).length).toBeGreaterThanOrEqual(7);
    expect(screen.getByRole("group", { name: MARKUP })).toBeDefined();
  });
});
