/**
 * The first paragraph of prose in a Markdown message, flattened to one line: headings and fenced
 * code are skipped, so "## Cycle 1\n\nRewrote the hero copy." reads "Rewrote the hero copy.".
 */
export function firstParagraph(text: string | undefined, max = 280): string | null {
  if (!text) return null;
  const withoutCode = text.replace(/```[\s\S]*?```/g, "");
  for (const block of withoutCode.split(/\n\s*\n/)) {
    const prose = block
      .split("\n")
      .filter((line) => !/^\s*#{1,6}\s/.test(line))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!prose) continue;
    return prose.length > max ? `${prose.slice(0, max - 1)}…` : prose;
  }
  return null;
}
