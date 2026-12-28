import { type RefObject, useLayoutEffect } from "react";
import { useNarrow } from "./narrow";

/**
 * Keeps the bar above the navigation where that is at the window's bottom, and the page's scroll clear of both, so that no
 * control that takes the focus lies under them. Measured, since the "Reconnecting…" line and a long command change them.
 */
export function useBarPlace(bar: RefObject<HTMLElement | null>, on: boolean): void {
  const narrow = useNarrow();
  useLayoutEffect(() => {
    const element = bar.current;
    if (!on || element === null) return;
    const root = document.documentElement;
    const navigation = narrow ? document.querySelector<HTMLElement>("header.side") : null;
    const place = () => {
      const below = navigation?.getBoundingClientRect().height ?? 0;
      element.style.bottom = `${below}px`;
      root.style.scrollPaddingBottom = `${below + element.getBoundingClientRect().height}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    if (navigation !== null) observer.observe(navigation);
    return () => {
      observer.disconnect();
      root.style.removeProperty("scroll-padding-bottom");
    };
  }, [bar, on, narrow]);
}
