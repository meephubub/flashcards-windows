export function extractNoteTitle(markdown: string): string {
  const firstLine = markdown.trim().split("\n")[0] ?? "";
  const match = firstLine.match(/^#\s+(.+)$/);
  return match?.[1]?.trim() ?? "";
}

export function buildNoteMarkdown(title: string, content: string): string {
  const trimmedContent = content.trim();

  if (/^#\s/m.test(trimmedContent)) {
    return content;
  }

  const heading = title.trim() ? `# ${title.trim()}` : "# ";
  return trimmedContent ? `${heading}\n\n${trimmedContent}` : `${heading}\n\n`;
}
