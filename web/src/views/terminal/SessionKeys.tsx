import { Button } from "../../components";

export type SessionKey = "Esc" | "Ctrl C" | "Up" | "Down" | "Enter";

const KEYS: readonly SessionKey[] = ["Esc", "Ctrl C", "Up", "Down", "Enter"];

/** What a key types, as xterm.js sends it: the arrows differ in application cursor mode. */
export function keyBytes(key: SessionKey, applicationCursor: boolean): string {
  const arrow = applicationCursor ? "\x1bO" : "\x1b[";
  switch (key) {
    case "Esc":
      return "\x1b";
    case "Ctrl C":
      return "\x03";
    case "Up":
      return `${arrow}A`;
    case "Down":
      return `${arrow}B`;
    case "Enter":
      return "\r";
  }
}

/** The keys a phone's keyboard lacks. A tap moves no focus, so it neither opens nor closes that keyboard. */
export function SessionKeys({ live, onPress }: { live: boolean; onPress: (key: SessionKey) => void }) {
  // On the group: a disabled button gets no mouse event of its own (terminal.css lets it through).
  return (
    <div className="session-keys" role="group" aria-label="Keys for this session" onMouseDown={(event) => event.preventDefault()}>
      {KEYS.map((key) => (
        <Button key={key} variant="secondary" disabled={!live} onClick={() => onPress(key)}>
          {key}
        </Button>
      ))}
    </div>
  );
}
