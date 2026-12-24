// @vitest-environment happy-dom
// FocusKeeper on its own: which control it takes for the opener of a dialog, and where the focus goes once that is gone.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FocusKeeper } from "./focus-keeper";

afterEach(cleanup);

interface PageProps {
  readonly opener?: boolean;
  readonly item?: boolean;
  readonly dialog?: boolean;
}

describe("the opener of a dialog", () => {
  const target = vi.fn((_lost: Element) => screen.getByRole("button", { name: "Next" }));
  afterEach(() => target.mockClear());

  const page = ({ opener = false, item = false, dialog = false }: PageProps) => (
    <FocusKeeper keeps={(at) => at.closest("[data-kept]") !== null} target={target}>
      <div>
        {opener && (
          <span data-kept>
            <button type="button">Options</button>
            {item && <button type="button">Remove</button>}
          </span>
        )}
        <button type="button">Next</button>
        <button type="button">Other</button>
        {dialog && (
          <dialog open>
            <button type="button">Confirm</button>
          </dialog>
        )}
      </div>
    </FocusKeeper>
  );
  const button = (name: string) => screen.getByRole("button", { name });

  it("is the menu's button when the clicked menu item is gone, and its loss moves the focus as the dialog closes", () => {
    const { rerender } = render(page({ opener: true, item: true }));
    const options = button("Options");
    // A menu gives its button the focus as it closes on a choice.
    fireEvent.click(button("Remove"));
    options.focus();
    rerender(page({ opener: true }));
    rerender(page({ opener: true, dialog: true }));
    button("Confirm").focus();
    rerender(page({ dialog: true }));
    expect(target).not.toHaveBeenCalled();
    rerender(page({}));
    expect(target.mock.calls).toEqual([[options]]);
    expect(document.activeElement).toBe(button("Next"));
  });

  it("is what had the focus when no click opened the dialog", () => {
    const { rerender } = render(page({ opener: true }));
    const options = button("Options");
    options.focus();
    rerender(page({ opener: true, dialog: true }));
    button("Confirm").focus();
    rerender(page({ dialog: true }));
    rerender(page({}));
    expect(target.mock.calls).toEqual([[options]]);
  });

  it("leaves the focus alone while the opener is still there, or was never one to keep", () => {
    const { rerender } = render(page({ opener: true, item: true }));
    fireEvent.click(button("Remove"));
    button("Options").focus();
    rerender(page({ opener: true }));
    rerender(page({ opener: true, dialog: true }));
    rerender(page({ opener: true }));
    button("Other").focus();
    fireEvent.click(button("Other"));
    rerender(page({ opener: true, dialog: true }));
    rerender(page({ dialog: true }));
    rerender(page({}));
    expect(target).not.toHaveBeenCalled();
  });
});
