// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NumberField, type NumberFieldProps } from "./index";

afterEach(cleanup);

type Props = Partial<NumberFieldProps> & { initial: string };

/** A parent that keeps the text, as a view would. */
function Stateful({ initial, onChange, ...rest }: Props) {
  const [value, setValue] = useState(initial);
  return (
    <NumberField
      label="Workers"
      min={1}
      max={100}
      {...rest}
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

const input = () => screen.getByLabelText("Workers") as HTMLInputElement;
const minus = () => screen.getByRole("button", { name: "Decrease Workers" }) as HTMLButtonElement;
const plus = () => screen.getByRole("button", { name: "Increase Workers" }) as HTMLButtonElement;
const said = () => screen.getByRole("status").textContent;
const press = (button: HTMLElement) => {
  act(() => button.focus());
  fireEvent.click(button);
};

describe("the buttons of NumberField", () => {
  it("change the draft by 1, keep the focus and say the new value", () => {
    render(<Stateful initial="3" />);
    press(plus());
    expect([input().value, said()]).toEqual(["4", "4"]);
    expect(document.activeElement).toBe(plus());
    press(minus());
    press(minus());
    expect([input().value, said()]).toEqual(["2", "2"]);
    expect(document.activeElement).toBe(minus());
    expect(screen.getByRole("status").className).toBe("k-sr-only");
  });

  it.each([
    ["least", "2", minus, "1"],
    ["greatest", "99", plus, "100"],
  ])("turn off at the %s value, with the focus, and one more press changes nothing", (_, initial, button, end) => {
    const onChange = vi.fn();
    render(<Stateful initial={initial} onChange={onChange} />);
    expect(button().getAttribute("aria-disabled")).toBeNull();
    press(button());
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().disabled).toBe(false);
    expect(document.activeElement).toBe(button());
    fireEvent.click(button());
    expect(input().value).toBe(end);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(end);
  });

  it.each([
    ["500", minus, "100"],
    ["500", plus, "100"],
    ["-7", minus, "1"],
    ["-7", plus, "1"],
  ])("go from %s, outside the range, to the nearest end", (initial, button, end) => {
    render(<Stateful initial={initial} />);
    press(button());
    expect(input().value).toBe(end);
  });

  it.each(["", "2.5", "1e1"])("are both disabled on %j, which is no whole number", (initial) => {
    render(<Stateful initial={initial} placeholder="The default" />);
    expect([minus().disabled, plus().disabled]).toEqual([true, true]);
    expect(input().placeholder).toBe("The default");
  });

  it("are both disabled with the field", () => {
    render(<Stateful initial="3" disabled />);
    expect([minus().disabled, input().disabled, plus().disabled]).toEqual([true, true, true]);
  });
});

describe("the field of NumberField", () => {
  it("says nothing while the owner types, also after a press", () => {
    render(<Stateful initial="3" />);
    fireEvent.change(input(), { target: { value: "7" } });
    expect(said()).toBe("");
    press(plus());
    expect(said()).toBe("8");
    fireEvent.change(input(), { target: { value: "9" } });
    expect(said()).toBe("");
  });

  it("is a number field with its range, its hint and its error after further descriptions", () => {
    render(
      <>
        <p id="more">What it does.</p>
        <Stateful initial="0" hint="A hint" error="Too low" describedBy="more" name="workers" className="one" />
      </>,
    );
    expect([input().type, input().min, input().max, input().name]).toEqual(["number", "1", "100", "workers"]);
    expect(input().getAttribute("aria-invalid")).toBe("true");
    const texts = input().getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(texts).toEqual(["What it does.", "A hint", "Too low"]);
    expect(input().closest(".k-field")?.className).toBe("k-field one");
  });
});
