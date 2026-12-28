// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FieldContext } from "./fields";
import { Checkbox, ListField, NumberField, Select, TextField, Toggle } from "./index";

afterEach(cleanup);

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
  { value: "c", label: "Gamma", disabled: true },
] as const;

/** The element aria-describedby names, in order. */
function describedBy(control: HTMLElement): string[] {
  return (control.getAttribute("aria-describedby") ?? "").split(" ").filter((s) => s !== "").map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);
}

describe("labels and wrappers", () => {
  it("finds each control by its label, with its own class, and puts className on the k-field wrapper", () => {
    render(
      <>
        <TextField label="Name" className="one" />
        <Select label="Pick" options={OPTIONS} value="a" onChange={() => {}} className="two" />
        <Checkbox label="Agree" checked={false} onChange={() => {}} className="three" />
        <Toggle label="Enabled" checked={false} onChange={() => {}} className="four" />
      </>,
    );
    const cases: Array<[string, string, string, string]> = [
      ["Name", "INPUT", "k-input", "one"],
      ["Pick", "SELECT", "k-input k-select", "two"],
      ["Agree", "INPUT", "k-checkbox", "three"],
      ["Enabled", "INPUT", "k-toggle", "four"],
    ];
    for (const [label, tag, cls, extra] of cases) {
      const control = screen.getByLabelText(label);
      expect(control.tagName).toBe(tag);
      expect([...control.classList]).toEqual(cls.split(" "));
      const wrapper = control.closest(".k-field");
      expect(wrapper?.className).toBe(`k-field ${extra}`);
    }
  });

  it("gives every control its own id, which a caller cannot set", () => {
    // @ts-expect-error: id is not a TextField prop.
    render(<><TextField label="First" id="forced" /><TextField label="Second" /></>);
    const first = screen.getByLabelText("First");
    const second = screen.getByLabelText("Second");
    expect(first.id).not.toBe("forced");
    expect(first.id).not.toBe("");
    expect(first.id).not.toBe(second.id);
  });
});

describe("TextField", () => {
  it("lists the hint and the error in aria-describedby, and an error sets aria-invalid", () => {
    render(<TextField label="Repo" hint="owner/name" error="Not a repo" />);
    const input = screen.getByLabelText("Repo");
    expect(describedBy(input)).toEqual(["owner/name", "Not a repo"]);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Not a repo").className).toBe("k-error");
    expect(screen.getByText("owner/name").className).toBe("k-hint");
  });

  it("leaves its label to a screen reader with labelHidden, on an input and a textarea, and passes the prop to neither", () => {
    // React says so when a prop it does not know reaches an element, and leaves a boolean one out.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <>
        <TextField label="Find" labelHidden placeholder="Find" />
        <TextField label="Notes" labelHidden multiline />
        <TextField label="Shown" />
      </>,
    );
    for (const name of ["Find", "Notes"]) {
      expect(screen.getByText(name).className).toBe("k-sr-only");
      expect(screen.getByLabelText(name).hasAttribute("labelhidden")).toBe(false);
    }
    expect(screen.getByText("Shown").className).toBe("k-label");
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("has no aria-describedby or aria-invalid without a hint or error", () => {
    render(<TextField label="Plain" />);
    const input = screen.getByLabelText("Plain");
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  });

  it("renders a textarea with multiline, and passes native attributes to the control", () => {
    const onChange = vi.fn();
    render(
      <>
        <TextField label="Note" multiline placeholder="Say something" rows={3} />
        <TextField label="Title" placeholder="A title" maxLength={10} onChange={onChange} />
      </>,
    );
    const note = screen.getByLabelText("Note") as HTMLTextAreaElement;
    expect(note.tagName).toBe("TEXTAREA");
    expect(note.placeholder).toBe("Say something");
    expect(note.getAttribute("rows")).toBe("3");
    const title = screen.getByLabelText("Title") as HTMLInputElement;
    expect(title.tagName).toBe("INPUT");
    expect(title.placeholder).toBe("A title");
    expect(title.maxLength).toBe(10);
    fireEvent.change(title, { target: { value: "hi" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("Select", () => {
  it("selects the controlled value, disables a disabled option, and hands onChange the chosen value", () => {
    const onChange = vi.fn();
    render(<Select label="Letter" options={OPTIONS} value="b" onChange={onChange} hint="Pick one" name="letter" />);
    const select = screen.getByLabelText("Letter") as HTMLSelectElement;
    expect(select.value).toBe("b");
    expect(select.name).toBe("letter");
    expect(describedBy(select)).toEqual(["Pick one"]);
    const gamma = screen.getByRole("option", { name: "Gamma" }) as HTMLOptionElement;
    expect(gamma.disabled).toBe(true);
    expect((screen.getByRole("option", { name: "Alpha" }) as HTMLOptionElement).disabled).toBe(false);
    fireEvent.change(select, { target: { value: "a" } });
    expect(onChange).toHaveBeenCalledWith("a");
  });

  it("passes disabled to the select, and an error sets aria-invalid", () => {
    render(<Select label="Off" options={OPTIONS} value="a" onChange={() => {}} disabled error="Required" />);
    const select = screen.getByLabelText("Off") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(select)).toEqual(["Required"]);
  });
});

describe("Checkbox and Toggle", () => {
  for (const [name, Control] of [
    ["Checkbox", Checkbox],
    ["Toggle", Toggle],
  ] as const) {
    it(`${name} calls onChange with the new checked value`, () => {
      const onChange = vi.fn();
      const { rerender } = render(<Control label="Flag" checked={false} onChange={onChange} />);
      fireEvent.click(screen.getByLabelText("Flag"));
      expect(onChange).toHaveBeenLastCalledWith(true);
      rerender(<Control label="Flag" checked onChange={onChange} />);
      expect((screen.getByLabelText("Flag") as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByLabelText("Flag"));
      expect(onChange).toHaveBeenLastCalledWith(false);
    });

    it(`${name} lists its hint in aria-describedby and passes disabled and name to the input`, () => {
      render(<Control label="Hinted" checked={false} onChange={() => {}} hint="Takes effect now" disabled name="flag" />);
      const input = screen.getByLabelText("Hinted") as HTMLInputElement;
      expect(input.type).toBe("checkbox");
      expect(describedBy(input)).toEqual(["Takes effect now"]);
      expect(input.disabled).toBe(true);
      expect(input.name).toBe("flag");
    });
  }

  it("Toggle is a switch and Checkbox is not", () => {
    render(
      <>
        <Toggle label="Switch" checked={false} onChange={() => {}} />
        <Checkbox label="Box" checked={false} onChange={() => {}} />
      </>,
    );
    expect(screen.getByRole("switch", { name: "Switch" }).classList.contains("k-toggle")).toBe(true);
    expect(screen.getByLabelText("Box").hasAttribute("role")).toBe(false);
    expect(screen.getByRole("checkbox", { name: "Box" }).classList.contains("k-checkbox")).toBe(true);
  });
});

describe("labelHidden and describedBy", () => {
  const nothing = () => {};
  const CONTROLS = [
    ["TextField", (p: FieldContext) => <TextField label="Name" hint="A hint" {...p} />],
    ["Select", (p: FieldContext) => <Select label="Name" hint="A hint" options={OPTIONS} value="a" onChange={nothing} {...p} />],
    ["Toggle", (p: FieldContext) => <Toggle label="Name" hint="A hint" checked={false} onChange={nothing} {...p} />],
    ["NumberField", (p: FieldContext) => <NumberField label="Name" hint="A hint" value="1" onChange={nothing} {...p} />],
  ] as const;

  it.each(CONTROLS)("%s hides the text and keeps the name, and lists further descriptions first", (_, control) => {
    render(
      <>
        <p id="one">One.</p>
        <p id="two">Two.</p>
        {control({ labelHidden: true, describedBy: "one two" })}
      </>,
    );
    const field = screen.getByLabelText("Name");
    expect(screen.getByText("Name").className).toBe("k-sr-only");
    expect(field.closest(".k-sr-only")).toBeNull();
    expect(describedBy(field)).toEqual(["One.", "Two.", "A hint"]);
  });

  it.each(CONTROLS)("%s shows its label without them", (_, control) => {
    render(control({}));
    expect(screen.getByText("Name").className).toBe("k-label");
    expect(describedBy(screen.getByLabelText("Name"))).toEqual(["A hint"]);
  });

  it("Checkbox hides only the text of its label", () => {
    render(<Checkbox label="Name" labelHidden checked={false} onChange={nothing} />);
    expect(screen.getByText("Name").className).toBe("k-sr-only");
    expect(screen.getByRole("checkbox", { name: "Name" }).closest(".k-sr-only")).toBeNull();
  });

  it("ListField names and describes its group, and its add field keeps its label", () => {
    const list = (p: FieldContext) => <ListField label="Hosts" items={["a"]} onChange={nothing} {...p} />;
    const { rerender } = render(list({}));
    expect(screen.getByText("Hosts").className).toBe("k-label");
    rerender(
      <>
        <p id="one">One.</p>
        {list({ labelHidden: true, describedBy: "one" })}
      </>,
    );
    expect(screen.getByText("Hosts").className).toBe("k-sr-only");
    expect(describedBy(screen.getByRole("group", { name: "Hosts" }))).toEqual(["One."]);
    expect(screen.getByText("Add to Hosts").className).toBe("k-label");
    expect(describedBy(screen.getByLabelText("Add to Hosts"))).toEqual([]);
  });
});
