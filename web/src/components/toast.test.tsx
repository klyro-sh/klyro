// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastHost, type ToastTone, useToast } from "./index";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let shown: ReturnType<typeof useToast> | undefined;

function Grab() {
  shown = useToast();
  return null;
}

function host() {
  const view = render(
    <ToastHost>
      <Grab />
    </ToastHost>,
  );
  const show = (message: string, tone?: ToastTone) => act(() => shown?.show(message, tone));
  return { view, show };
}

const toasts = () => [...document.querySelectorAll(".k-toast")];

describe("ToastHost", () => {
  it("always renders a polite status region, even while empty", () => {
    host();
    const region = screen.getByRole("status");
    expect(region.className).toBe("k-toast-region");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(toasts()).toHaveLength(0);
  });

  it("shows a toast in its tone, neutral by default, and Dismiss removes it", () => {
    const { show } = host();
    show("Saved", "good");
    show("Noted");
    const [good, neutral] = toasts();
    expect(good?.className).toBe("k-toast k-toast-good");
    expect(good?.textContent).toContain("Saved");
    expect(neutral?.className).toBe("k-toast k-toast-neutral");
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0] as HTMLElement);
    expect(toasts()).toHaveLength(1);
    expect(screen.queryByText("Saved")).toBeNull();
  });

  it("removes a toast after 5000 ms and not before", () => {
    vi.useFakeTimers();
    const { show } = host();
    show("Saved", "good");
    act(() => vi.advanceTimersByTime(4999));
    expect(toasts()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(toasts()).toHaveLength(0);
  });

  it("waits while the pointer is over a toast or focus is in it, then leaves 5000 ms after both go", () => {
    vi.useFakeTimers();
    const { show } = host();
    show("Saved", "good");
    const toast = toasts()[0] as HTMLElement;
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    act(() => vi.advanceTimersByTime(3000));
    fireEvent.pointerEnter(toast);
    fireEvent.focus(dismiss);
    act(() => vi.advanceTimersByTime(10000));
    expect(toasts()).toHaveLength(1);
    fireEvent.pointerLeave(toast);
    act(() => vi.advanceTimersByTime(10000));
    expect(toasts()).toHaveLength(1);
    fireEvent.blur(dismiss);
    act(() => vi.advanceTimersByTime(4999));
    expect(toasts()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(toasts()).toHaveLength(0);
  });

  it("waits while only the pointer is over a toast", () => {
    vi.useFakeTimers();
    const { show } = host();
    show("Saved", "good");
    fireEvent.pointerEnter(toasts()[0] as HTMLElement);
    act(() => vi.advanceTimersByTime(10000));
    expect(toasts()).toHaveLength(1);
    fireEvent.pointerLeave(toasts()[0] as HTMLElement);
    act(() => vi.advanceTimersByTime(4999));
    expect(toasts()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(toasts()).toHaveLength(0);
  });

  it("keeps at most 3 toasts, dropping the oldest", () => {
    const { show } = host();
    for (const m of ["one", "two", "three", "four"]) show(m);
    expect(toasts().map((t) => t.querySelector(".k-toast-message")?.textContent)).toEqual(["two", "three", "four"]);
  });

  it("renders markup in a message as text", () => {
    const { show } = host();
    show("<b>x</b>", "bad");
    const toast = toasts()[0];
    expect(toast?.querySelector("b")).toBeNull();
    expect(toast?.textContent).toContain("<b>x</b>");
  });

  it("does nothing outside a host", () => {
    render(<Grab />);
    expect(() => shown?.show("Lost")).not.toThrow();
    expect(toasts()).toHaveLength(0);
  });

  it("gives the same show across host renders", () => {
    const { view } = host();
    const first = shown?.show;
    view.rerender(
      <ToastHost>
        <Grab />
      </ToastHost>,
    );
    expect(shown?.show).toBe(first);
  });

  it("clears a dismissed toast's timer, so advancing 5000 ms after Dismiss changes nothing", () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error");
    const { show } = host();
    show("Saved", "good");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(toasts()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    const before = screen.getByRole("status").outerHTML;
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByRole("status").outerHTML).toBe(before);
    expect(error).not.toHaveBeenCalled();
  });

  it("clears a dropped toast's timer and every timer on unmount", () => {
    vi.useFakeTimers();
    const { view, show } = host();
    for (const m of ["one", "two", "three", "four"]) show(m);
    expect(vi.getTimerCount()).toBe(3);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
