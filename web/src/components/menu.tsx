import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, IconButton } from "./button";
import { classes } from "./classes";

/** A rectangle in CSS px from the viewport's top left, as getBoundingClientRect gives it. */
export type AnchorRect = { top: number; left: number; width: number; height: number };
export type Size = { width: number; height: number };
/** Where a popover goes: its top left in CSS px from the viewport's top left, and the anchor's side it sits on. */
export type Placement = { top: number; left: number; side: "below" | "above" };

/** The space between the anchor and the popover. */
const GAP = 4;
/** The least space kept between the popover and the viewport's edges. */
const EDGE = 8;

/** Keeps `value` within [low, high]; when the size is too big for the viewport, `low`. */
function clamp(value: number, low: number, high: number): number {
  if (high < low) return low;
  return Math.min(Math.max(value, low), high);
}

/**
 * Places a popover of `size` next to `anchor` inside `viewport`: below it if it fits,
 * else above it, else on the side with more room; aligned to the anchor's left edge,
 * or its right edge near the viewport's right. Always at least EDGE from every edge
 * the popover fits within.
 */
export function placePopover(anchor: AnchorRect, size: Size, viewport: Size): Placement {
  const below = anchor.top + anchor.height + GAP;
  const above = anchor.top - GAP - size.height;
  let side: Placement["side"];
  let top: number;
  if (below + size.height <= viewport.height - EDGE) {
    side = "below";
    top = below;
  } else if (above >= EDGE) {
    side = "above";
    top = above;
  } else {
    const roomBelow = viewport.height - (anchor.top + anchor.height);
    side = roomBelow >= anchor.top ? "below" : "above";
    top = side === "below" ? below : above;
  }
  // Also keeps a panel inside when its anchor sits at or past the viewport's edge.
  top = clamp(top, EDGE, viewport.height - EDGE - size.height);

  let left = anchor.left;
  if (left + size.width > viewport.width - EDGE) left = anchor.left + anchor.width - size.width;
  left = clamp(left, EDGE, viewport.width - EDGE - size.width);
  return { top, left, side };
}

export type MenuItem = {
  label: string;
  /** A second line that says what the item does: its description, not part of its name. */
  hint?: string | undefined;
  onSelect(): void;
  disabled?: boolean | undefined;
  tone?: "danger" | undefined;
};

export type MenuProps = {
  /** The trigger's accessible name and the menu's aria-label; the trigger's text without an icon. */
  label: string;
  /** Names the trigger and the menu in place of `label`, which it must hold, where several menus show one label. */
  accessibleName?: string | undefined;
  /** Makes the trigger an IconButton showing this icon. */
  icon?: ReactNode;
  items: readonly MenuItem[];
  className?: string | undefined;
};

/** A button that opens a list of actions in a popover. */
export function Menu({ label, accessibleName, icon, items, className }: MenuProps) {
  const id = useId();
  const menuId = `${id}-menu`;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Whether the menu was open when the trigger was pressed: a light dismiss from that same press must not reopen it.
  const openAtPress = useRef<boolean | undefined>(undefined);

  // The item that last had the focus: a new label makes a new button, which would leave the focus nowhere.
  const lastItem = useRef<Element | null>(null);

  const trigger = () => rootRef.current?.querySelector<HTMLButtonElement>(":scope > button") ?? null;
  const close = () => {
    setOpen(false);
    trigger()?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const button = trigger();
    if (panel === null || button === null) return;
    if (typeof panel.showPopover === "function") panel.showPopover();
    const a = button.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    const place = placePopover(
      { top: a.top, left: a.left, width: a.width, height: a.height },
      { width: p.width, height: p.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    panel.style.setProperty("top", `${place.top}px`);
    panel.style.setProperty("left", `${place.left}px`);
    (enabledItems(panel)[0] ?? allItems(panel)[0])?.focus();

    const onToggle = (event: Event) => {
      if ((event as Event & { newState?: string }).newState !== "closed") return;
      // A click outside has already moved focus where the owner clicked: keep it there.
      const active = document.activeElement;
      const lost = active === null || active === document.body || panel.contains(active);
      setOpen(false);
      if (lost) trigger()?.focus();
    };
    panel.addEventListener("toggle", onToggle);
    return () => panel.removeEventListener("toggle", onToggle);
  }, [open]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || panel === null || lastItem.current?.isConnected !== false) return;
    lastItem.current = null;
    if (document.activeElement === null || document.activeElement === document.body) (enabledItems(panel)[0] ?? allItems(panel)[0])?.focus();
  }, [open, items]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const panel = event.currentTarget;
    if (event.key === "Escape") {
      // Stopped here, so a Menu inside a Dialog closes only itself.
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      // Focus goes back to the trigger first, so the browser's Tab moves on from there.
      close();
      return;
    }
    const enabled = enabledItems(panel);
    if (enabled.length === 0) return;
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % enabled.length;
    else if (event.key === "ArrowUp") next = at < 0 ? enabled.length - 1 : (at - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = enabled.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    enabled[next]?.focus();
  };

  const triggerProps = {
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    "aria-controls": open ? menuId : undefined,
    onPointerDown: () => {
      openAtPress.current = open;
    },
    // A press that ends without a click must not leave its record for the next keyboard click.
    onPointerCancel: () => {
      openAtPress.current = undefined;
    },
    onKeyDown: () => {
      openAtPress.current = undefined;
    },
    onClick: () => {
      const wasOpen = openAtPress.current ?? open;
      openAtPress.current = undefined;
      if (wasOpen) close();
      else setOpen(true);
    },
  };

  return (
    <span ref={rootRef} className={classes("k-menu-root", className)}>
      {icon !== undefined ? (
        <IconButton label={accessibleName ?? label} {...triggerProps}>
          {icon}
        </IconButton>
      ) : (
        <Button variant="secondary" size="sm" aria-label={accessibleName} {...triggerProps}>
          {label}
        </Button>
      )}
      {open && (
        <div ref={panelRef} id={menuId} className="k-menu" popover="auto" role="menu" aria-label={accessibleName ?? label} onFocus={(event) => (lastItem.current = event.target)} onKeyDown={onKeyDown}>
          {items.map((item, index) => (
            <button
              key={`${index}-${item.label}`}
              type="button"
              role="menuitem"
              className={classes("k-menu-item", item.tone === "danger" && "k-menu-item-danger")}
              aria-labelledby={item.hint === undefined ? undefined : `${menuId}-${index}-label`}
              aria-describedby={item.hint === undefined ? undefined : `${menuId}-${index}-hint`}
              aria-disabled={item.disabled === true ? "true" : undefined}
              onClick={() => {
                if (item.disabled === true) return;
                item.onSelect();
                close();
              }}
            >
              {item.hint === undefined ? (
                item.label
              ) : (
                <>
                  <span id={`${menuId}-${index}-label`}>{item.label}</span>
                  <span id={`${menuId}-${index}-hint`} className="k-menu-item-hint">
                    {item.hint}
                  </span>
                </>
              )}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

function allItems(panel: HTMLElement): HTMLButtonElement[] {
  return [...panel.querySelectorAll<HTMLButtonElement>(".k-menu-item")];
}

function enabledItems(panel: HTMLElement): HTMLButtonElement[] {
  return allItems(panel).filter((item) => item.getAttribute("aria-disabled") !== "true");
}
