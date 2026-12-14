// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Badge, Button, Card, Table, type TableColumn } from "./index";

afterEach(cleanup);

describe("Badge", () => {
  it("gives each tone its class and renders its text, neutral by default", () => {
    render(
      <>
        <Badge>plain</Badge>
        {(["neutral", "accent", "good", "warn", "bad"] as const).map((tone) => (
          <Badge key={tone} tone={tone}>{`is ${tone}`}</Badge>
        ))}
      </>,
    );
    expect(screen.getByText("plain").className).toBe("k-badge k-badge-neutral");
    for (const tone of ["neutral", "accent", "good", "warn", "bad"]) expect(screen.getByText(`is ${tone}`).className).toBe(`k-badge k-badge-${tone}`);
  });

  it("renders markup in its text as text", () => {
    render(<Badge>{"<b>bold</b>"}</Badge>);
    const badge = screen.getByText("<b>bold</b>");
    expect(badge.children).toHaveLength(0);
  });
});

describe("Card", () => {
  it("with a title, is a section named by its heading at level 2, with its actions", () => {
    const onClick = vi.fn();
    render(
      <Card title="Track" actions={<Button onClick={onClick}>Edit</Button>}>
        Body
      </Card>,
    );
    const region = screen.getByRole("region", { name: "Track" });
    expect(region.tagName).toBe("SECTION");
    expect(region.className).toBe("k-card");
    const heading = within(region).getByRole("heading", { level: 2, name: "Track" });
    expect(heading.parentElement?.className).toBe("k-card-head");
    fireEvent.click(within(region).getByRole("button", { name: "Edit" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(region.textContent).toContain("Body");
  });

  it("puts the heading at level 3 when asked", () => {
    render(
      <Card title="Small" level={3}>
        x
      </Card>,
    );
    expect(within(screen.getByRole("region", { name: "Small" })).getByRole("heading", { level: 3, name: "Small" })).toBeTruthy();
  });

  it("without a title, is a plain div and not a region", () => {
    const { container } = render(<Card className="extra">Just text</Card>);
    expect(screen.queryByRole("region")).toBeNull();
    const card = container.firstElementChild;
    expect(card?.tagName).toBe("DIV");
    expect(card?.className).toBe("k-card extra");
  });
});

interface Row {
  id: string;
  name: string;
  count: number;
}

const COLUMNS: readonly TableColumn<Row>[] = [
  { key: "name", header: "Name", render: (r) => r.name },
  { key: "count", header: "Count", render: (r) => r.count, align: "end" },
];
const ROWS: readonly Row[] = [
  { id: "1", name: "one", count: 1 },
  { id: "2", name: "two", count: 2 },
];

describe("Table", () => {
  it("renders its caption, column headers and one row per item", () => {
    const rowKey = vi.fn((r: Row) => r.id);
    render(<Table caption="Counts" columns={COLUMNS} rows={ROWS} rowKey={rowKey} />);
    const table = screen.getByRole("table", { name: "Counts" });
    expect(table.className).toBe("k-table");
    expect(table.querySelector("caption")?.textContent).toBe("Counts");
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((h) => h.textContent)).toEqual(["Name", "Count"]);
    for (const h of headers) expect(h.getAttribute("scope")).toBe("col");
    const body = table.querySelector("tbody");
    expect(body?.querySelectorAll("tr")).toHaveLength(2);
    expect([...(body?.querySelectorAll("tr") ?? [])].map((tr) => tr.textContent)).toEqual(["one1", "two2"]);
    expect(rowKey).toHaveBeenCalledTimes(2);
    expect(rowKey).toHaveBeenNthCalledWith(1, ROWS[0]);
    expect(rowKey).toHaveBeenNthCalledWith(2, ROWS[1]);
  });

  it("adds k-cell-end to an end-aligned column's header and cells only", () => {
    render(<Table caption="Aligned" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    const table = screen.getByRole("table", { name: "Aligned" });
    const [nameHead, countHead] = within(table).getAllByRole("columnheader");
    expect(nameHead?.className).toBe("");
    expect(countHead?.className).toBe("k-cell-end");
    const cells = [...table.querySelectorAll("tbody td")];
    expect(cells.map((c) => c.className)).toEqual(["", "k-cell-end", "", "k-cell-end"]);
  });

  it("sits in a focusable region named by the caption", () => {
    render(<Table caption="Wrapped" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    const region = screen.getByRole("region", { name: "Wrapped" });
    expect(region.className).toBe("k-table-wrap");
    expect(region.tabIndex).toBe(0);
    expect(region.getAttribute("aria-label")).toBe("Wrapped");
    region.focus();
    expect(document.activeElement).toBe(region);
  });

  it("hides a captionHidden caption on screen but keeps it as the accessible name", () => {
    render(<Table caption="Hidden" captionHidden columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    const table = screen.getByRole("table", { name: "Hidden" });
    expect(table.querySelector("caption")?.className).toBe("k-sr-only");
    expect(screen.getByRole("region", { name: "Hidden" })).toBeTruthy();
  });

  it("with no rows, shows Nothing here in one cell spanning every column", () => {
    render(<Table caption="Empty" columns={COLUMNS} rows={[]} rowKey={(r) => r.id} />);
    const cells = screen.getByRole("table", { name: "Empty" }).querySelectorAll("tbody td");
    expect(cells).toHaveLength(1);
    expect((cells[0] as HTMLTableCellElement).colSpan).toBe(COLUMNS.length);
    expect(cells[0]?.textContent).toBe("Nothing here");
  });

  it("with no rows, shows the caller's empty content instead", () => {
    render(<Table caption="Custom" columns={COLUMNS} rows={[]} rowKey={(r) => r.id} empty="No tickets yet" />);
    const cells = screen.getByRole("table", { name: "Custom" }).querySelectorAll("tbody td");
    expect(cells).toHaveLength(1);
    expect((cells[0] as HTMLTableCellElement).colSpan).toBe(2);
    expect(cells[0]?.textContent).toBe("No tickets yet");
  });
});
