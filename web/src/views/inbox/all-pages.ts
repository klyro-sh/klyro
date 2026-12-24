import { useActions } from "../../action-dialog";

/** Whether this listener serves the Board and Shipped: over Tailscale only with `remote.full` on. */
export function useAllPages(): boolean {
  const { remote, full } = useActions();
  return !remote || full;
}
