const FRONTMATTER = /^---\n([\s\S]*?)\n---(?:\n|$)/;

/** The frontmatter between a Markdown file's leading `---` lines, without them: how a helper agent's file names its name, model and tools. */
export function frontmatter(text: string): string | undefined {
  return FRONTMATTER.exec(text)?.[1];
}

/** The file's text without its frontmatter and the `---` lines around it: a helper agent's prompt. */
export function withoutFrontmatter(text: string): string {
  return text.replace(FRONTMATTER, "");
}
