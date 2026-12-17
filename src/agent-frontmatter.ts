/** The frontmatter between a Markdown file's leading `---` lines, without them: how a helper agent's file names its name, model and tools. */
export function frontmatter(text: string): string | undefined {
  return /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1];
}
