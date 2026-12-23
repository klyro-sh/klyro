import { type MouseEvent, useSyncExternalStore } from "react";
import type { ShippedView } from "../../../src/web/shared";
import type { HealthView } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { type Away, useAway } from "../away";
import { Button, LinkRow, Toggle } from "../components";
import { appliedTheme, onThemeChange, setTheme } from "../theme";
import { usePoll } from "../usePoll";
import "./more.css";

/** The places the rows open. */
export type MorePlace = "/shipped" | "/memory" | "/system?tab=health" | "/settings";
type Go = (event: MouseEvent<HTMLAnchorElement>, to: MorePlace) => void;

const HEALTH_MS = 10 * 60_000;

const AWAY_LINE: Record<Away["state"], string> = { off: "Away is off", on: "Away is on", hours: "Away is on (away hours)" };

/** What the phone's bar has no room for: the other places, away mode and the dark theme. */
export function More({ go }: { go: Go }) {
  const { remote, full } = useActions();
  return (
    <section className="view more">
      <div className="view-head">
        <h1>More</h1>
      </div>
      {/* Over Tailscale with remote.full off these pages are not served, nor is what their rows read. */}
      {(!remote || full) && <Places go={go} />}
      <AwayLine />
      <DarkTheme />
    </section>
  );
}

function Places({ go }: { go: Go }) {
  const shipped = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged"] });
  // A read the server's five-minute cache does not answer runs every check, a git fetch and calls to GitHub included: read it seldom.
  const health = usePoll(() => api<HealthView>("/api/health"), HEALTH_MS, { on: [], always: true });
  const row = (label: string, to: MorePlace, value: string) => <LinkRow label={label} to={to} value={value} onClick={(e) => go(e, to)} />;
  return (
    <div className="more-places">
      {row("Shipped", "/shipped", fresh(shipped, (view) => `${view.total} in the last 7 days`) ?? "Merged tickets")}
      {row("Memory", "/memory", "Facts sessions saved, and your rulings")}
      {row("System", "/system?tab=health", fresh(health, toFix) ?? "Health, Updates and Improve")}
      {row("Settings", "/settings", "Workers, roles, tracks and access")}
    </div>
  );
}

/** The status `say` makes of the data; undefined before the first answer and after a failed read, which keeps the old data. */
function fresh<T>({ data, error }: { data: T | undefined; error: string | undefined }, say: (data: T) => string): string | undefined {
  return data === undefined || error !== undefined ? undefined : say(data);
}

function toFix({ checks }: HealthView): string {
  const failed = checks.filter((c) => c.status === "fail").length;
  return failed === 0 ? "No check failed" : `${failed} to fix`;
}

function AwayLine() {
  const away = useAway();
  if (away === undefined) return null;
  return (
    <div className="more-away">
      <p>
        <strong>{AWAY_LINE[away.state]}</strong> <span className="muted">{away.hours}</span>
      </p>
      <Button variant="secondary" onClick={away.press}>
        {away.label}
      </Button>
    </div>
  );
}

function DarkTheme() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  return <Toggle label="Dark theme" hint="On this device only" checked={theme === "dark"} onChange={(dark) => setTheme(dark ? "dark" : "light")} />;
}
