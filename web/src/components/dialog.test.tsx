// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, Dialog, NumberField } from "./index";

afterEach(cleanup);

function open(onClose = vi.fn()) {
  return render(
    <Dialog open title="Pause the track" onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
      <p>It stops starting workers.</p>
    </Dialog>,
  );
}

describe("Dialog", () => {
  it("renders nothing while closed", () => {
    render(
      <Dialog open={false} title="Hidden" onClose={() => {}}>
        <p>Body</p>
      </Dialog>,
    );
    expect(document.querySelector("dialog")).toBeNull();
    expect(screen.queryByText("Body")).toBeNull();
  });

  it("opens as a dialog named by its title, with its body and actions, and focuses the first button", () => {
    open();
    const dialog = screen.getByRole("dialog", { name: "Pause the track" }) as HTMLDialogElement;
    expect(dialog.className).toBe("k-dialog");
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("h2.k-dialog-title")?.textContent).toBe("Pause the track");
    expect(dialog.querySelector("div.k-dialog-body")?.textContent).toBe("It stops starting workers.");
    expect(dialog.querySelector("div.k-dialog-actions")).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
  });

  it("focuses its first field, not a button that stands before it", () => {
    render(
      <Dialog open title="Choose" onClose={() => {}} actions={<Button>Close</Button>}>
        <NumberField label="Option" value="1" onChange={() => {}} />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText("Option"));
  });

  it("has no actions area without actions, and puts a caller's className last", () => {
    render(
      <Dialog open title="Plain" onClose={() => {}} className="wide">
        <p>Body</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Plain" });
    expect(dialog.className).toBe("k-dialog wide");
    expect(dialog.querySelector(".k-dialog-actions")).toBeNull();
  });

  it("calls onClose on Escape", () => {
    const onClose = vi.fn();
    open(onClose);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("prevents the browser's cancel and calls onClose instead", () => {
    const onClose = vi.fn();
    open(onClose);
    const cancel = new Event("cancel", { cancelable: true });
    screen.getByRole("dialog").dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("gives focus back to the element focused before it opened", () => {
    const outside = document.createElement("button");
    outside.textContent = "Open";
    document.body.append(outside);
    outside.focus();
    const { unmount } = open();
    expect(document.activeElement).not.toBe(outside);
    unmount();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
