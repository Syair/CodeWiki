import { mkdir, rename, writeFile, access, link, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { WIKI_DIR, isValidSlug } from "./read";

/** A non-overwrite write lost the slug to an existing page. Callers can
 * re-resolve the slug and retry. */
export class PageExistsError extends Error {
  constructor(slug: string, path: string) {
    super(
      `Page "${slug}" already exists at ${path}. Pass overwrite:true to replace it.`,
    );
    this.name = "PageExistsError";
  }
}

/**
 * Build a URL-safe slug from a title. Kebab-case, lowercased, ASCII-only.
 * Strips diacritics, drops anything that isn't a-z 0-9 or hyphen, collapses
 * runs of hyphens.
 */
export function slugify(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  // Per isValidSlug, the slug must start with a-z0-9.
  return ascii || "page";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick a slug that doesn't collide with an existing page. If the candidate is
 * free, return it; otherwise append `-2`, `-3`, … until free.
 */
export async function resolveSlug(
  candidate: string,
  cwd: string = process.cwd(),
): Promise<string> {
  const base = slugify(candidate);
  if (!isValidSlug(base)) {
    throw new Error(`Cannot derive a valid slug from "${candidate}"`);
  }
  const dir = join(cwd, WIKI_DIR);
  let slug = base;
  let i = 2;
  while (true) {
    const path = join(dir, `${slug}.mdx`);
    if (!(await exists(path))) return slug;
    slug = `${base}-${i++}`;
  }
}

/**
 * Atomic write: write to `<slug>.mdx.tmp` then publish. Prevents a reader
 * from seeing a partial file during a long write. Creates the wiki directory
 * if it does not exist.
 *
 * `overwrite` defaults to false; in that mode the publish step is an atomic
 * claim (hardlink fails on an existing target), so two concurrent writes to
 * the same slug cannot silently clobber each other — the loser gets a
 * PageExistsError and can re-resolve its slug. `overwrite: true` is
 * regen-in-place and replaces unconditionally via rename.
 */
export async function writePage(
  slug: string,
  mdxSource: string,
  options: { cwd?: string; overwrite?: boolean } = {},
): Promise<{ slug: string; path: string }> {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid slug "${slug}"`);
  }
  const cwd = options.cwd ?? process.cwd();
  const dir = join(cwd, WIKI_DIR);
  const path = join(dir, `${slug}.mdx`);
  // Unique per write — concurrent writers to the same slug must not share a
  // staging file, or one can publish the other's half-written content.
  const tmp = `${path}.${randomUUID()}.tmp`;

  await mkdir(dirname(path), { recursive: true });

  if (options.overwrite) {
    await writeFile(tmp, mdxSource, "utf8");
    await rename(tmp, path);
    return { slug, path };
  }

  await writeFile(tmp, mdxSource, "utf8");
  try {
    await link(tmp, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new PageExistsError(slug, path);
    }
    // Filesystem without hardlink support — fall back to the best-effort
    // check-then-rename. Loses the atomic claim but keeps working.
    if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV") {
      if (await exists(path)) throw new PageExistsError(slug, path);
      await rename(tmp, path);
      return { slug, path };
    }
    throw err;
  } finally {
    await unlink(tmp).catch(() => {});
  }

  return { slug, path };
}

/**
 * Delete a page file. Returns true if a file was removed, false if it was
 * already gone. The caller is responsible for rebuilding the routing map and
 * for any inbound-link rewrites (see consolidation merge, ADR-0015).
 */
export async function deletePage(
  slug: string,
  options: { cwd?: string } = {},
): Promise<boolean> {
  if (!isValidSlug(slug)) throw new Error(`Invalid slug "${slug}"`);
  const cwd = options.cwd ?? process.cwd();
  const path = join(cwd, WIKI_DIR, `${slug}.mdx`);
  try {
    await unlink(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
