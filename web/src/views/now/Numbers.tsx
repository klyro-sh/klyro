import type { ReactNode } from "react";
import type { Numbers as NumbersOf } from "./ticket-state";

/** The third line of a card: the number of its issue, of its pull request, or of both. Nothing where neither is known. */
export function Numbers({ issue, pull }: NumbersOf): ReactNode {
  if (issue === undefined && pull === undefined) return null;
  return (
    <>
      {" "}
      <span className="now-ticket-numbers">
        {issue !== undefined && (
          <span>
            <svg className="now-ticket-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" />
              <circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" />
            </svg>
            {issue}
            {pull !== undefined && <span className="sr-only">,</span>}
          </span>
        )}
        {issue !== undefined && pull !== undefined && " "}
        {pull !== undefined && (
          <span>
            <svg className="now-ticket-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="4" cy="3.5" r="1.75" />
              <circle cx="4" cy="12.5" r="1.75" />
              <circle cx="12" cy="5.5" r="1.75" />
              <path d="M4 5.25v5.5M12 7.25c0 2.5-3 2.5-8 3.5" />
            </svg>
            {pull}
          </span>
        )}
      </span>
    </>
  );
}
