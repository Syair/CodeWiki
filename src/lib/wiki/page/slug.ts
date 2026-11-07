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
  return truncateSlug(ascii) || "page";
}

/**
 * The longest slug a title mints. A Page write stages `<slug>.mdx.<uuid>.tmp`
 * and the atomic replace stages that again (`.<uuid>.tmp`), about 86 bytes on
 * top of the slug, and filesystems refuse a name over 255 bytes; this leaves
 * room for both stages and for `mintSlug`'s numeric suffix.
 */
export const MAX_SLUG_LENGTH = 100;

/** Cut at the last word boundary that fits, so the slug still reads as words. */
function truncateSlug(slug: string): string {
  if (slug.length <= MAX_SLUG_LENGTH) return slug;
  const head = slug.slice(0, MAX_SLUG_LENGTH);
  const boundary = head.lastIndexOf("-");
  return (boundary > MAX_SLUG_LENGTH / 2 ? head.slice(0, boundary) : head).replace(/-+$/, "");
}
