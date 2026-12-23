// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, EmptyState, ErrorState, LoadingState } from "./index";

afterEach(cleanup);

describe("LoadingState", () => {
  it("is a status that says Loading… by default", () => {
    render(<LoadingState />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Loading…");
    expect(status.className).toBe("k-loading");
  });

  it("says a custom label", () => {
    render(<LoadingState label="Fetching tickets" />);
    expect(screen.getByRole("status").textContent).toBe("Fetching tickets");
  });
});

describe("ErrorState", () => {
  it("is an alert with the default title and its message, and no Try again without onRetry", () => {
    render(<ErrorState message="The server did not answer." />);
    const alert = screen.getByRole("alert");
    expect(alert.className).toBe("k-error-state");
    expect(alert.textContent).toContain("Something went wrong");
    expect(alert.textContent).toContain("The server did not answer.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows a custom title, and Try again as a secondary button of the normal size that calls onRetry", () => {
    const onRetry = vi.fn();
    render(<ErrorState title="Could not load" message="Timed out." onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("Could not load");
    expect(screen.getByRole("alert").textContent).not.toContain("Something went wrong");
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.classList.contains("k-button-secondary")).toBe(true);
    expect(retry.classList.contains("k-button-sm")).toBe(false);
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("EmptyState", () => {
  it("renders its title, detail and action", () => {
    const onClick = vi.fn();
    const { container } = render(
      <EmptyState title="No tracks" action={<Button onClick={onClick}>Add a track</Button>}>
        Run a parent issue as a track to start.
      </EmptyState>,
    );
    expect(container.firstElementChild?.className).toBe("k-empty");
    expect(screen.getByText("No tracks")).toBeTruthy();
    expect(screen.getByText("Run a parent issue as a track to start.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add a track" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders only its title without detail or action", () => {
    const { container } = render(<EmptyState title="Nothing" />);
    expect(container.firstElementChild?.children).toHaveLength(1);
  });
});
