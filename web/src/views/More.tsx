import { type MouseEvent, useSyncExternalStore } from "react";
import type { ShippedView } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { AwayLine } from "../away";
import { LinkRow, Toggle } from "../components";
import { fresh, useHealthLine } from "../counts";
import { isLocalOnly } from "../places";
import { appliedTheme, onThemeChange, setTheme } from "../theme";
import { usePoll } from "../usePoll";
import { SignOut } from "./settings/SignOut";
import "./more.css";

/** The places the rows open. */
export type MorePlace = "/shipped" | "/memory" | "/environments" | "/system?tab=health" | "/settings";
type Go = (event: MouseEvent<HTMLAnchorElement>, to: MorePlace) => void;

/** What the phone's bar has no room for: the other places, away mode and the dark theme; and Sign out where Settings, which has it, is not served. */
export function More({ go }: { go: Go }) {
  const { remote, full } = useActions();
  const all = !remote || full;
  return (
    <section className="view more">
      <div className="view-head">
        <h1>More</h1>
      </div>
      {/* Over Tailscale with remote.full off these pages are not served, nor is what their rows read. */}
      {all && <Places go={go} remote={remote} />}
      <AwayLine />
      <DarkTheme />
      {!all && <SignOut />}
    </section>
  );
}

function Places({ go, remote }: { go: Go; remote: boolean }) {
  const shipped = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged"] });
  const health = useHealthLine();
  // Over Tailscale a place that only the localhost page has gets no row.
  const row = (label: string, to: MorePlace, value: string) => !(remote && isLocalOnly(to)) && <LinkRow label={label} to={to} value={value} onClick={(e) => go(e, to)} />;
  return (
    <div className="more-places">
      {row("Shipped", "/shipped", fresh(shipped, (view) => `${view.total} in the last 7 days`) ?? "Merged tickets")}
      {row("Memory", "/memory", "Facts sessions saved, and your rulings")}
      {row("Environments", "/environments", "Secrets workers may use, and where")}
      {row("System", "/system?tab=health", health ?? "Health, Updates, Improve, Activity and SBOMs")}
      {row("Settings", "/settings", "Workers, roles, tracks and access")}
    </div>
  );
}

function DarkTheme() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  return <Toggle label="Dark theme" hint="On this device only" checked={theme === "dark"} onChange={(dark) => setTheme(dark ? "dark" : "light")} />;
}
