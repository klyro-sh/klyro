import { type RefObject, useEffect } from "react";
import { Button, TextField } from "../../components";

export interface SearchFieldProps {
  readonly field: RefObject<HTMLInputElement | null>;
  readonly text: string;
  readonly onChange: (text: string) => void;
  /** What the search found, in words; undefined while there is none. */
  readonly said: string | undefined;
  /** Whether it found nothing. */
  readonly nothing: boolean;
  /** Whether the page shows the field: on a phone an open ticket takes its place. */
  readonly shown: boolean;
}

/** Whether these keys lead to the field: Cmd+K or Ctrl+K, and nothing with them. */
const leadsHere = ({ key, metaKey, ctrlKey, shiftKey, altKey }: KeyboardEvent) => key.toLowerCase() === "k" && metaKey !== ctrlKey && !shiftKey && !altKey;

/** The Board's search: its field, and under it how much it found. */
export function SearchField({ field, text, onChange, said, nothing, shown }: SearchFieldProps) {
  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !leadsHere(event) || document.querySelector("dialog[open]") !== null) return;
      // On a Mac, Ctrl+K deletes to the end of the line there.
      if (event.ctrlKey && document.activeElement?.matches("input, textarea") === true) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [field, shown]);

  return (
    <div className="now-search">
      <TextField
        ref={field}
        type="search"
        label="Find a ticket"
        labelHidden
        placeholder="Number, pull request or words"
        maxLength={200}
        aria-keyshortcuts="Meta+K Control+K"
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // While an input method composes a word, Escape is its own.
          if (e.key !== "Escape" || text === "" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          onChange("");
        }}
      />
      <div className="now-found">
        <p className="muted" role="status">
          {/* Keyed, so that the same number for another text is said again. */}
          {said !== undefined && <span key={text.trim()}>{said}</span>}
        </p>
        {nothing && (
          <Button
            variant="text"
            className="now-clear"
            onClick={() => {
              onChange("");
              field.current?.focus();
            }}
          >
            Clear the search
          </Button>
        )}
      </div>
    </div>
  );
}
