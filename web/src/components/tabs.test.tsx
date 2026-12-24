// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type TabItem, Tabs } from "./index";

afterEach(cleanup);

const TABS: readonly TabItem[] = [
  { id: "general", label: "General", panel: <p>General settings</p> },
  { id: "tracks", label: "Tracks", panel: <p>Track settings</p> },
  { id: "roles", label: "Roles", panel: <p>Role settings</p> },
];

function Stateful({ start, onSelect }: { start: string; onSelect: (id: string) => void }) {
  const [selected, setSelected] = useState(start);
  return (
    <Tabs
      label="Settings"
      tabs={TABS}
      selected={selected}
      onSelect={(id) => {
        onSelect(id);
        setSelected(id);
      }}
    />
  );
}

const tab = (name: string) => screen.getByRole("tab", { name });

describe("Tabs", () => {
  it("names the tablist, marks the selected tab with a roving tabIndex, and shows only its panel", () => {
    render(<Tabs label="Settings" tabs={TABS} selected="tracks" onSelect={() => {}} />);
    const list = screen.getByRole("tablist", { name: "Settings" });
    expect(list.className).toBe("k-tablist");
    expect(tab("Tracks").getAttribute("aria-selected")).toBe("true");
    expect(tab("Tracks").tabIndex).toBe(0);
    expect(tab("General").getAttribute("aria-selected")).toBe("false");
    expect(tab("General").tabIndex).toBe(-1);
    expect(tab("Roles").tabIndex).toBe(-1);
    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(1);
    expect(screen.getByRole("tabpanel", { name: "Tracks" }).textContent).toBe("Track settings");
    expect(panels[0]?.tabIndex).toBe(0);
    expect(tab("Tracks").getAttribute("aria-controls")).toBe(panels[0]?.id);
    expect(tab("General").hasAttribute("aria-controls")).toBe(false);
  });

  it("keeps a panel element that tabs share mounted when the selected tab changes", () => {
    const shared = <input aria-label="Draft" />;
    const tabs = TABS.map((item) => ({ ...item, panel: shared }));
    const at = (selected: string) => <Tabs label="Settings" tabs={tabs} selected={selected} onSelect={() => {}} />;
    const { rerender } = render(at("general"));
    const input = screen.getByLabelText("Draft") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "kept" } });
    for (const id of ["tracks", "roles", "general"]) {
      rerender(at(id));
      expect(screen.getByLabelText("Draft")).toBe(input);
      expect(input.value).toBe("kept");
    }
  });

  it("selects the next tab with ArrowRight, wrapping from the last to the first, and focuses it", () => {
    const onSelect = vi.fn();
    render(<Stateful start="roles" onSelect={onSelect} />);
    fireEvent.keyDown(tab("Roles"), { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith("general");
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("General"));
  });

  it("selects the previous tab with ArrowLeft, wrapping from the first to the last, and focuses it", () => {
    const onSelect = vi.fn();
    render(<Stateful start="general" onSelect={onSelect} />);
    fireEvent.keyDown(tab("General"), { key: "ArrowLeft" });
    expect(onSelect).toHaveBeenLastCalledWith("roles");
    expect(document.activeElement).toBe(tab("Roles"));
  });

  it("selects the first and last tabs with Home and End", () => {
    const onSelect = vi.fn();
    render(<Stateful start="tracks" onSelect={onSelect} />);
    fireEvent.keyDown(tab("Tracks"), { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith("roles");
    expect(document.activeElement).toBe(tab("Roles"));
    fireEvent.keyDown(tab("Roles"), { key: "Home" });
    expect(onSelect).toHaveBeenLastCalledWith("general");
    expect(document.activeElement).toBe(tab("General"));
    expect(screen.getByRole("tabpanel", { name: "General" })).not.toBeNull();
  });

  it("treats an unknown selected id as the first tab without calling onSelect", () => {
    const onSelect = vi.fn();
    render(<Tabs label="Settings" tabs={TABS} selected="gone" onSelect={onSelect} />);
    expect(tab("General").tabIndex).toBe(0);
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    expect(tab("Tracks").tabIndex).toBe(-1);
    expect(screen.getByRole("tabpanel", { name: "General" }).textContent).toBe("General settings");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("leaves out the tablist with listHidden, and keeps the panel's element when that changes", () => {
    const at = (listHidden: boolean) => <Tabs label="Settings" tabs={TABS} selected="tracks" onSelect={() => {}} listHidden={listHidden} />;
    const { rerender } = render(at(false));
    const panel = screen.getByRole("tabpanel");
    rerender(at(true));
    for (const role of ["tablist", "tab", "tabpanel"]) expect(screen.queryByRole(role), role).toBeNull();
    expect(document.querySelector(".k-tabpanel")).toBe(panel);
    expect(["role", "aria-labelledby", "tabindex"].filter((name) => panel.hasAttribute(name))).toEqual([]);
    expect(panel.textContent).toBe("Track settings");
    rerender(at(false));
    expect(screen.getByRole("tabpanel", { name: "Tracks" })).toBe(panel);
    expect(panel.tabIndex).toBe(0);
  });
});
