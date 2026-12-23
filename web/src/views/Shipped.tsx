import type { ShippedView } from "../../../src/web/shared";
import { api } from "../api";
import { EmptyState, ErrorState, LoadingState } from "../components";
import { RelatedBar } from "../related";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import "./shipped.css";

export function Shipped() {
  const polled = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged", "ticket-closed"] });
  const data = polled.data;
  const { nameOf } = useTrackNames();
  return (
    <section className="view">
      <div className="view-head">
        <h1>Shipped</h1>
        {data !== undefined && (
          <span className="muted">
            {data.total} merged in the last 7 days ({data.timeZone})
          </span>
        )}
      </div>
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={polled.reload} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data?.unread !== undefined && <ErrorState title="Some tracks could not be read" message={`Could not read the events of ${data.unread.join(", ")}.`} />}
      {data !== undefined && data.days.length === 0 && <EmptyState title="Nothing merged in the last 7 days." />}
      {data?.days.map((day) => (
        <section key={day.date} className="shipped-day" aria-label={day.date}>
          <h2>{formatDay(day.date)}</h2>
          <ul className="shipped-list">
            {day.items.map((item) => (
              <li key={`${item.pr ?? ""}${item.at}`}>
                <span className="shipped-time">{new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: data.timeZone })}</span>
                <span className="shipped-item">
                  {item.ticket !== undefined && <strong>{item.ticket}</strong>} {item.title ?? item.detail}
                  {item.closed === true && item.title !== undefined && <span className="muted"> · {item.detail}</span>}
                  {item.pr !== undefined && <span className="muted"> · PR {item.pr}</span>}
                </span>
                <span className="shipped-track" title={item.track}>
                  {nameOf(item.track)}
                </span>
                <RelatedBar links={item.related} label={`Related to ${item.ticket ?? item.track}`} className="shipped-related" />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

/** "Wednesday, 10 December" for a YYYY-MM-DD day. */
function formatDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}
