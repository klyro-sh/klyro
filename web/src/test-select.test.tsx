// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Select, TextField } from "./components/index";
import { choose, chosen, fill, optionsOf } from "./test-select";

afterEach(cleanup);

const OPTIONS = [
  { value: "", label: "Choose…" },
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", disabled: true },
  { value: "c", label: "Gamma" },
];
const READ = OPTIONS.map((o) => ({ disabled: false, ...o }));

/** A dropdown that takes what is chosen, as the page's do, beside a button that can hold the focus. */
function Page({ onChange = () => {}, disabled = false }: { onChange?: (value: string) => void; disabled?: boolean }) {
  const [value, setValue] = useState("a");
  return (
    <>
      <Select
        label="Letter"
        options={OPTIONS}
        value={value}
        disabled={disabled}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      />
      <button type="button">Beside</button>
    </>
  );
}
const letter = () => screen.getByRole("combobox", { name: "Letter" });

describe("choose", () => {
  it("gives onChange the value once, and the page shows it when it returns", () => {
    const onChange = vi.fn();
    render(<Page onChange={onChange} />);
    choose(letter(), "c");
    expect(onChange.mock.calls).toEqual([["c"]]);
    expect(chosen(letter())).toBe("c");
    choose(letter(), "");
    expect(onChange.mock.calls).toEqual([["c"], [""]]);
    expect(chosen(letter())).toBe("");
  });

  it("takes the value that is chosen already", () => {
    render(<Page />);
    choose(letter(), "a");
    expect(chosen(letter())).toBe("a");
  });

  it.each([
    ["a value no option has", "x", false, 'cannot choose "x": no option has that value; the options are "", "a", "b" (disabled), "c"'],
    ["a disabled option", "b", false, 'cannot choose "b": that option is disabled; the options are "", "a", "b" (disabled), "c"'],
    ["a disabled dropdown", "c", true, 'cannot choose "c": the dropdown is disabled; the options are "", "a", "b" (disabled), "c"'],
  ])("throws for %s, and changes nothing", (_, value, disabled, message) => {
    const onChange = vi.fn();
    render(<Page onChange={onChange} disabled={disabled} />);
    expect(() => choose(letter(), value)).toThrow(message);
    expect(onChange).not.toHaveBeenCalled();
    expect(chosen(letter())).toBe("a");
  });

  it("throws for what is no dropdown", () => {
    render(<Page />);
    expect(() => choose(screen.getByRole("button"), "a")).toThrow("not a dropdown: <button");
  });
});

describe("fill", () => {
  it("picks in a dropdown and types in any other field", () => {
    const onChange = vi.fn();
    const onText = vi.fn();
    render(
      <>
        <Page onChange={onChange} />
        <TextField label="Text" value="" onChange={(e) => onText(e.target.value)} />
      </>,
    );
    fill(letter(), "c");
    fill(screen.getByLabelText("Text"), "typed");
    expect([onChange.mock.calls, onText.mock.calls]).toEqual([[["c"]], [["typed"]]]);
    expect(() => fill(letter(), "x")).toThrow("no option has that value");
  });
});

describe("chosen and optionsOf", () => {
  it.each([false, true])("read a dropdown and leave the focus where it was (disabled: %s)", (disabled) => {
    const onChange = vi.fn();
    render(<Page onChange={onChange} disabled={disabled} />);
    const beside = screen.getByRole("button", { name: "Beside" });
    beside.focus();
    expect(chosen(letter())).toBe("a");
    expect(optionsOf(letter())).toEqual(READ);
    expect(document.activeElement).toBe(beside);
    expect(onChange).not.toHaveBeenCalled();
  });
});
