// Which decision or item is open: the one the address names, or the one that opened by itself.
import { useState } from "react";
import { useChosen } from "../../components";
import { useNarrow } from "../../narrow";
import { type Auto, autoAfter, type Seen } from "./open-decision";

export function useOpenId({ loaded, oldest }: Pick<Seen, "loaded" | "oldest">) {
  const chosen = useChosen("id");
  const narrow = useNarrow();
  const [storedAuto, setAuto] = useState<Auto>(undefined);
  const auto = autoAfter(storedAuto, { named: chosen.id !== undefined, loaded, narrow, oldest });
  // Set while rendering, so that no frame shows the old one.
  if (auto !== storedAuto) setAuto(auto);

  return {
    openId: chosen.id ?? auto ?? undefined,
    choose(next: string) {
      if (next === chosen.id) return;
      setAuto(null);
      chosen.choose(next);
    },
    close() {
      setAuto(null);
      if (chosen.id !== undefined) chosen.close();
    },
  };
}
