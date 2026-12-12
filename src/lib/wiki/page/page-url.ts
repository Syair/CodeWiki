import { isValidPageId } from "./id-format";
import { slugify } from "./slug";

const WIKI_BASE = "/wiki";

/**
 * Where a project's reader opens when a link names nothing inside it: the
 * Feature map. Not `/`: that URL names no project and opens the app's
 * default one.
 */
export const PROJECT_HOME_URL = `${WIKI_BASE}/features`;

type IdentifiedPage = {
  id: string;
  title: string;
};

type PageUrlInput = {
  id: string | null | undefined;
  title: string;
  /** Stable on-disk key, used only for pre-id compatibility. */
  slug: string;
};

type ParsedCanonicalPageSegment = {
  id: string;
  titleSlug: string;
};

type ResolvedPageSegment<T extends PageUrlInput> = {
  page: T;
  canonicalUrl: string;
  isCanonical: boolean;
};

export type PageSearchParams = Record<
  string,
  string | string[] | undefined
>;

/** Canonical comparison key for immutable Page ids. IDs are case-insensitive. */
export function pageIdKey(id: string): string {
  return id.toUpperCase();
}

/**
 * Build a deterministic first-match index for pages carrying immutable ids.
 * Hand-edited/corrupt corpora can contain duplicate ids; preserving the first
 * page in input order matches the historical `.find(...)` behavior while
 * making normal lookups O(1).
 */
export function indexPagesById<T extends { id?: string | null }>(
  pages: readonly T[],
): ReadonlyMap<string, T> {
  const byId = new Map<string, T>();
  for (const page of pages) {
    if (!page.id) continue;
    const key = pageIdKey(page.id);
    if (!byId.has(key)) byId.set(key, page);
  }
  return byId;
}

/** O(1), case-insensitive immutable-id lookup over an indexed page collection. */
export function pageById<T extends { id?: string | null }>(
  index: ReadonlyMap<string, T>,
  id: string,
): T | null {
  return index.get(pageIdKey(id)) ?? null;
}

/** The readable URL segment is descriptive; the immutable id is authoritative. */
function canonicalPageSegment(page: IdentifiedPage): string {
  return `${slugify(page.title)}--${page.id}`;
}

export function canonicalPageUrl(page: IdentifiedPage): string {
  return `${WIKI_BASE}/${canonicalPageSegment(page)}`;
}

/**
 * A Page known only by its storage slug (a pre-migration Page, or one this
 * surface has no summary of): the segment route resolves the slug and
 * redirects to the canonical URL.
 */
export function slugPageUrl(slug: string): string {
  return `${WIKI_BASE}/${slug}`;
}

/** Pre-migration pages without ids keep their legacy storage-slug URL. */
export function pageUrl(page: PageUrlInput): string {
  return page.id
    ? canonicalPageUrl({ id: page.id, title: page.title })
    : slugPageUrl(page.slug);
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
    ? pageById(indexPagesById(pages), parsed.id)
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

/**
 * What a person asked Planning to do, before the run resolves it into a
 * PlanningScope. Declared with the plan URLs that serialize it, so the reader
 * (Coverage's "plan this" links) can build one without depending on Planning;
 * the planning routes speak the same type.
 */
export type PlanningIntent =
  | { kind: "default" }
  | { kind: "coverage" }
  | { kind: "area"; slug: string }
  | { kind: "discovery" };

/** A scope a link can prefill for review before starting. */
export type ScopedPlanIntent = Exclude<PlanningIntent, { kind: "default" }>;

/** A Feature handoff is a review or reuse choice, never a Survey intent. */
export function featurePlanUrl(featureId: string): string {
  return withSearchParams(`${WIKI_BASE}/plan`, { scope: "feature", featureId });
}

/**
 * The `/wiki/plan` link that prefills a Planning scope (COD-69/COD-71):
 * `?scope=coverage`, `?scope=area&slug=<overview>` or `?scope=discovery`.
 * {@link parsePlanScope} reads it back, so the contract is written once.
 */
export function planUrl(intent: ScopedPlanIntent): string {
  return withSearchParams(`${WIKI_BASE}/plan`, {
    scope: intent.kind,
    ...(intent.kind === "area" ? { slug: intent.slug } : {}),
  });
}

/** The scoped intent a `/wiki/plan` link names; null for a plain visit or a malformed scope. */
export function parsePlanScope(params: PageSearchParams): ScopedPlanIntent | null {
  const first = (value: string | string[] | undefined) =>
    Array.isArray(value) ? value[0] : value;
  const scope = first(params.scope);
  const slug = first(params.slug);
  if (scope === "coverage" || scope === "discovery") return { kind: scope };
  if (scope === "area" && slug) return { kind: "area", slug };
  return null;
}

/** What `/wiki/consolidate` opens on: the standard review, or the Area refresh. */
export type ConsolidateMode = "standard" | "refresh-areas";

/**
 * The `/wiki/consolidate` link for a mode (`?refresh=areas` for the Area
 * refresh). {@link parseConsolidateMode} reads it back.
 */
export function consolidateUrl(mode: ConsolidateMode = "standard"): string {
  return withSearchParams(`${WIKI_BASE}/consolidate`, {
    refresh: mode === "refresh-areas" ? "areas" : undefined,
  });
}

/** The mode a `/wiki/consolidate` link names; the standard review otherwise. */
export function parseConsolidateMode(params: PageSearchParams): ConsolidateMode {
  const refresh = Array.isArray(params.refresh) ? params.refresh[0] : params.refresh;
  return refresh === "areas" ? "refresh-areas" : "standard";
}
