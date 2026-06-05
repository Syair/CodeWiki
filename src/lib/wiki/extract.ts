/**
 * Pull the MDX body out of an Agent's full stdout. Agents tend to wrap their
 * response in a fenced code block (sometimes labeled ```mdx, sometimes just
 * ``` or ```markdown) and may add commentary before/after even when the
 * prompt forbids it.
 *
 * Strategy, in order:
 *   1. If there is a ```mdx, ```markdown, or ```md fenced block, take its body.
 *   2. If there is exactly one unlabeled fenced block, take its body.
 *   3. If the output begins with a YAML frontmatter delimiter `---`, take the
 *      whole output (the agent ignored the fence instruction but produced
 *      valid raw MDX).
 *   4. Otherwise, return null — extraction failed and the caller should treat
 *      this as a validation failure.
 */
export function extractMdx(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  // Look for an explicitly labeled MDX/markdown fence first.
  const labeledFence = /```(?:mdx|markdown|md)\s*\n([\s\S]*?)\n?```/i.exec(
    trimmed,
  );
  if (labeledFence) return labeledFence[1].trim();

  // Any single fence, labeled or not.
  const fences = [...trimmed.matchAll(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```/g)];
  if (fences.length === 1) return fences[0][1].trim();

  // Multiple fences without a labeled MDX block — ambiguous; try the largest
  // fence that contains a frontmatter delimiter.
  if (fences.length > 1) {
    const withFrontmatter = fences
      .map((m) => m[1].trim())
      .filter((body) => body.startsWith("---"));
    if (withFrontmatter.length > 0) {
      return withFrontmatter.sort((a, b) => b.length - a.length)[0];
    }
  }

  // Raw output starting with frontmatter delimiter.
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return trimmed;
  }

  return null;
}
