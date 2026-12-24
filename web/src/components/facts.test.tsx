// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Banner, Button, FactList, SaveBar } from "./index";

afterEach(cleanup);

const XSS = "<b onclick=alert(1)>x</b>";

describe("FactList", () => {
  it("is a dl with each label and value in a div, repeated labels included", () => {
    const { container } = render(
      <FactList
        className="extra"
        facts={[
          { label: "Track", value: "Portal" },
          { label: "Track", value: <em>Two</em> },
        ]}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    expect(list.tagName).toBe("DL");
    expect(list.className).toBe("k-facts extra");
    expect([...list.children].map((d) => [d.tagName, ...[...d.children].map((c) => `${c.tagName} ${c.textContent}`)])).toEqual([
      ["DIV", "DT Track", "DD Portal"],
      ["DIV", "DT Track", "DD Two"],
    ]);
    expect(list.querySelector("dd em")).not.toBeNull();
  });

  it("renders nothing without facts", () => {
    expect(render(<FactList facts={[]} />).container.innerHTML).toBe("");
  });

  it("shows markup in a label and a value as text", () => {
    const { container } = render(<FactList facts={[{ label: XSS, value: XSS }]} />);
    expect(container.querySelector("b")).toBeNull();
    expect([container.querySelector("dt")?.textContent, container.querySelector("dd")?.textContent]).toEqual([XSS, XSS]);
  });
});

describe("Banner", () => {
  it("is a section named by its heading, level 2 by default, and no live region", () => {
    const { container } = render(
      <Banner title="One check fails" className="extra" action={<Button variant="secondary">Open Health</Button>}>
        The runner stopped.
      </Banner>,
    );
    const banner = screen.getByRole("region", { name: "One check fails" });
    expect(banner.tagName).toBe("SECTION");
    expect(banner.className).toBe("k-banner extra");
    expect(within(banner).getByRole("heading", { level: 2, name: "One check fails" })).toBeDefined();
    expect(within(banner).getByText("The runner stopped.").tagName).toBe("P");
    expect(within(banner).getByRole("button", { name: "Open Health" })).toBeDefined();
    expect(container.querySelector("[role='alert'], [role='status'], [aria-live]")).toBeNull();
  });

  it("takes level 3, and needs no action", () => {
    render(
      <Banner title="Stopped" level={3}>
        It starts again.
      </Banner>,
    );
    expect(screen.getByRole("heading", { level: 3, name: "Stopped" })).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows markup in its texts as text", () => {
    const { container } = render(<Banner title={XSS}>{XSS}</Banner>);
    expect(container.querySelector("b")).toBeNull();
    expect([container.querySelector("h2")?.textContent, container.querySelector("p")?.textContent]).toEqual([XSS, XSS]);
  });
});

describe("SaveBar", () => {
  const bar = (busy?: boolean) => {
    const onUndo = vi.fn();
    const onSave = vi.fn();
    const { container } = render(<SaveBar change="Workers at once: 8 to 9" command="klyro config set x 9" onUndo={onUndo} onSave={onSave} busy={busy} className="extra" />);
    const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
    return { root: container.firstElementChild as HTMLElement, undo: button("Undo"), save: button("Save"), onUndo, onSave };
  };

  it("calls Undo and Save once each", () => {
    const { undo, save, onUndo, onSave } = bar();
    fireEvent.click(undo);
    expect([onUndo.mock.calls.length, onSave.mock.calls.length]).toEqual([1, 0]);
    fireEvent.click(save);
    expect([onUndo.mock.calls.length, onSave.mock.calls.length]).toEqual([1, 1]);
    expect(undo.className).toContain("k-button-secondary");
    expect(save.className).toContain("k-button-primary");
    expect(save.hasAttribute("aria-busy")).toBe(false);
  });

  it("while busy, calls neither, and Save is aria-busy", () => {
    const { undo, save, onUndo, onSave } = bar(true);
    fireEvent.click(undo);
    fireEvent.click(save);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(undo.disabled).toBe(true);
    expect(undo.hasAttribute("aria-busy")).toBe(false);
    expect(save.getAttribute("aria-busy")).toBe("true");
  });

  it("holds the change and its command, and announces nothing itself", () => {
    const { root } = bar();
    expect(root.className).toBe("k-save-bar extra");
    expect(within(root).getByText("Workers at once: 8 to 9")).toBeDefined();
    expect(within(root).getByText("klyro config set x 9").tagName).toBe("CODE");
    expect(root.querySelector('[role="status"], [aria-live]')).toBeNull();
  });

  it("shows an error, no command and what it is given under the texts, and can turn only Save off", () => {
    const onUndo = vi.fn();
    const { container } = render(
      <SaveBar change="Time zone: not valid" error="Must be a zone." canSave={false} onUndo={onUndo} onSave={() => {}}>
        <i>others</i>
      </SaveBar>,
    );
    expect([...container.querySelectorAll(".k-save-text > *")].map((e) => e.textContent)).toEqual(["Time zone: not valid", "Must be a zone.", "others"]);
    expect(container.querySelector(".k-save-error")?.textContent).toBe("Must be a zone.");
    expect(container.querySelector("code")).toBeNull();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect([save.disabled, save.hasAttribute("aria-busy")]).toEqual([true, false]);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledOnce();
  });

  it("shows markup in its texts as text", () => {
    const { container } = render(<SaveBar change={XSS} command={XSS} error={XSS} onUndo={() => {}} onSave={() => {}} />);
    expect(container.querySelector("b")).toBeNull();
    expect([container.querySelector("p")?.textContent, container.querySelector("code")?.textContent, container.querySelector(".k-save-error")?.textContent]).toEqual([XSS, XSS, XSS]);
  });
});
