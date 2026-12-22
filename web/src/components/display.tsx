import { type ReactNode, useId } from "react";
import { classes } from "./classes";
import { EmptyState } from "./states";

export type BadgeTone = "neutral" | "accent" | "good" | "warn" | "bad";

export interface BadgeProps {
  tone?: BadgeTone | undefined;
  /** Text only: the words carry the meaning, never the colour alone. */
  children: string;
  className?: string | undefined;
}

/** A short word or phrase in the colour of one of five tones. */
export function Badge({ tone = "neutral", children, className }: BadgeProps) {
  return <span className={classes("k-badge", `k-badge-${tone}`, className)}>{children}</span>;
}

export interface CardProps {
  title?: ReactNode;
  level?: 2 | 3 | undefined;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
}

/** A panel. With a title it is a section named by its heading, with `actions` beside the heading. */
export function Card({ title, level = 2, actions, children, className }: CardProps) {
  const headingId = useId();
  if (title === undefined || title === null) return <div className={classes("k-card", className)}>{children}</div>;
  const Heading = level === 3 ? "h3" : "h2";
  return (
    <section className={classes("k-card", className)} aria-labelledby={headingId}>
      <div className="k-card-head">
        <Heading id={headingId}>{title}</Heading>
        {actions}
      </div>
      {children}
    </section>
  );
}

export interface TableColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  align?: "start" | "end" | undefined;
}

export interface TableProps<T> {
  caption: string;
  /** Hides the caption on screen; it still names the table and its scroll region. */
  captionHidden?: boolean | undefined;
  columns: readonly TableColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  /** What the table shows with no rows; "Nothing here" by default. */
  empty?: ReactNode;
  className?: string | undefined;
}

/** A data table in a keyboard-scrollable region, so a wide table scrolls on a narrow screen. */
export function Table<T>({ caption, captionHidden = false, columns, rows, rowKey, empty, className }: TableProps<T>) {
  const end = (column: TableColumn<T>) => (column.align === "end" ? "k-cell-end" : undefined);
  return (
    <div className={classes("k-table-wrap", className)} role="region" aria-label={caption} tabIndex={0}>
      <table className="k-table">
        <caption className={captionHidden ? "k-sr-only" : undefined}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={end(c)}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length}>{empty ?? <EmptyState title="Nothing here" />}</td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((c) => (
                  <td key={c.key} className={end(c)}>
                    {c.render(row)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
