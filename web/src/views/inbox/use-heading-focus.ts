// Where the focus goes when the open item closes and the list has no row to give it to.
import { type RefObject, useLayoutEffect, useRef } from "react";

const ITEM = ".k-list-detail-item";

/**
 * Moves the focus to the page's heading when the open item closes, by Back or by the browser's Back, and ListDetail found
 * no button in the list to focus. A focus that is elsewhere stays there. `openId` is undefined while nothing is open.
 */
export function useHeadingFocus(heading: RefObject<HTMLElement | null>, openId: string | undefined): { readonly onBack: () => void } {
  /** The item that is about to close has the focus, or its Back was clicked, which Safari does not focus. */
  const noted = useRef(false);

  // Noted as the browser goes back, before React hears of it: once the item goes, its Back is off the page before the
  // cleanup of any effect inside the item could look for the focus.
  useLayoutEffect(() => {
    const onPop = () => {
      if (document.activeElement?.closest(ITEM)) noted.current = true;
    };
    addEventListener("popstate", onPop, true);
    return () => removeEventListener("popstate", onPop, true);
  }, []);

  // ListDetail's own effect ran before this one, since it is a child.
  useLayoutEffect(() => {
    const wasNoted = noted.current;
    noted.current = false;
    if (openId !== undefined || !wasNoted) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    heading.current?.focus();
  }, [heading, openId]);

  return {
    onBack: () => {
      noted.current = true;
    },
  };
}
