// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Badge, ListDetail, ListRow, Select, SidePanel } from "./index";

afterEach(() => {
  cleanup();
  document.head.querySelectorAll("style").forEach((s) => s.remove());
});

const MARKUP = "<b onclick=alert(1)>x</b>";

/** What components.css does to Back on a wide screen; Vitest loads no stylesheet. */
function hideBack(): void {
  const style = document.createElement("style");
  style.textContent = ".k-list-detail-back { display: none; }";
  document.head.append(style);
}

const button = (name: string) => screen.getByRole("button", { name });
const escape = (target: Element) => fireEvent.keyDown(target, { key: "Escape" });
/** A click as Chrome does it, which focuses the button first; Safari does not. */
function press(name: string): void {
  button(name).focus();
  fireEvent.click(button(name));
}

type Rows = readonly string[];

/** A page with a list of `rows`, a button outside, and a way to open and close an item without a click. */
let setItem: (id: string | undefined) => void;
let setRows: (rows: Rows) => void;
function Page({ shape = "panel", initial, wait = false, onClosed, children }: { shape?: "detail" | "panel"; initial?: string; wait?: boolean; onClosed?: () => void; children?: ReactNode }) {
  const [id, setId] = useState(initial);
  const [rows, setAll] = useState<Rows>(["one", "two", "three"]);
  // With `wait`, a click only marks the row; the test opens the item later.
  const [marked, setMarked] = useState<string>();
  setItem = setId;
  setRows = setAll;
  const close = () => {
    onClosed?.();
    setId(undefined);
  };
  const list = (
    <>
      {rows.map((r) => (
        <ListRow key={r} title={r} chosen={r === (id ?? marked)} onClick={() => (wait ? setMarked(r) : setId(r))} />
      ))}
      <button type="button">Refresh</button>
      <input aria-label="Filter" />
    </>
  );
  const body = (
    <>
      <p>About {id}</p>
      <button type="button">Act</button>
      {children}
    </>
  );
  return (
    <>
      <button type="button">Outside</button>
      {shape === "detail" ? (
        <ListDetail shape="detail" list={list} listLabel="Work" detailLabel="Chosen work" empty="Choose one" onClose={close} detail={id !== undefined && body} />
      ) : (
        <ListDetail
          shape="panel"
          list={list}
          listLabel="Work"
          onClose={close}
          detail={
            id !== undefined && (
              <SidePanel title={`Item ${id}`} onClose={close}>
                {body}
              </SidePanel>
            )
          }
        />
      )}
    </>
  );
}

describe("ListRow", () => {
  it("is a native button, pressed while chosen, that passes its attributes on and clicks once", () => {
    const onClick = vi.fn();
    const { rerender } = render(<ListRow title="Runner" chosen={false} onClick={onClick} className="mine" data-x="1" />);
    const row = button("Runner");
    expect(row.getAttribute("type")).toBe("button");
    expect(row.getAttribute("aria-pressed")).toBe("false");
    expect(row.className).toBe("k-row mine");
    expect(row.getAttribute("data-x")).toBe("1");
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<ListRow title="Runner" chosen disabled onClick={onClick} />);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect((row as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("reads as its texts in order, with each kind of dot hidden", () => {
    for (const dot of ["good", "warn", "bad", "idle"] as const) {
      render(<ListRow lead="10:24" dot={dot} title="Runner" meta="Portal" status={<Badge tone="good">done</Badge>} chosen={false} />);
      expect(button("10:24 Runner Portal done").querySelector(`.k-row-dot-${dot}`)?.getAttribute("aria-hidden"), dot).toBe("true");
      cleanup();
    }
  });

  it("shows markup in every text as that text", () => {
    render(<ListRow lead={MARKUP} title={MARKUP} meta={MARKUP} status={MARKUP} chosen={false} />);
    for (const part of ["lead", "title", "meta", "status"]) expect(document.querySelector(`.k-row-${part}`)?.textContent, part).toBe(MARKUP);
    expect(document.querySelector("b")).toBeNull();
  });
});

describe("SidePanel", () => {
  it("is named by its heading, at the level given, and shows markup as text", () => {
    const { rerender } = render(
      <SidePanel title={MARKUP} onClose={() => {}}>
        text
      </SidePanel>,
    );
    expect(screen.getByRole("complementary", { name: MARKUP })).toBeDefined();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(MARKUP);
    expect(document.querySelector("b")).toBeNull();
    rerender(
      <SidePanel title="T" level={3} onClose={() => {}}>
        text
      </SidePanel>,
    );
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("T");
  });

  it("closes on Escape from inside itself and from the body with no ListDetail around it, and not after it is gone", () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <SidePanel title="T" onClose={onClose}>
        text
      </SidePanel>,
    );
    escape(button("Close"));
    escape(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(document.body, { key: "Enter" });
    unmount();
    escape(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("ListDetail", () => {
  it("names the list and the item, and shows `empty` with nothing open", () => {
    render(<Page shape="detail" />);
    expect(screen.getByRole("region", { name: "Work" })).toBeDefined();
    const item = screen.getByRole("region", { name: "Chosen work" });
    expect(item.textContent).toBe("Choose one");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    press("two");
    expect(item.textContent).toContain("About two");
    expect(item.textContent).not.toContain("Choose one");
    cleanup();
    render(<Page initial="two" />);
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(screen.getByRole("complementary", { name: "Item two" })).toBeDefined();
  });

  it("takes undefined, null and false for nothing open", () => {
    for (const detail of [undefined, null, false]) {
      render(<ListDetail shape="panel" list="rows" listLabel="Work" onClose={() => {}} detail={detail} className="mine" />);
      expect(document.querySelector(".k-list-detail")?.className, String(detail)).toBe("k-list-detail k-list-detail-panel mine");
      expect(document.querySelector(".k-list-detail-item")).toBeNull();
      cleanup();
    }
  });

  it("puts the rows first, then Back and Close, then the item's controls, with no tabIndex", () => {
    const order = () => [...document.querySelectorAll(".k-list-detail :is(button, input)")].map((e) => e.getAttribute("aria-label") ?? e.textContent);
    render(<Page initial="two" />);
    expect(order()).toEqual(["one", "two", "three", "Refresh", "Filter", "Back", "Close", "Act"]);
    expect(document.querySelector("[tabindex]")).toBeNull();
    cleanup();
    render(<Page shape="detail" initial="two" />);
    expect(order()).toEqual(["one", "two", "three", "Refresh", "Filter", "Back", "Act"]);
    expect(document.querySelector("[tabindex]")).toBeNull();
  });

  it("keeps a text typed in the list while an item opens and closes", () => {
    render(<Page />);
    const filter = screen.getByLabelText("Filter") as HTMLInputElement;
    fireEvent.change(filter, { target: { value: "abc" } });
    press("two");
    fireEvent.click(button("Close"));
    expect(screen.getByLabelText("Filter")).toBe(filter);
    expect(filter.value).toBe("abc");
  });
});

describe("the item's column", () => {
  it("starts at its top for another item, and keeps its place while the same one renders again", () => {
    for (const shape of ["detail", "panel"] as const) {
      render(<Page shape={shape} />);
      press("two");
      const column = document.querySelector(".k-list-detail-item") as HTMLElement;
      column.scrollTop = 80;
      act(() => setRows(["one", "two", "three", "four"]));
      expect(column.scrollTop, shape).toBe(80);
      press("three");
      expect(document.querySelector(".k-list-detail-item")).toBe(column);
      expect(column.scrollTop, shape).toBe(0);
      cleanup();
    }
  });
});

describe("Escape", () => {
  it("closes the panel once from a row, from inside the panel and from the body", () => {
    for (const from of [() => button("three"), () => button("Act"), () => document.body]) {
      const onClosed = vi.fn();
      render(<Page initial="two" onClosed={onClosed} />);
      escape(from());
      expect(onClosed).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("complementary")).toBeNull();
      cleanup();
    }
  });

  it("listens once however often the panel renders, and calls the newest onClose", () => {
    const listen = vi.spyOn(document, "addEventListener");
    const first = vi.fn();
    const second = vi.fn();
    const panel = (onClose: () => void) => (
      <SidePanel title="T" onClose={onClose}>
        text
      </SidePanel>
    );
    const { rerender } = render(panel(first));
    const count = () => listen.mock.calls.filter(([type]) => type === "keydown").length;
    const before = count();
    rerender(panel(second));
    expect(count()).toBe(before);
    escape(document.body);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    listen.mockRestore();
  });

  it("closes only the panel it comes from, and both of two when it comes from the body", () => {
    const left = vi.fn();
    const right = vi.fn();
    const one = (label: string, onClose: () => void) => (
      <ListDetail shape="panel" listLabel={label} list={<ListRow title={`${label} row`} chosen />} onClose={onClose} detail={<SidePanel title={`${label} item`} onClose={onClose}>text</SidePanel>} />
    );
    render(
      <>
        {one("Left", left)}
        {one("Right", right)}
      </>,
    );
    escape(button("Left row"));
    escape(within(screen.getByRole("complementary", { name: "Left item" })).getByRole("button", { name: "Close" }));
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([2, 0]);
    escape(document.body);
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([3, 1]);
  });

  it("is left to a field, a popover and an open dialog, and to whoever handled it", () => {
    const onClosed = vi.fn();
    render(
      <Page initial="two" onClosed={onClosed}>
        <input aria-label="In" />
        <textarea aria-label="Area" />
        <Select label="Pick" options={[{ value: "a", label: "A" }]} value="a" onChange={() => {}} />
        <div popover="auto">
          <button type="button">Menu item</button>
        </div>
        <div onKeyDown={(e) => e.preventDefault()}>
          <button type="button">Handled</button>
        </div>
      </Page>,
    );
    for (const label of ["Filter", "In", "Area", "Pick"]) escape(screen.getByLabelText(label));
    escape(screen.getByText("Menu item"));
    escape(button("Handled"));
    escape(button("Outside"));
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    escape(document.body);
    expect(onClosed).not.toHaveBeenCalled();
    dialog.remove();
    escape(document.body);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("does not close the detail shape", () => {
    const onClosed = vi.fn();
    render(<Page shape="detail" initial="two" onClosed={onClosed} />);
    for (const from of [button("two"), button("Act"), document.body]) escape(from);
    expect(onClosed).not.toHaveBeenCalled();
  });
});

describe("the focus after an item closes", () => {
  const closers: Array<[string, () => void]> = [
    ["Escape", () => escape(document.activeElement ?? document.body)],
    ["Close", () => press("Close")],
    ["Close in Safari", () => fireEvent.click(button("Close"))],
    ["Back", () => press("Back")],
    ["the browser's Back", () => act(() => setItem(undefined))],
  ];

  it("is on the row that opened it, however it closed", () => {
    for (const [how, close] of closers) {
      render(<Page />);
      press("two");
      close();
      expect(screen.queryByRole("complementary"), how).toBeNull();
      expect(document.activeElement, how).toBe(button("two"));
      cleanup();
    }
  });

  it("is on the first row when that one is gone", () => {
    for (const [how, close] of closers) {
      render(<Page />);
      press("two");
      act(() => setRows(["one", "three"]));
      close();
      expect(document.activeElement, how).toBe(button("one"));
      cleanup();
    }
  });

  it("goes to the row when only the focus, or only the last click, was inside", () => {
    render(<Page initial="two" />);
    button("Act").focus();
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(button("two"));
    cleanup();
    render(<Page initial="two" />);
    fireEvent.click(screen.getByText("About two"));
    expect(document.activeElement).toBe(document.body);
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(button("two"));
  });

  it("stays on a control outside", () => {
    render(<Page />);
    press("two");
    button("Outside").focus();
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(button("Outside"));
  });

  it("does not move when the user never used the component, or last clicked outside it", () => {
    render(<Page initial="two" />);
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(document.body);
    act(() => setItem("two"));
    fireEvent.click(screen.getByText("About two"));
    fireEvent.click(document.body);
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(document.body);
  });
});

describe("the focus when an item opens", () => {
  it("moves to Back when Back shows, and stays on the row when it does not", () => {
    render(<Page />);
    press("two");
    expect(document.activeElement).toBe(button("Back"));
    cleanup();
    hideBack();
    render(<Page />);
    press("two");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "two" }));
  });

  it("moves for an item that comes some renders after the click", () => {
    render(<Page wait />);
    press("two");
    act(() => setRows(["one", "two"]));
    act(() => setRows(["one", "two", "three"]));
    expect(document.activeElement).toBe(button("two"));
    act(() => setItem("two"));
    expect(document.activeElement).toBe(button("Back"));
  });

  it("stays for an item that opens by itself", () => {
    render(<Page initial="two" />);
    expect(document.activeElement).toBe(document.body);
    cleanup();
    render(<Page />);
    act(() => setItem("two"));
    expect(document.activeElement).toBe(document.body);
  });

  it("stays after a click elsewhere or a key press since the row's click", () => {
    const since: Array<[string, () => void]> = [
      ["another button of the list", () => press("Refresh")],
      ["a button outside", () => press("Outside")],
      ["a key", () => fireEvent.keyDown(button("two"), { key: "Tab" })],
    ];
    for (const [what, then] of since) {
      render(<Page wait />);
      press("two");
      then();
      const before = document.activeElement;
      act(() => setItem("two"));
      expect(document.activeElement, what).toBe(before);
      cleanup();
    }
  });

  it("stays for an item that appears with no new click, once one was opened and closed", () => {
    render(<Page />);
    press("two");
    // A click on another row while the item is open is used up when it closes.
    fireEvent.click(button("three"));
    act(() => setItem(undefined));
    expect(document.activeElement).toBe(button("three"));
    act(() => setItem("one"));
    expect(document.activeElement).toBe(button("three"));
  });

  it("moves for a click that lands on the text inside a row", () => {
    render(<Page />);
    const list = within(screen.getByRole("region", { name: "Work" }));
    fireEvent.click(list.getByText("two"));
    expect(document.activeElement).toBe(button("Back"));
  });
});
