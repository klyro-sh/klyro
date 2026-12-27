// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, IconButton, LinkButton } from "./index";

afterEach(cleanup);

describe("Button", () => {
  it("is a native button of type button by default", () => {
    render(<Button>Save</Button>);
    const button = screen.getByRole("button", { name: "Save" });
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
  });

  it("keeps a type the caller sets", () => {
    render(<Button type="submit">Send</Button>);
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("type")).toBe("submit");
  });

  it("gives each variant its class, primary by default", () => {
    render(
      <>
        <Button>Default</Button>
        <Button variant="primary">Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="danger">Danger</Button>
        <Button variant="text">Text</Button>
        <Button variant="text-danger">Text danger</Button>
      </>,
    );
    const cls = (name: string) => screen.getByRole("button", { name }).className.split(" ");
    expect(cls("Default")).toEqual(["k-button", "k-button-primary"]);
    expect(cls("Primary")).toEqual(["k-button", "k-button-primary"]);
    expect(cls("Secondary")).toEqual(["k-button", "k-button-secondary"]);
    expect(cls("Danger")).toEqual(["k-button", "k-button-danger"]);
    expect(cls("Text")).toEqual(["k-button", "k-button-text"]);
    expect(cls("Text danger")).toEqual(["k-button", "k-button-text-danger"]);
  });

  it("adds k-button-sm for size sm, and the caller's className last", () => {
    render(
      <Button size="sm" className="extra">
        Small
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Small" }).className).toBe("k-button k-button-primary k-button-sm extra");
  });

  it("calls onClick on a click", () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Go</Button>);
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("when busy, is disabled and aria-busy, keeps its label, and ignores a click", () => {
    const onClick = vi.fn();
    render(
      <Button busy onClick={onClick}>
        Merge
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.textContent).toBe("Merge");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("sets no aria-busy when not busy", () => {
    render(<Button>Idle</Button>);
    expect(screen.getByRole("button", { name: "Idle" }).hasAttribute("aria-busy")).toBe(false);
  });

  it("passes native attributes to the button", () => {
    render(
      <Button disabled title="Not now" data-testid="native">
        Off
      </Button>,
    );
    const button = screen.getByTestId("native") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Not now");
  });

  it("takes focus", () => {
    render(<Button>Focus me</Button>);
    const button = screen.getByRole("button", { name: "Focus me" });
    button.focus();
    expect(document.activeElement).toBe(button);
  });
});

describe("LinkButton", () => {
  it("opens another https site in a new tab, and says so with an arrow and in its name", () => {
    render(
      <LinkButton to="https://example.com/pull/12" size="sm" className="extra" title="The change">
        Pull request
      </LinkButton>,
    );
    const link = screen.getByRole("link", { name: "Pull request (opens in a new tab)" });
    expect(link.className).toBe("k-button k-button-secondary k-link-button k-button-sm extra");
    expect(["href", "target", "rel", "title"].map((name) => link.getAttribute(name))).toEqual(["https://example.com/pull/12", "_blank", "noopener noreferrer", "The change"]);
    expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens a page of the app in the same tab, with no arrow and no hidden text", () => {
    render(<LinkButton to="/board">Board</LinkButton>);
    const link = screen.getByRole("link", { name: "Board" });
    expect(link.className).toBe("k-button k-button-secondary k-link-button");
    expect(["href", "target", "rel"].map((name) => link.getAttribute(name))).toEqual(["/board", null, null]);
    expect(link.innerHTML).toBe("Board");
  });

  it.each(["javascript:alert(1)", "http://example.com/", "//example.com/", "https://github.com@evil.example/", "/api/v1/sessions", ""])("shows nothing for the unsafe address %j", (to) => {
    const { container } = render(<LinkButton to={to}>Pull request</LinkButton>);
    expect(container.innerHTML).toBe("");
  });

  it("lets no attribute of the caller replace the checked address or where it opens", () => {
    const own = { href: "javascript:alert(1)", target: "_self", rel: "opener" };
    render(
      <LinkButton {...own} to="https://example.com/">
        Out
      </LinkButton>,
    );
    const link = screen.getByRole("link");
    expect(["href", "target", "rel"].map((name) => link.getAttribute(name))).toEqual(["https://example.com/", "_blank", "noopener noreferrer"]);
  });
});

describe("IconButton", () => {
  it("is named by its label, with the icon hidden", () => {
    render(<IconButton label="Close">×</IconButton>);
    const button = screen.getByRole("button", { name: "Close" });
    expect(button.getAttribute("aria-label")).toBe("Close");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.className).toBe("k-icon-button");
    const icon = button.firstElementChild;
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.textContent).toBe("×");
  });

  it("sets aria-pressed from pressed, and none without it", () => {
    render(
      <>
        <IconButton label="On" pressed>
          ★
        </IconButton>
        <IconButton label="Off" pressed={false}>
          ☆
        </IconButton>
        <IconButton label="Plain">·</IconButton>
      </>,
    );
    expect(screen.getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Plain" }).hasAttribute("aria-pressed")).toBe(false);
  });

  it("adds k-icon-button-sm for size sm, calls onClick and takes focus", () => {
    const onClick = vi.fn();
    render(
      <IconButton label="Menu" size="sm" onClick={onClick}>
        ⋯
      </IconButton>,
    );
    const button = screen.getByRole("button", { name: "Menu" });
    expect(button.className).toBe("k-icon-button k-icon-button-sm");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    button.focus();
    expect(document.activeElement).toBe(button);
  });
});
