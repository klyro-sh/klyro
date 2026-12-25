import type { WithKeyKind } from "../../../../src/crypto/inventory";

/** The kind of a key in words: a neutral fact, so no page colours it. */
export function keyKindText({ keyKind }: WithKeyKind): string {
  if (keyKind === undefined) return "algorithm not known";
  return `${keyKind.quantumSafe ? "quantum-safe" : "classical"}, ${keyKind.algorithm}`;
}
