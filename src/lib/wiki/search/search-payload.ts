import type { PageType } from "@/lib/wiki/page/schema";

export type SearchEntry =
  | {
      kind: "page";
      id: string | null;
      slug: string;
      title: string;
      type: PageType;
      /** The Page's stated purpose, when it has one: primary text for ranking. */
      purpose?: string;
    }
  | { kind: "heading"; id: string | null; slug: string; pageTitle: string; heading: string }
  | {
      kind: "reference";
      id: string | null;
      slug: string;
      pageTitle: string;
      /** Display label, e.g. "src/auth.ts # login" or "config.ts:3-9". */
      label: string;
    };

type SearchPageRow = [
  id: string | null,
  slug: string,
  title: string,
  type: PageType,
  purpose?: string,
];
type SearchDetailRow = [
  kind: "h" | "r",
  pageIndex: number,
  text: string,
];

/** Compact whole-corpus wire format; repeated Page metadata is table-indexed. */
export type SearchIndexPayload = {
  p: SearchPageRow[];
  i: SearchDetailRow[];
};

/**
 * What `/api/search-index` answers: the packed corpus, and whether the route's
 * entry or byte ceiling shed part of it, so the palette can say its index is
 * not the whole wiki.
 */
export type SearchIndexAnswer = { index: SearchIndexPayload; truncated: boolean };

export function packSearchIndex(entries: SearchEntry[]): SearchIndexPayload {
  const pages: SearchPageRow[] = [];
  const indexByKey = new Map<string, number>();
  const key = (entry: Pick<SearchEntry, "id" | "slug">) =>
    `${entry.id ?? ""}\u0000${entry.slug}`;

  for (const entry of entries) {
    if (entry.kind !== "page") continue;
    indexByKey.set(key(entry), pages.length);
    pages.push(
      entry.purpose ? [entry.id, entry.slug, entry.title, entry.type, entry.purpose] : [entry.id, entry.slug, entry.title, entry.type],
    );
  }

  const details: SearchDetailRow[] = [];
  for (const entry of entries) {
    if (entry.kind === "page") continue;
    const pageIndex = indexByKey.get(key(entry));
    // A bounded response may shed a Page row. Never synthesize a fake type or
    // repeat the missing Page metadata; the orphan detail is unusable anyway.
    if (pageIndex === undefined) continue;
    details.push([
      entry.kind === "heading" ? "h" : "r",
      pageIndex,
      entry.kind === "heading" ? entry.heading : entry.label,
    ]);
  }
  return { p: pages, i: details };
}

export function unpackSearchIndex(payload: SearchIndexPayload): SearchEntry[] {
  const pages: SearchEntry[] = payload.p.map(([id, slug, title, type, purpose]) => ({
    kind: "page",
    id,
    slug,
    title,
    type,
    ...(purpose ? { purpose } : {}),
  }));
  const details = payload.i.flatMap<SearchEntry>(([kind, pageIndex, text]) => {
    const page = payload.p[pageIndex];
    if (!page) return [];
    const [id, slug, pageTitle] = page;
    return kind === "h"
      ? [{ kind: "heading" as const, id, slug, pageTitle, heading: text }]
      : [{ kind: "reference" as const, id, slug, pageTitle, label: text }];
  });
  return [...pages, ...details];
}
