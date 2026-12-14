import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "./button";

export type ToastTone = "neutral" | "good" | "bad";

/** How long a toast stays, in milliseconds. */
const TOAST_MS = 5000;
/** The most toasts shown at once; a new one past it drops the oldest. */
const MAX_TOASTS = 3;

type Toaster = { show(message: string, tone?: ToastTone): void };
type Toast = { id: number; message: string; tone: ToastTone };

// Outside a host, show does nothing, as useActions' ask does.
const ToastContext = createContext<Toaster>({ show: () => {} });

/** The page's toasts: `show` adds one, which leaves after TOAST_MS or on Dismiss. */
export function useToast(): Toaster {
  return useContext(ToastContext);
}

/** Holds the page's toasts in a polite live region, always present so a screen reader hears each one. */
export function ToastHost({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const nextId = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  // The shown toasts' ids, oldest first, so show can drop the oldest without reading state.
  const order = useRef<number[]>([]);
  // What holds a toast open: the pointer over it, or focus inside it. Its timer waits while either does.
  const held = useRef(new Map<number, Set<"pointer" | "focus">>());

  const forget = (ids: readonly number[]) => {
    for (const id of ids) {
      const timer = timers.current.get(id);
      if (timer !== undefined) clearTimeout(timer);
      timers.current.delete(id);
      held.current.delete(id);
    }
    order.current = order.current.filter((id) => !ids.includes(id));
  };

  const remove = (ids: readonly number[]) => {
    forget(ids);
    setToasts((all) => all.filter((t) => !ids.includes(t.id)));
  };

  const hold = (id: number, by: "pointer" | "focus") => {
    const holds = held.current.get(id) ?? new Set();
    holds.add(by);
    held.current.set(id, holds);
    const timer = timers.current.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.current.delete(id);
  };

  // Once nothing holds it, a shown toast gets a full TOAST_MS again.
  const release = (id: number, by: "pointer" | "focus") => {
    const holds = held.current.get(id);
    holds?.delete(by);
    if ((holds?.size ?? 0) > 0 || !order.current.includes(id) || timers.current.has(id)) return;
    timers.current.set(
      id,
      setTimeout(() => remove([id]), TOAST_MS),
    );
  };

  // remove and forget read only refs and the state setter, so one toaster serves every render.
  const toaster = useMemo<Toaster>(
    () => ({
      show(message, tone = "neutral") {
        const id = nextId.current++;
        order.current.push(id);
        timers.current.set(
          id,
          setTimeout(() => remove([id]), TOAST_MS),
        );
        const dropped = order.current.slice(0, Math.max(0, order.current.length - MAX_TOASTS));
        forget(dropped);
        setToasts((all) => [...all.filter((t) => !dropped.includes(t.id)), { id, message, tone }]);
      },
    }),
    [],
  );

  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const timer of all.values()) clearTimeout(timer);
      all.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={toaster}>
      {children}
      <div className="k-toast-region" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`k-toast k-toast-${t.tone}`}
            onPointerEnter={() => hold(t.id, "pointer")}
            onPointerLeave={() => release(t.id, "pointer")}
            onFocus={() => hold(t.id, "focus")}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) release(t.id, "focus");
            }}
          >
            <span className="k-toast-message">{t.message}</span>
            <IconButton label="Dismiss" size="sm" onClick={() => remove([t.id])}>
              ×
            </IconButton>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
