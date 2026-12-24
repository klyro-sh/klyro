// @vitest-environment happy-dom
// @vitest-environment-options {"url": "https://portal.example/"}
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkTarget } from "../link-target";
import { LinkRow } from "./index";

afterEach(cleanup);

const UNSAFE = [
  "javascript:alert(1)",
  "//evil.example",
  "/\t/evil",
  "/\\evil",
  "/api/x",
  "/./api/x",
  "http://example.com",
  "https:/api/x",
  "https:api/x",
  "https:\\\\example.com/x",
  "https://github.com@evil.example/",
  "https://:secret@evil.example/",
  "https://portal.example/api/x",
  "https://portal.example",
  "HTTPS://PORTAL.example:443/now",
  "https://",
  "",
];

describe("linkTarget", () => {
  it.each(UNSAFE)("refuses %j", (to) => {
    expect(linkTarget(to)).toEqual({ open: "none", reason: "link is not safe" });
  });

  it("opens a page of this app in this tab, and another https site in a new one", () => {
    expect(linkTarget("/board")).toEqual({ open: "app", href: "/board" });
    for (const href of ["https://example.com/x", "HTTPS://example.com/x", "https://example.com/@user"]) expect(linkTarget(href)).toEqual({ open: "tab", href });
  });
});

describe("LinkRow", () => {
  it.each(UNSAFE)("makes no link of %j, and ignores its attributes", (to) => {
    const onClick = vi.fn();
    const { container } = render(<LinkRow label="Pull request" value="#12" to={to} className="extra" id="row" onClick={onClick} />);
    expect(container.querySelector("a")).toBeNull();
    const row = container.firstElementChild as HTMLElement;
    expect(row.textContent).toBe("Pull request link is not safe");
    expect(row.getAttributeNames()).toEqual(["class"]);
    expect(row.className).toBe("k-link-unsafe extra");
    fireEvent.click(row);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("opens a page of this app in this tab", () => {
    render(<LinkRow label="Now" value="3 need you" to="/board" className="extra" />);
    const link = screen.getByRole("link", { name: "Now 3 need you" });
    expect(link.getAttribute("href")).toBe("/board");
    expect(link.hasAttribute("target")).toBe(false);
    expect(link.hasAttribute("rel")).toBe(false);
    expect(link.className).toBe("k-link-row extra");
  });

  it.each(["https://example.com/x", "HTTPS://example.com/x"])("opens %s in a new tab, and says so", (to) => {
    render(<LinkRow label="Pull request" value="#12" to={to} />);
    const link = screen.getByRole("link", { name: "Pull request #12 (opens in a new tab)" });
    expect(link.getAttribute("href")).toBe(to);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("shows a label alone", () => {
    render(<LinkRow label="Health" to="/system?tab=health" />);
    expect(screen.getByRole("link", { name: "Health" }).querySelector(".k-link-row-value")).toBeNull();
  });

  it("keeps its address, target and rel when a caller forces others in", () => {
    const forced = { href: "javascript:alert(1)", target: "evil", rel: "opener" } as object;
    render(
      <>
        <LinkRow label="App" to="/board" {...forced} />
        <LinkRow label="Site" to="https://example.com/x" {...forced} />
        <LinkRow label="Unsafe" to="/api/x" {...forced} />
      </>,
    );
    const [app, site, ...more] = screen.getAllByRole("link");
    expect(more).toEqual([]);
    expect([app?.getAttribute("href"), app?.hasAttribute("target"), app?.hasAttribute("rel")]).toEqual(["/board", false, false]);
    expect([site?.getAttribute("href"), site?.getAttribute("target"), site?.getAttribute("rel")]).toEqual(["https://example.com/x", "_blank", "noopener noreferrer"]);
  });

  it("passes native attributes to the link", () => {
    const onClick = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(<LinkRow label="Now" to="/board" aria-current="page" onClick={onClick} />);
    const link = screen.getByRole("link", { name: "Now" });
    expect(link.getAttribute("aria-current")).toBe("page");
    fireEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("shows markup in its texts as text", () => {
    const xss = "<b onclick=alert(1)>x</b>";
    const { container } = render(
      <>
        <LinkRow label={xss} value={xss} to="/board" />
        <LinkRow label={xss} to="" />
      </>,
    );
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("a")?.textContent).toBe(`${xss} ${xss}`);
    expect(container.querySelector(".k-link-unsafe")?.textContent).toBe(`${xss} link is not safe`);
  });
});

describe("a stacked LinkRow", () => {
  it("has the class that puts the value under the label, on a link and on an unsafe address, and only when asked", () => {
    const { container } = render(
      <>
        <LinkRow stacked label="A" value="1" to="/board" className="own" />
        <LinkRow stacked label="B" value="2" to="javascript:alert(1)" />
        <LinkRow label="C" value="3" to="/board" />
      </>,
    );
    expect([...container.children].map((row) => row.className)).toEqual(["k-link-row k-link-row-stacked own", "k-link-unsafe k-link-row-stacked", "k-link-row"]);
    expect(container.querySelector("[stacked]")).toBeNull();
  });
});
