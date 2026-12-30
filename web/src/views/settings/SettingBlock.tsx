import { createContext, type ReactNode, useCallback, useContext, useId, useLayoutEffect, useState } from "react";
import { Badge } from "../../components";

/** Adds one changed row to the blocks around it, and answers how to take it off again; undefined where none counts. */
const AddChanged = createContext<(() => () => void) | undefined>(undefined);

/** Counts the caller's row in every block around it while it says "Changed from the default.". */
export function useCountedChange(changed: boolean): void {
  const add = useContext(AddChanged);
  useLayoutEffect(() => (changed ? add?.() : undefined), [add, changed]);
}

/** Gives `children` a badge with the number of changed rows inside them, or none while there is none. The blocks around count the same rows. */
export function CountedChanges({ children }: { children: (badge: ReactNode) => ReactNode }) {
  const around = useContext(AddChanged);
  const [count, setCount] = useState(0);
  const add = useCallback(() => {
    setCount((n) => n + 1);
    const remove = around?.();
    return () => {
      setCount((n) => n - 1);
      remove?.();
    };
  }, [around]);
  return <AddChanged value={add}>{children(count > 0 && <Badge>{`${count} changed`}</Badge>)}</AddChanged>;
}

/** One group of a tab: its heading with the number of changed settings beside it, one line that says what it is for, and its rows. Its name is not the title alone, which can be the label of a control in it, such as "Janitor". */
export function SettingBlock({ title, about, children }: { title: string; about: string; children: ReactNode }) {
  const line = useId();
  return (
    <CountedChanges>
      {(badge) => (
        <div className="setting-list setting-block" role="group" aria-label={`Settings: ${title}`} aria-describedby={line}>
          <div className="setting-block-head">
            <h3>{title}</h3>
            {badge}
          </div>
          <p id={line} className="muted small">
            {about}
          </p>
          {children}
        </div>
      )}
    </CountedChanges>
  );
}
