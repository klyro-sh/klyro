import { Tabs } from "../components";
import { Health } from "./Health";
import { Improve } from "./Improve";
import { Updates } from "./Updates";

const TABS = [
  { id: "health", label: "Health", panel: <Health /> },
  { id: "updates", label: "Updates", panel: <Updates /> },
  { id: "improve", label: "Improve", panel: <Improve /> },
] as const;
export type SystemTab = (typeof TABS)[number]["id"];

/** The System page: its heading, then one of three views under the tab the address names. */
export function System({ tab, onTab }: { tab: SystemTab; onTab: (tab: SystemTab) => void }) {
  return (
    <>
      <h1>System</h1>
      <Tabs
        label="System"
        tabs={TABS}
        selected={tab}
        onSelect={(id) => {
          const next = TABS.find((t) => t.id === id);
          if (next !== undefined && next.id !== tab) onTab(next.id);
        }}
      />
    </>
  );
}
