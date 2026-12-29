import { useEffect, useRef, useState } from "react";
import type { EnvironmentsView } from "../../../../src/web/shared-environments";
import { ApiError } from "../../api";
import { askChallenge, type Asked, type Challenge, messageOf } from "./words";

export interface Asking {
  readonly busy: boolean;
  /** The server's refusal of the last challenge. */
  readonly error: string | undefined;
  /** What was asked for when the environments may have changed meanwhile, for "Look again". */
  readonly again: Asked | undefined;
  /** Asks for the challenge of a change; `fresh` reads the environments first, and signs nothing. */
  ask(asked: Asked, fresh?: boolean): Promise<void>;
  /** Drops the answer that is on its way, and the last refusal. */
  drop(): void;
}

/** Asks for a challenge. An answer that comes after `drop`, a newer question or the end of the component does nothing. */
export function useChallenge(readAgain: () => Promise<EnvironmentsView>, onChallenge: (asked: Asked, challenge: Challenge) => void): Asking {
  const turn = useRef(0);
  const [state, setState] = useState<{ busy: boolean; error?: string; again?: Asked }>({ busy: false });
  useEffect(
    () => () => {
      turn.current += 1;
    },
    [],
  );
  const drop = () => {
    turn.current += 1;
    setState({ busy: false });
  };
  const ask = async (asked: Asked, fresh = false) => {
    const mine = ++turn.current;
    setState({ busy: true });
    try {
      const { version } = fresh ? await readAgain() : asked.base;
      if (turn.current !== mine) return;
      // The page now shows whether the removal still needs a signature, so the owner picks it anew.
      if (fresh && asked.change.kind === "unbind") return setState({ busy: false });
      const challenge = await askChallenge(asked.change, version);
      if (turn.current !== mine) return;
      setState({ busy: false });
      onChallenge(asked, challenge);
    } catch (e) {
      if (turn.current !== mine) return;
      const again = fresh || (e instanceof ApiError && e.status === 409);
      setState({ busy: false, error: messageOf(e), ...(again ? { again: asked } : {}) });
    }
  };
  return { busy: state.busy, error: state.error, again: state.again, ask, drop };
}
