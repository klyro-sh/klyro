import { configStaysOnMac } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";

/** What the Tailscale page shows in place of a control that works only on the localhost page. */
export const CHANGE_ON_MAC = "Change this on Klyro's Mac.";

export function OnMac() {
  return <span className="muted small">{CHANGE_ON_MAC}</span>;
}

/** Whether this page may not change a config key: the Tailscale page, for a key the server keeps on the Mac. */
export function useStaysOnMac(): (key: string) => boolean {
  const { remote } = useActions();
  return (key) => remote && configStaysOnMac(key);
}
