/**
 * Whether a deny pattern matches a command, as Claude Code's documentation has
 * it: `*` is any text, spaces included, and ` *` at the end matches the bare
 * command too when it is the pattern's only wildcard.
 *   https://code.claude.com/docs/en/permissions#wildcard-patterns
 * It is the tests' own reading: no real Claude Code matched these patterns.
 */
export function matches(pattern: string, command: string): boolean {
  const bare = pattern.endsWith(" *") && pattern.indexOf("*") === pattern.length - 1 ? pattern.slice(0, -2) : pattern;
  const text = bare.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${text}${bare === pattern ? "" : "(?: .*)?"}$`).test(command);
}
