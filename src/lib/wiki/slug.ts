/**
 * Build a URL-safe slug from a title. Kebab-case, lowercased, ASCII-only.
 * Strips diacritics, drops anything that isn't a-z 0-9 or hyphen, and
 * collapses runs of hyphens. Pure so storage and browser links share one rule.
 */
export function slugify(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return ascii || "page";
}
