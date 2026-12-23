import { createContext, type ReactNode, useContext } from "react";
import type { AwayView } from "../../src/web/shared-actions";
import { useActions } from "./action-dialog";
import { api } from "./api";
import { Button } from "./components";
import { usePoll } from "./usePoll";

/** Away mode as the page shows it, and the button that switches the owner's flag. */
export interface Away {
  /** Off, on by the owner's flag, or on by the clock in the away hours. */
  readonly state: "off" | "on" | "hours";
  /** The away hours in words, or that there are none. */
  readonly hours: string;
  /** The button's label. */
  readonly label: string;
  /** Asks the owner before the flag changes. */
  readonly press: () => void;
}

const AwayContext = createContext<Away | undefined>(undefined);

/** Away mode for its line; undefined until the server answers, and for a server without the away routes. */
function useAway(): Away | undefined {
  return useContext(AwayContext);
}

/** Reads away mode once for everything on the page that shows it. It goes inside the ActionHost, whose dialog asks. */
export function AwayProvider({ children }: { children: ReactNode }) {
  return <AwayContext.Provider value={usePolledAway()}>{children}</AwayContext.Provider>;
}

function usePolledAway(): Away | undefined {
  const { ask } = useActions();
  // Away mode also turns on by the clock, which no stream event reports: keep polling.
  const { data: view } = usePoll(() => api<AwayView>("/api/away"), 60_000, { on: ["away", "config"], always: true });
  if (view === undefined) return undefined;
  const state = !view.away ? "off" : view.why === "hours" ? "hours" : "on";
  const on = !(view.away && view.why === "flag");
  // Away already, by the clock: the owner's flag keeps it on once the hours end.
  const keep = state === "hours";
  const label = keep ? "Keep on" : on ? "Turn on" : "Turn off";
  return {
    state,
    hours: view.hours !== null ? `away hours ${view.hours.start}–${view.hours.end} ${view.timeZone}` : "no away hours",
    label,
    press: () =>
      ask({
        title: keep ? "Keep away mode on after the away hours?" : on ? "Turn away mode on?" : "Turn away mode off?",
        text: keep
          ? "It is on now because of your away hours. This keeps it on after they end, until you type in a session or turn it off."
          : on
            ? "Sessions are told you are away, decide what they can and leave the rest in the decision inbox, until you type in a session or turn it off."
            : "Inside your away hours it still turns on after 30 minutes without a prompt from you.",
        build: () => ({ kind: "away", on }),
        runLabel: label,
      }),
  };
}

const AWAY_LINE: Record<Away["state"], string> = { off: "Away is off", on: "Away is on", hours: "Away is on (away hours)" };

/** Whether away mode is on and why, the away hours, and the button that switches the owner's flag: at the sidebar's foot and on the More page. */
export function AwayLine() {
  const away = useAway();
  if (away === undefined) return null;
  return (
    <div className="away-line">
      <p>
        <strong>{AWAY_LINE[away.state]}</strong> <span className="muted">{away.hours}</span>
      </p>
      <Button variant="secondary" onClick={away.press}>
        {away.label}
      </Button>
    </div>
  );
}
