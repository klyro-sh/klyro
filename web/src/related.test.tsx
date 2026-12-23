// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RelatedLink } from "../../src/web/shared";
import { RelatedBar, relatedTarget } from "./related";

afterEach(cleanup);

const HOSTILE = [
  "javascript:alert(1)",
  "JavaScript:alert(1)",
  "data:text/html,<b>x</b>",
  "//evil.example/x",
  "/\\evil.example",
  "http://github.com/o/r/issues/1",
  "github.com/o/r/issues/1",
  "sessions?session=x",
  "/\t/evil.example",
  " https://github.com/o/r",
  "https://github.com/o/r\n",
  "",
  "/api/now",
  "https:/api/x",
  "https:api/x",
];

// Not in the brief's list: the API under any spelling a browser would still send there.
const API = ["/api", "/API/now", "/Api/now", "/api?x=1", "/api#x", "/./api/now", "/%2e/api/now", "/%2E/API/now", "/x/../api/now", "/x/%2e%2e/api/now"];

describe("relatedTarget", () => {
  it("opens a Klyro route in the app, an https URL in a new tab, and a missing link nowhere", () => {
    expect(relatedTarget({ kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" })).toEqual({ open: "tab", href: "https://github.com/o/r/issues/1" });
    expect(relatedTarget({ kind: "worker-session", label: "w-2", href: "/sessions?session=w-2" })).toEqual({ open: "app", href: "/sessions?session=w-2" });
    expect(relatedTarget({ kind: "ticket", label: "Health", href: "/system?tab=health" })).toEqual({ open: "app", href: "/system?tab=health" });
    expect(relatedTarget({ kind: "change", label: "PR", missing: "no PR yet" })).toEqual({ open: "none", reason: "no PR yet" });
    expect(relatedTarget({ kind: "ticket", label: "T" })).toEqual({ open: "none", reason: "no link" });
  });

  it.each(HOSTILE)("refuses the hostile href %j", (href) => {
    expect(relatedTarget({ kind: "ticket", label: "x", href })).toEqual({ open: "none", reason: "link is not safe" });
  });

  it.each(API)("refuses the API path %j", (href) => {
    expect(relatedTarget({ kind: "ticket", label: "x", href })).toEqual({ open: "none", reason: "link is not safe" });
  });

  it("still opens an app route whose name only starts with api", () => {
    expect(relatedTarget({ kind: "ticket", label: "x", href: "/apiary" })).toEqual({ open: "app", href: "/apiary" });
  });

  it("refuses a session entry that is not a session link", () => {
    expect(relatedTarget({ kind: "manager-session", label: "m", href: "https://github.com/o/r" })).toEqual({ open: "none", reason: "link is not safe" });
    expect(relatedTarget({ kind: "worker-session", label: "w", href: "/board" })).toEqual({ open: "none", reason: "link is not safe" });
  });

  it("decides a CI run and a finding by their href alone", () => {
    expect(relatedTarget({ kind: "ci-run", label: "CI run", href: "https://github.com/o/r/actions/runs/5" })).toEqual({ open: "tab", href: "https://github.com/o/r/actions/runs/5" });
    expect(relatedTarget({ kind: "ci-run", label: "CI run", missing: "not a GitHub Actions run" })).toEqual({ open: "none", reason: "not a GitHub Actions run" });
    expect(relatedTarget({ kind: "ci-run", label: "CI run", href: "http://github.com/o/r/actions/runs/5" })).toEqual({ open: "none", reason: "link is not safe" });
    expect(relatedTarget({ kind: "ci-run", label: "CI run", href: "javascript:alert(1)" })).toEqual({ open: "none", reason: "link is not safe" });
    expect(relatedTarget({ kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" })).toEqual({ open: "app", href: "/system?tab=improve&finding=N-aaaaaa" });
  });
});

describe("RelatedBar", () => {
  it("loads an in-app link in this tab", () => {
    render(<RelatedBar label="Related to o/r#2" links={[{ kind: "worker-session", label: "w-2", href: "/sessions?session=w-2" }]} />);
    const list = screen.getByRole("list", { name: "Related to o/r#2" });
    const link = within(list).getByRole("link", { name: "w-2" });
    expect(link.getAttribute("href")).toBe("/sessions?session=w-2");
    expect(link.hasAttribute("target")).toBe(false);
    expect(link.hasAttribute("rel")).toBe(false);
  });

  it("opens an external link in a new tab without opener or referrer", () => {
    render(<RelatedBar label="Related" links={[{ kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" }]} />);
    const link = screen.getByRole("link", { name: "o/r#9" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/9");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("shows a missing link as text with its reason on screen", () => {
    const { container } = render(<RelatedBar label="Related" links={[{ kind: "change", label: "PR", missing: "no PR yet" }]} />);
    expect(container.querySelector("a")).toBeNull();
    const span = container.querySelector("span.related-missing");
    expect(span?.getAttribute("title")).toBe("no PR yet");
    expect(span?.textContent).toBe("PR (no PR yet)");
    // The reason is on screen for every owner, touch screens included, not hidden for screen readers only.
    expect(span?.querySelector(".sr-only")).toBeNull();
    expect(span?.children.length).toBe(0);
  });

  it("renders no link for any hostile href", () => {
    const links: RelatedLink[] = HOSTILE.map((href) => ({ kind: "ticket", label: "x", href }));
    const { container } = render(<RelatedBar label="Related" links={links} />);
    expect(container.querySelectorAll("a").length).toBe(0);
    const spans = container.querySelectorAll("span.related-missing");
    expect(spans.length).toBe(HOSTILE.length);
    for (const s of spans) expect(s.getAttribute("title")).toBe("link is not safe");
  });

  it("shows labels and reasons as text, never as markup", () => {
    const xss = '<img src=x onerror="alert(1)">';
    const { unmount } = render(
      <RelatedBar
        label="Related"
        links={[
          { kind: "ticket", label: xss, href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: xss, missing: "no link" },
        ]}
      />,
    );
    expect(screen.getByRole("link").textContent).toBe(xss);
    expect(document.querySelector("span.related-missing")?.textContent).toBe(`${xss} (no link)`);
    expect(document.querySelector("img")).toBeNull();
    unmount();

    const { container } = render(<RelatedBar label="Related" links={[{ kind: "change", label: "PR", missing: xss }]} />);
    const span = container.querySelector("span.related-missing");
    expect(span?.getAttribute("title")).toBe(xss);
    expect(span?.textContent).toBe(`PR (${xss})`);
    expect(document.querySelector("img")).toBeNull();
  });

  it("renders nothing without links", () => {
    expect(render(<RelatedBar label="Related" links={[]} />).container.innerHTML).toBe("");
    cleanup();
    expect(render(<RelatedBar label="Related" links={undefined} />).container.innerHTML).toBe("");
  });

  it("shows a CI run in a new tab, or why it has none", () => {
    const { container } = render(
      <RelatedBar
        label="Related to o/r#2"
        links={[
          { kind: "ci-run", label: "CI run", href: "https://github.com/o/r/actions/runs/5" },
          { kind: "ci-run", label: "CI run", missing: "not a GitHub Actions run" },
        ]}
      />,
    );
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    const link = screen.getByRole("link", { name: "CI run" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/actions/runs/5");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    const spans = container.querySelectorAll("span.related-missing");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.textContent).toBe("CI run (not a GitHub Actions run)");
    expect(spans[0]?.getAttribute("title")).toBe("not a GitHub Actions run");
  });
});
