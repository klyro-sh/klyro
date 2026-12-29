// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionLine, DecisionText, DecisionTexts } from "./DecisionText";

const REFUSED = "The browser did not copy it. Select the command and copy it.";
const NO_COPY = "No Copy: this command holds characters that cannot be seen or are easy to mistake.";

/** happy-dom has a clipboard of its own, which `delete` below brings back. */
const noClipboard = () => void Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
});

function clipboard(writeText = vi.fn(async (_text: string) => {})) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}
function View({ texts }: { texts: readonly string[] }) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <DecisionTexts within={root}>
      <div ref={root}>
        {texts.map((text) => (
          <DecisionText key={text} text={text} />
        ))}
      </div>
    </DecisionTexts>
  );
}
const view = (...texts: string[]) => <View texts={texts} />;
const show = (...texts: string[]) => render(view(...texts)).container;
const buttons = () => screen.queryAllByRole("button").map((b) => b.textContent);
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
const statuses = () => screen.queryAllByRole("status").map((s) => s.textContent);

describe("a command", () => {
  it("has its own Copy button in a numbered list, which copies exactly it, and links nothing inside", async () => {
    const writeText = clipboard();
    const root = show("Run in a terminal:\n1. `klyro session stop a`\n2. `klyro session start manager o/r#1`");
    expect([...root.querySelectorAll("ol > li")].map((li) => [(li as HTMLLIElement).value, li.querySelector(".inbox-command > code")?.textContent])).toEqual([
      [1, "klyro session stop a"],
      [2, "klyro session start manager o/r#1"],
    ]);
    expect(root.querySelector("a")).toBeNull();
    expect(buttons()).toEqual(["Copy command 1", "Copy command 2"]);
    await press("Copy command 1");
    expect(buttons()).toEqual(["Copied", "Copy command 2"]);
    await press("Copy command 2");
    expect(buttons()).toEqual(["Copy command 1", "Copied"]);
    expect(writeText.mock.calls).toEqual([["klyro session stop a"], ["klyro session start manager o/r#1"]]);
  });

  it("is numbered over all texts in their order, and not when it is the only one", () => {
    clipboard();
    show("`a`", "x", "- `b`\n- y\n`c`\n\n`d`");
    expect(buttons()).toEqual([1, 2, 3, 4].map((n) => `Copy command ${n}`));
    cleanup();
    show("x", "`a  b`");
    expect(buttons()).toEqual(["Copy command"]);
  });

  it("is numbered again when a text comes, moves or goes", () => {
    clipboard();
    const { container, rerender } = render(view("`a`", "`b`"));
    const named = () => [...container.querySelectorAll(".inbox-command")].map((c) => [c.querySelector("code")?.textContent, c.querySelector("button")?.textContent]);
    rerender(view("`b`", "`c`", "`a`"));
    expect(named()).toEqual([["b", "Copy command 1"], ["c", "Copy command 2"], ["a", "Copy command 3"]]);
    rerender(view("`c`"));
    expect(named()).toEqual([["c", "Copy command"]]);
  });

  it("is numbered again when a part with a state of its own shows or hides a text", () => {
    clipboard();
    function Fold() {
      const [open, setOpen] = useState(false);
      return (
        <div onClick={() => setOpen(!open)} data-testid="fold">
          {open && <DecisionText text="`b`" />}
        </div>
      );
    }
    function Folding() {
      const root = useRef<HTMLDivElement>(null);
      return (
        <DecisionTexts within={root}>
          <div ref={root}>
            <DecisionText text="`a`" />
            <Fold />
            <DecisionText text="`c`" />
          </div>
        </DecisionTexts>
      );
    }
    render(<Folding />);
    expect(buttons()).toEqual(["Copy command 1", "Copy command 2"]);
    fireEvent.click(screen.getByTestId("fold"));
    expect(buttons()).toEqual(["Copy command 1", "Copy command 2", "Copy command 3"]);
    fireEvent.click(screen.getByTestId("fold"));
    expect(buttons()).toEqual(["Copy command 1", "Copy command 2"]);
  });

  it("says when the browser refused, until another one is pressed", async () => {
    clipboard(vi.fn(async (text: string) => (text === "a" ? Promise.reject(new Error("no")) : undefined)));
    show("`a`\n`b`");
    await press("Copy command 1");
    expect([buttons(), statuses()]).toEqual([["Copy command 1", "Copy command 2"], [REFUSED]]);
    await press("Copy command 2");
    expect([buttons(), statuses()]).toEqual([["Copy command 1", "Copied"], []]);
  });

  it("no longer says Copied once it is another command", async () => {
    clipboard();
    const { rerender } = render(<DecisionText text="`a`" />);
    await press("Copy command");
    expect(buttons()).toEqual(["Copied"]);
    rerender(<DecisionText text="`b`" />);
    expect(buttons()).toEqual(["Copy command"]);
  });

  it("has no button without a clipboard", () => {
    noClipboard();
    const root = show("`a`");
    expect([buttons(), root.textContent?.includes("No Copy")]).toEqual([[], false]);
  });

  it.each([
    ["a zero-width space", "rm a\u200bb", "rm a\\u200bb"],
    ["a right-to-left override", "rm a\u202eb", "rm a\\u202eb"],
    ["a no-break space", "rm\u00a0a", "rm\\u00a0a"],
    ["a tab", "rm\ta", "rm\\u0009a"],
    ["a Cyrillic а", "rm а", "rm а"],
  ])("with %s has no Copy, says why, and shows it", (_, text, shown) => {
    clipboard();
    const root = show(`\`${text}\``);
    expect(root.querySelector("code")?.textContent).toBe(shown);
    expect(root.textContent).toContain(NO_COPY);
    expect(buttons()).toEqual([]);
  });

  it("with only printable ASCII has the button", () => {
    clipboard();
    show("`a; b | c`");
    expect(buttons()).toEqual(["Copy command"]);
  });
});

describe("the other formatting", () => {
  it("shows inline code with no button, and a lone backtick", () => {
    clipboard();
    const root = show("Run `klyro doctor` first", "a ` b", "`a` and `b`", "``` rm x ```");
    expect([...root.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Run klyro doctor first", "a ` b", "a and b", "``` rm x ```"]);
    expect([...root.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["klyro doctor", "a", "b"]);
    expect(buttons()).toEqual([]);
  });

  it("shows paragraphs, line breaks and lists", () => {
    const root = show("a\nb\n\nc\n\n- d\ne\n* f\n3. g\n4. h");
    expect(root.querySelector(".inbox-text")?.innerHTML).toBe(
      '<p>a<br>b</p><p>c</p><ul><li><p>d<br>e</p></li><li><p>f</p></li></ul><ol><li value="3"><p>g</p></li><li value="4"><p>h</p></li></ol>',
    );
  });

  it("opens a link in a new tab, with what was written as its text", () => {
    const url = "https://github.com/o/r/pull/2/files";
    const root = show(`(see o/r#1). ${url}, [text](https://github.com/o/r/issues/3)`);
    expect([...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href"), a.target, a.rel])).toEqual(
      [["o/r#1", "https://github.com/o/r/issues/1"], [url, url], ["https://github.com/o/r/issues/3", "https://github.com/o/r/issues/3"]].map((l) => [...l, "_blank", "noopener noreferrer"]),
    );
    expect(root.textContent).toBe(`(see o/r#1). ${url}, [text](https://github.com/o/r/issues/3)`);
  });

  it.each(["<b>x</b>", "<img src=x onerror=alert(1)>", "![x](https://example.com/x.png)", "javascript:alert(1)", "https://github.com/login/oauth/authorize?client_id=x"])("shows %j as written, with no element", (text) => {
    const root = show(text);
    const shown = root.querySelector(".inbox-text > p");
    expect([shown?.textContent, root.querySelectorAll(".inbox-text *").length]).toEqual([text, 1]);
  });

  it("shows unseen characters", () => {
    expect(show("a\u202eb `c\u200bd`").textContent).toBe("a\\u202eb c\\u200bd");
  });

  it("puts the page's words in the first and last paragraph, or on lines of their own", () => {
    noClipboard();
    const words = (text: string) => {
      const { container } = render(<DecisionText before="Example:" after={<span>(s)</span>} text={text} />);
      return [...(container.querySelector(".inbox-text")?.children ?? [])].map((c) => c.textContent);
    };
    expect(words("a\n\nb")).toEqual(["Example: a", "b (s)"]);
    expect(words("a")).toEqual(["Example: a (s)"]);
    expect(words("- a")).toEqual(["Example:", "a", "(s)"]);
    expect(words("`a`")).toEqual(["Example:", "a", "(s)"]);
  });

  it("shows a text on one line with inline code and links only", () => {
    clipboard();
    const { container } = render(<DecisionLine text={"- see o/r#1\n`a b`"} />);
    expect(container.innerHTML).toBe('- see <a href="https://github.com/o/r/issues/1" target="_blank" rel="noopener noreferrer">o/r#1</a> <code class="inbox-code">a b</code>');
    expect(buttons()).toEqual([]);
  });
});
