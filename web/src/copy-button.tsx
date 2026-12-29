import { createContext, type ReactNode, useContext, useId, useMemo, useState } from "react";
import { Button } from "./components";

/** The Copy button pressed last, of those that stand together. */
interface Pressed {
  readonly id: string | undefined;
  readonly press: (id: string) => void;
}

const PressedContext = createContext<Pressed | undefined>(undefined);

/** Copy buttons that stand together: what one says about its copy goes once another is pressed. */
export function CopyGroup({ children }: { children: ReactNode }) {
  const [id, press] = useState<string>();
  const pressed = useMemo(() => ({ id, press }), [id]);
  return <PressedContext value={pressed}>{children}</PressedContext>;
}

/** A button that puts exactly `text` on the clipboard, and the line that says when the browser refused. Without a clipboard it shows nothing. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const id = useId();
  const group = useContext(PressedContext);
  const [result, setResult] = useState<{ readonly text: string; readonly copied: boolean }>();
  if (typeof navigator === "undefined" || navigator.clipboard === undefined) return null;
  // What was said of another text, or before another button was pressed, no longer holds.
  const said = result?.text === text && (group === undefined || group.id === id) ? result : undefined;
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => {
          group?.press(id);
          setResult(said?.copied === true ? said : undefined);
          void navigator.clipboard.writeText(text).then(
            () => setResult({ text, copied: true }),
            () => setResult({ text, copied: false }),
          );
        }}
      >
        {said?.copied === true ? "Copied" : label}
      </Button>
      {said?.copied === false && (
        <>
          {" "}
          <span role="status">The browser did not copy it. Select the command and copy it.</span>
        </>
      )}
    </>
  );
}
