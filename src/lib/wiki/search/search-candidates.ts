/**
 * The palette's three sources as {@link SearchCandidate}s of one shape, one
 * per entity: a Feature, a State chart (its owner Page id and chart id), a
 * Page. A Page gathers everything the Page index and the body search know of
 * it, its title, purpose and sections, its cited code and the passages found
 * in its text, so a Page is one result whichever of them matched; where the
 * best of them is a section or a passage under a heading, the result opens
 * there. A chart's owner Page is a Page result of its own.
 *
 * Free of Node imports: built in the browser from what the palette fetched.
 */

import type { PageType } from "@/lib/wiki/page/schema";
import { pageIdKey, pageUrl, withSearchParams } from "@/lib/wiki/page/page-url";
import type { ChartFocus } from "@/lib/wiki/placement/reader-url";
import type { BodyHit } from "./body-search";
import type { MapSearchIndex } from "./map-search";
import type { CandidatePart, SearchCandidate } from "./ranked-search";
import type { SearchEntry } from "./search-payload";

/** Where a hit leads: a URL, and on a Page the heading to scroll to. */
export type SearchTarget = { url: string; heading: string | null; focus: ChartFocus | null };

export type CandidateData =
  | { kind: "feature" }
  | { kind: "state-chart"; ownerTitle: string }
  /** `type` is null for a Page only the body search found. */
  | { kind: "page"; type: PageType | null };

export type PaletteCandidate = SearchCandidate<SearchTarget, CandidateData>;

const at = (url: string, focus: ChartFocus | null = null): SearchTarget => ({ url, heading: null, focus });

export function mapCandidates(index: MapSearchIndex): PaletteCandidate[] {
  return [
    ...index.features.map(
      (feature): PaletteCandidate => ({
        kind: "feature",
        identity: `feature:${feature.featureId}`,
        title: feature.name,
        parts: feature.parts.map((part) => ({ field: part.field, text: part.text, target: at(feature.url) })),
        data: { kind: "feature" },
      }),
    ),
    ...index.charts.map(
      (chart): PaletteCandidate => ({
        kind: "state-chart",
        identity: `chart:${pageIdKey(chart.ownerPageId)} ${chart.chartId}`,
        title: chart.task,
        parts: chart.parts.map((part) => ({
          field: part.field,
          text: part.text,
          target: at(part.target.url, part.target.focus),
        })),
        data: { kind: "state-chart", ownerTitle: chart.ownerTitle },
      }),
    ),
  ];
}

type PageRef = { id: string | null; slug: string };

/** A Page's identity: its id, or its slug for a Page that has none yet. */
export function pageIdentity(page: PageRef): string {
  return page.id ? `page:${pageIdKey(page.id)}` : `page-slug:${page.slug}`;
}

/**
 * One candidate per Page, from the Page index and the body search's hits. A
 * Page the index does not list (a truncated index) is still a candidate, by
 * the title the body search gives it.
 */
export function pageCandidates(entries: readonly SearchEntry[], prose: readonly BodyHit[]): PaletteCandidate[] {
  type Gathered = { title: string; ref: PageRef; type: PageType | null; parts: CandidatePart<SearchTarget>[] };
  const pages = new Map<string, Gathered>();
  const gather = (ref: PageRef, title: string, type: PageType | null) => {
    const identity = pageIdentity(ref);
    let page = pages.get(identity);
    if (!page) {
      page = { title, ref, type, parts: [] };
      pages.set(identity, page);
    }
    return page;
  };
  const target = (page: Gathered, heading: string | null): SearchTarget => {
    const url = pageUrl({ id: page.ref.id, title: page.title, slug: page.ref.slug });
    return { url: heading ? withSearchParams(url, { h: heading }) : url, heading, focus: null };
  };

  // Page rows first, so a Page's own title and type are what it is listed by.
  for (const entry of entries) {
    if (entry.kind !== "page") continue;
    const page = gather(entry, entry.title, entry.type);
    page.parts.push({ field: "title", text: entry.title, target: target(page, null) });
    if (entry.purpose) page.parts.push({ field: "primary", text: entry.purpose, target: target(page, null) });
  }
  for (const entry of entries) {
    if (entry.kind === "page") continue;
    const page = gather(entry, entry.pageTitle, null);
    page.parts.push(
      entry.kind === "heading"
        ? { field: "primary", text: entry.heading, target: target(page, entry.heading) }
        : { field: "body", text: entry.label, target: target(page, null) },
    );
  }
  for (const hit of prose) {
    const page = gather(hit, hit.pageTitle, null);
    if (!page.parts.some((part) => part.field === "title")) {
      page.parts.unshift({ field: "title", text: hit.pageTitle, target: target(page, null) });
    }
    page.parts.push({ field: "body", text: hit.passage, target: target(page, hit.heading) });
  }

  return [...pages].map(([identity, page]) => ({
    kind: "page",
    identity,
    title: page.title,
    parts: page.parts,
    data: { kind: "page", type: page.type },
  }));
}
