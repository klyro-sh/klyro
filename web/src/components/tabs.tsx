import { type KeyboardEvent, type ReactNode, useId, useRef } from "react";
import { classes } from "./classes";

export type TabItem = { id: string; label: string; panel: ReactNode };

export type TabsProps = {
  /** The tablist's accessible name. */
  label: string;
  tabs: readonly TabItem[];
  /** The selected tab's id; one that matches no tab means the first. */
  selected: string;
  onSelect(id: string): void;
  className?: string | undefined;
  /** Leaves out the tablist, where the page names and changes the panel another way. The panel stays the same element, with no role, name or tab stop. */
  listHidden?: boolean | undefined;
};

/** Controlled tabs: arrow keys, Home and End select a tab and focus it. Only the selected panel renders, always in the same place: tabs that share one panel element keep it mounted, with its state and drafts. */
export function Tabs({ label, tabs, selected, onSelect, className, listHidden = false }: TabsProps) {
  const id = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const current = tabs.find((tab) => tab.id === selected) ?? tabs[0];
  const tabId = (index: number) => `${id}-tab-${index}`;
  const panelId = `${id}-panel`;
  const currentIndex = current === undefined ? -1 : tabs.indexOf(current);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (tabs.length === 0) return;
    let next: number | undefined;
    if (event.key === "ArrowRight") next = (currentIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    const tab = next === undefined ? undefined : tabs[next];
    if (next === undefined || tab === undefined) return;
    event.preventDefault();
    onSelect(tab.id);
    (listRef.current?.children[next] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className={classes("k-tabs", className)}>
      {!listHidden && (
        <div ref={listRef} className="k-tablist" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
          {tabs.map((tab, index) => {
            const isCurrent = tab === current;
            return (
              <button
                key={tab.id}
                id={tabId(index)}
                type="button"
                role="tab"
                className="k-tab"
                aria-selected={isCurrent}
                aria-controls={isCurrent ? panelId : undefined}
                tabIndex={isCurrent ? 0 : -1}
                onClick={() => onSelect(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}
      {current !== undefined && (
        <div id={panelId} className="k-tabpanel" {...(listHidden ? {} : { role: "tabpanel", "aria-labelledby": tabId(currentIndex), tabIndex: 0 })}>
          {current.panel}
        </div>
      )}
    </div>
  );
}
