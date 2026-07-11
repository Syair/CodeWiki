import { isValidPageId } from "./id-format";
import { slugify } from "./slug";

const WIKI_BASE = "/wiki";

export type IdentifiedPage = {
  id: string;
  title: string;
};

export type PageUrlInput = {
  id: string | null | undefined;
  title: string;
  /** Stable on-disk key, used only for pre-id compatibility. */
  slug: string;
};

export type ParsedCanonicalPageSegment = {
  id: string;
  titleSlug: string;
};

export type ResolvedPageSegment<T extends PageUrlInput> = {
  page: T;
  canonicalUrl: string;
  isCanonical: boolean;
};

export type PageSearchParams = Record<
  string,
  string | string[] | undefined
>;

/** The readable URL segment is descriptive; the immutable id is authoritative. */
export function canonicalPageSegment(page: IdentifiedPage): string {
  return `${slugify(page.title)}--${page.id}`;
}

export function canonicalPageUrl(page: IdentifiedPage): string {
  return `${WIKI_BASE}/${canonicalPageSegment(page)}`;
}

/** Pre-migration pages without ids keep their legacy storage-slug URL. */
export function pageUrl(page: PageUrlInput): string {
  return page.id
    ? canonicalPageUrl({ id: page.id, title: page.title })
    : `${WIKI_BASE}/${page.slug}`;
}

/**
 * Parse `<readable-title>--<page-id>`. The title is deliberately not trusted:
 * callers resolve by id and redirect when it differs from the current title.
 */
export function parseCanonicalPageSegment(
  segment: string,
): ParsedCanonicalPageSegment | null {
  const separator = segment.lastIndexOf("--");
  if (separator <= 0) return null;

  const titleSlug = segment.slice(0, separator);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(titleSlug)) return null;

  const id = segment.slice(separator + 2).toUpperCase();
  if (!isValidPageId(id)) return null;
  return { id, titleSlug };
}

/** Resolve a browser segment by id, with storage-slug lookup for old links. */
export function resolvePageSegment<T extends PageUrlInput>(
  segment: string,
  pages: readonly T[],
): ResolvedPageSegment<T> | null {
  const parsed = parseCanonicalPageSegment(segment);
  const page = parsed
    ? pages.find((candidate) => candidate.id?.toUpperCase() === parsed.id)
    : pages.find((candidate) => candidate.slug === segment);
  if (!page) return null;

  const canonicalUrl = pageUrl(page);
  return {
    page,
    canonicalUrl,
    isCanonical: canonicalUrl === `${WIKI_BASE}/${segment}`,
  };
}

export function withSearchParams(
  url: string,
  params: PageSearchParams,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) query.append(key, item);
    } else if (value !== undefined) {
      query.set(key, value);
    }
  }
  const encoded = query.toString();
  return encoded ? `${url}?${encoded}` : url;
}
