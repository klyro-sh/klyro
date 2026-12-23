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

/** The System page: one of three views, each with its own heading, under the tab the address names. */
export function System({ tab, onTab }: { tab: SystemTab; onTab: (tab: SystemTab) => void }) {
  return (
    <Tabs
      label="System"
      tabs={TABS}
      selected={tab}
      onSelect={(id) => {
        const next = TABS.find((t) => t.id === id);
        if (next !== undefined && next.id !== tab) onTab(next.id);
      }}
    />
  );
}
