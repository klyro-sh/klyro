/** Joins class names, skipping the empty ones; a caller's className comes last. */
export function classes(...names: ReadonlyArray<string | false | undefined>): string {
  return names.filter((n): n is string => typeof n === "string" && n !== "").join(" ");
}
