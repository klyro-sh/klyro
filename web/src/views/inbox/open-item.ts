// Which item is open, and what it says once it left the items.
import { useState } from "react";
import type { DecisionViewJson, NeedItem } from "../../../../src/web/shared";
import { groupOf } from "../../decision-groups";
import { ASKED, covers, GONE, isItemId, type Item } from "./items";
import { idOf } from "./open-decision";

export interface OpenItemRead {
  /** The open id, an item's or a decision's. */
  readonly openId: string | undefined;
  readonly items: readonly Item[];
  /** What GET /now lists, or undefined before its first answer. */
  readonly entries: readonly NeedItem[] | undefined;
  readonly decisions: readonly DecisionViewJson[] | undefined;
  /** GET /now is read again for the open item: until that read lands, nobody knows that the item is gone. */
  readonly rereading: boolean;
}

export interface OpenItem {
  /** The open item, as it was last seen. */
  readonly item: Item | undefined;
  /** What the open item says once it left the items. */
  readonly itemGone: string | undefined;
  /** GET /now has answered and has nothing by the item's id in the address. */
  readonly itemUnknown: boolean;
}

export function useOpenItem({ openId, items, entries, decisions, rereading }: OpenItemRead): OpenItem {
  const itemId = openId !== undefined && isItemId(openId) ? openId : undefined;
  const listed = items.find((i) => i.id === itemId);
  const [last, setLast] = useState<Item>();
  // Kept for when it leaves the answer. The items are made once per answer, so setting it while rendering settles in one pass.
  if (listed !== undefined && listed !== last) setLast(listed);
  const item = listed ?? (last?.id === itemId ? last : undefined);

  const entry = entries?.find((e) => e.id === itemId);
  // Which decision took the item over. Kept, since a signed answer about a folder trust takes the entry that names it out of GET /now.
  const cover = item === undefined || listed !== undefined ? undefined : decisions?.find((v) => covers(v, entry ?? item));
  const [lastCover, setLastCover] = useState<{ readonly item: string; readonly decision: string }>();
  if (item !== undefined && cover !== undefined && (lastCover?.item !== item.id || lastCover.decision !== idOf(cover))) setLastCover({ item: item.id, decision: idOf(cover) });
  const kept = lastCover !== undefined && lastCover.item === itemId ? decisions?.find((v) => idOf(v) === lastCover.decision) : undefined;
  const asked = cover !== undefined || (kept !== undefined && groupOf(kept) !== "past");

  return {
    item,
    itemGone: item === undefined || listed !== undefined ? undefined : asked ? ASKED : rereading ? undefined : GONE,
    itemUnknown: !rereading && itemId !== undefined && item === undefined && entries !== undefined && entry === undefined,
  };
}
