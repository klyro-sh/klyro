import { type ButtonHTMLAttributes, type ReactNode, useEffect, useId, useLayoutEffect, useRef } from "react";
import { Button } from "./button";
import { classes } from "./classes";

export type ListRowProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title" | "aria-pressed" | "children"> & {
  title: string;
  meta?: string | undefined;
  /** Text or a Badge, at the right. */
  status?: ReactNode;
  /** A short text at the left, such as a time. */
  lead?: string | undefined;
  /** A coloured dot. `meta` or `status` says the same in words. */
  dot?: "good" | "warn" | "bad" | "idle" | undefined;
  chosen: boolean;
};

/** One row of a list: a native button, pressed while its item is chosen. */
export function ListRow({ title, meta, status, lead, dot, chosen, type = "button", className, ...rest }: ListRowProps) {
  return (
    <button {...rest} type={type} aria-pressed={chosen} className={classes("k-row", className)}>
      {lead !== undefined && <><span className="k-row-lead">{lead}</span> </>}
      {dot !== undefined && <span className={`k-row-dot k-row-dot-${dot}`} aria-hidden="true" />}
      <span className="k-row-text">
        <span className="k-row-title">{title}</span>
        {meta !== undefined && <> <span className="k-row-meta">{meta}</span></>}
      </span>
      {status !== undefined && status !== null && status !== false && <> <span className="k-row-status">{status}</span></>}
    </button>
  );
}

export interface SidePanelProps {
  /** The panel's heading and accessible name. */
  title: string;
  level?: 2 | 3 | undefined;
  /** Called by Close and by Escape. */
  onClose: () => void;
  children: ReactNode;
}

/** A panel beside a list, closed with its button or Escape. */
export function SidePanel({ title, level = 2, onClose, children }: SidePanelProps) {
  const headingId = useId();
  const ref = useRef<HTMLElement>(null);
  const Heading = level === 3 ? "h3" : "h2";

  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  // On the document: after a click on plain text the focus is on the body, not in the panel.
  // A page mounts one panel. With two, Escape from the body closes both, on purpose: nothing says which one it is for.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = ref.current;
      const target = event.target;
      if (event.key !== "Escape" || event.defaultPrevented || panel === null || !(target instanceof Element)) return;
      if (document.querySelector("dialog[open]") !== null) return;
      // Their Escape is their own.
      if (target.matches("input, textarea, .k-select") || target.closest("[popover]") !== null) return;
      const holder = panel.closest(".k-list-detail") ?? panel;
      if (target === document.body || holder.contains(target)) close.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <aside ref={ref} className="k-side-panel" aria-labelledby={headingId}>
      <div className="k-side-panel-head">
        <Heading id={headingId}>{title}</Heading>
        <Button variant="text" className="k-side-panel-close" onClick={() => onClose()}>
          Close
        </Button>
      </div>
      {children}
    </aside>
  );
}

export type ListDetailProps = {
  list: ReactNode;
  /** The list's accessible name. */
  listLabel: string;
  /** The open item; undefined, null or false while nothing is open. */
  detail?: ReactNode;
  onClose: () => void;
  className?: string | undefined;
} & (
  | {
      /** A narrow list with the item beside it. */
      shape: "detail";
      /** The item's accessible name. */
      detailLabel: string;
      /** What the item's column shows on a wide screen with nothing open. */
      empty?: ReactNode;
    }
  | {
      /** A list at full width until an item opens; `detail` is a SidePanel, which names itself. */
      shape: "panel";
    }
);

/** Calls `run` just before React takes the children off the page: a layout effect's cleanup is the last moment they are there. */
function BeforeRemoval({ run, children }: { run: () => void; children: ReactNode }) {
  const latest = useRef(run);
  useLayoutEffect(() => {
    latest.current = run;
  });
  useLayoutEffect(() => () => latest.current(), []);
  return children;
}

/**
 * A list beside its chosen item. On a phone the open item takes the list's place, with Back above it;
 * components.css decides that, so the list stays mounted and keeps its state.
 */
export function ListDetail(props: ListDetailProps) {
  const { shape, list, listLabel, detail, onClose, className } = props;
  const open = detail !== undefined && detail !== null && detail !== false;
  const root = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  /** A row was clicked, and no item has opened and nothing else was clicked or pressed since. */
  const armed = useRef(false);
  const clickedInside = useRef(false);
  const focusWasInside = useRef(false);
  /** The chosen row, from the last render with an item. */
  const row = useRef<Element | null>(null);

  useEffect(() => {
    // Clicks are tracked because Safari does not focus a clicked button, and in the capture phase
    // because the clicked button may be gone once its own handler has run.
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      clickedInside.current = target !== null && root.current?.contains(target) === true;
      armed.current = target !== null && listRef.current?.contains(target) === true && target.closest("button[aria-pressed]") !== null;
    };
    const onKeyDown = () => {
      armed.current = false;
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const chosen = listRef.current?.querySelector('[aria-pressed="true"]') ?? null;
    // The item's column stays mounted while another item takes its place, so it would keep the last one's scroll.
    const column = root.current?.querySelector(":scope > .k-list-detail-item");
    if (column && chosen !== row.current) column.scrollTop = 0;
    row.current = chosen;
  });

  useLayoutEffect(() => {
    const wasArmed = armed.current;
    armed.current = false;
    if (open) {
      // Back shows only on a phone, where the row that had the focus is now hidden.
      const back = root.current?.querySelector<HTMLElement>(".k-list-detail-back");
      if (wasArmed && back && getComputedStyle(back).display !== "none") back.focus();
      return;
    }
    if (!focusWasInside.current && !clickedInside.current) return;
    focusWasInside.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body && root.current?.contains(active) !== true) return;
    const chosen = row.current !== null && listRef.current?.contains(row.current) === true ? row.current : listRef.current?.querySelector("button");
    if (chosen instanceof HTMLElement) chosen.focus();
  }, [open]);

  const item = open && (
    <BeforeRemoval
      run={() => {
        focusWasInside.current = root.current?.contains(document.activeElement) === true;
      }}
    >
      <Button variant="text" className="k-list-detail-back" onClick={() => onClose()}>
        Back
      </Button>
      {detail}
    </BeforeRemoval>
  );

  return (
    <div ref={root} className={classes("k-list-detail", `k-list-detail-${shape}`, open && "k-list-detail-open", className)}>
      <section ref={listRef} className="k-list-detail-list" aria-label={listLabel}>
        {list}
      </section>
      {props.shape === "detail" ? (
        <section className="k-list-detail-item" aria-label={props.detailLabel}>
          {open ? item : props.empty}
        </section>
      ) : (
        open && <div className="k-list-detail-item">{item}</div>
      )}
    </div>
  );
}
