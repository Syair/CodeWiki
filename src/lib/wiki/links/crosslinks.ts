/**
 * Id-based cross-link resolution (ADR-0013).
 *
 * Cross-links are authored by the agent as `<CrossLink page="Title" />`, which
 * is human-friendly but fragile: a rename or merge of the target breaks every
 * inbound link. So we *bind* each cross-link to the target's immutable id —
 * `<CrossLink id="01J..." page="Title" />` — at generation/migration time. From
 * then on, resolution and merge-rewrites key off the `id`; `page` is just the
 * visible label and the fallback for not-yet-bound links.
 *
 * All operations are pure string transforms over the `<CrossLink>` tags so they
 * are unit-testable and usable by both render (resolve) and consolidation
 * (rewrite on merge).
 */

import type { RoutingMap } from "@/lib/wiki/page/routing-map";
import { scannableBody } from "@/lib/wiki/render/validate";

// Matches a whole <CrossLink ...> / <CrossLink ... /> opening tag.
const CROSSLINK_TAG = /<CrossLink\b[^>]*?>/g;

/** Read one attribute off a tag string. Handles `"…"`, `'…'`, and `{"…"}`. */
function readAttr(tag: string, name: string): string | null {
  const re = new RegExp(
    `\\b${name}=(?:"([^"]*)"|'([^']*)'|\\{\\s*["']([^"']*)["']\\s*\\})`,
  );
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() || null : null;
}

function mapOutsideBackticks(body: string, fn: (text: string) => string): string {
  let result = "";
  let cursor = 0;
  while (cursor < body.length) {
    const opening = /`+/.exec(body.slice(cursor));
    if (!opening) return result + fn(body.slice(cursor));
    const start = cursor + opening.index;
    const run = opening[0];
    result += fn(body.slice(cursor, start));

    let close = body.indexOf(run, start + run.length);
    while (
      close !== -1 &&
      (body[close - 1] === "`" || body[close + run.length] === "`")
    ) {
      close = body.indexOf(run, close + run.length);
    }
    if (close === -1) return result + fn(body.slice(start));
    const end = close + run.length;
    result += body.slice(start, end);
    cursor = end;
  }
  return result;
}

function mapTags(body: string, fn: (tag: string) => string): string {
  return mapOutsideBackticks(body, (text) =>
    text.replace(CROSSLINK_TAG, (tag) => fn(tag)),
  );
}

/**
 * Stamp `id="…"` onto every `<CrossLink page="Title" />` whose title resolves
 * to a page in the map and that isn't already bound. Unresolvable or
 * already-bound links are left untouched.
 */
export function bindCrossLinkIds(body: string, map: RoutingMap): string {
  const idByTitle = new Map(map.pages.map((p) => [p.title, p.id]));
  return mapTags(body, (tag) => {
    if (readAttr(tag, "id")) return tag;
    const page = readAttr(tag, "page");
    if (!page) return tag;
    const id = idByTitle.get(page);
    if (!id) return tag;
    return tag.replace(/<CrossLink\b/, `<CrossLink id="${id}"`);
  });
}

/**
 * Rewrite every cross-link bound to `fromId` to point at `toId` — the inbound
 * link rewrite a consolidation merge performs before deleting the dissolved
 * page (ADR-0015). Returns the new body and how many links moved.
 */
export function rewriteCrossLinkId(
  body: string,
  fromId: string,
  toId: string,
): { body: string; rewritten: number } {
  let rewritten = 0;
  const next = mapTags(body, (tag) => {
    if (readAttr(tag, "id") !== fromId) return tag;
    rewritten++;
    return tag.replace(
      /\bid=(?:"[^"]*"|'[^']*'|\{\s*["'][^"']*["']\s*\})/,
      `id="${toId}"`,
    );
  });
  return { body: next, rewritten };
}

/**
 * Re-point every cross-link whose `page` title equals `from` to point at `to`
 * instead — the fix for a dangling link caused by title drift (the target page
 * exists under a slightly different title). Rewrites the visible `page` label
 * and drops any stale `id` so the next bind re-attaches it to the new target.
 * Returns the new body and how many links moved. Pure string transform.
 */
export function repointCrossLinkTitle(
  body: string,
  from: string,
  to: string,
): { body: string; repointed: number } {
  let repointed = 0;
  const next = mapTags(body, (tag) => {
    if (readAttr(tag, "page") !== from) return tag;
    repointed++;
    const repaged = tag.replace(
      /\bpage=(?:"[^"]*"|'[^']*'|\{\s*["'][^"']*["']\s*\})/,
      `page="${to}"`,
    );
    // Drop a stale binding — it pointed at the old (wrong) target.
    return repaged.replace(
      /\s+id=(?:"[^"]*"|'[^']*'|\{\s*["'][^"']*["']\s*\})/,
      "",
    );
  });
  return { body: next, repointed };
}

/**
 * Remove every cross-link to `target`, leaving its visible text behind: a
 * `<CrossLink page="X">label</CrossLink>` becomes `label`, and a self-closing
 * `<CrossLink page="X" />` becomes the title text `X`. The fallback for a
 * dangling link whose target genuinely doesn't exist and shouldn't be created.
 * Returns the new body and how many links were unwrapped. Pure.
 */
export function unwrapCrossLink(
  body: string,
  target: string,
): { body: string; removed: number } {
  let removed = 0;
  const re = /<CrossLink\b([^>]*?)(?:\/>|>([\s\S]*?)<\/CrossLink>)/g;
  const next = mapOutsideBackticks(body, (text) =>
    text.replace(re, (full, attrs: string, children?: string) => {
      if (readAttr(`<CrossLink${attrs}>`, "page") !== target) return full;
      removed++;
      return children != null && children.trim() !== "" ? children : target;
    }),
  );
  return { body: next, removed };
}

/**
 * Remove every cross-link bound to an immutable id, preserving its visible
 * children or title. Used when a dissolved structural Page has no successor.
 */
export function unwrapCrossLinkId(
  body: string,
  targetId: string,
): { body: string; removed: number } {
  let removed = 0;
  const re = /<CrossLink\b([^>]*?)(?:\/>|>([\s\S]*?)<\/CrossLink>)/g;
  const next = mapOutsideBackticks(body, (text) =>
    text.replace(re, (full, attrs: string, children?: string) => {
      const tag = `<CrossLink${attrs}>`;
      if (readAttr(tag, "id") !== targetId) return full;
      removed++;
      return children != null && children.trim() !== ""
        ? children
        : (readAttr(tag, "page") ?? targetId);
    }),
  );
  return { body: next, removed };
}

/**
 * Remove only unresolved, title-only CrossLinks from a body.  Bound links are
 * deliberately left alone even when their id is stale: an id is the durable
 * identity contract and dropping it during a best-effort reconciliation would
 * destroy a repairable reference.  This is used after a generation batch has
 * actually committed, when the caller can distinguish a failed same-batch
 * target from an existing or successful target in the final routing map.
 */
export function unwrapUnresolvedTitleOnlyCrossLinks(
  body: string,
  map: RoutingMap,
): { body: string; removed: number } {
  let removed = 0;
  const resolver = buildCrossLinkResolverIndex(map);
  const re = /<CrossLink\b([^>]*?)(?:\/>|>([\s\S]*?)<\/CrossLink>)/g;
  const next = mapOutsideBackticks(body, (text) =>
    text.replace(re, (full, attrs: string, children?: string) => {
      const tag = `<CrossLink${attrs}>`;
      // Only real title-only links are eligible.  In particular, never unwrap
      // an id-bound link just because its visible page label is stale.
      if (readAttr(tag, "id") || !readAttr(tag, "page")) return full;
      const page = readAttr(tag, "page")!;
      if (resolveCrossLinkFromIndex({ page }, resolver)) return full;
      removed++;
      return children != null && children.trim() !== "" ? children : page;
    }),
  );
  return { body: next, removed };
}

/**
 * Pull the `{ id, page }` props off every `<CrossLink>` tag in a body, in
 * document order — the one link extraction every graph consumer shares
 * (knowledge graph, page-graph health, discard's inbound check). Feeding
 * `resolveCrossLink` yields id-keyed edges (ADR-0016) with the title fallback
 * for not-yet-bound links. Fenced code blocks are stripped first so example
 * markup doesn't count as an edge.
 */
export function extractCrossLinkProps(
  body: string,
): { id: string | null; page: string | null }[] {
  const out: { id: string | null; page: string | null }[] = [];
  for (const tag of scannableBody(body).match(CROSSLINK_TAG) ?? []) {
    out.push({ id: readAttr(tag, "id"), page: readAttr(tag, "page") });
  }
  return out;
}

/** The distinct target ids referenced by bound cross-links in a body. */
export function extractCrossLinkIds(body: string): string[] {
  const out = new Set<string>();
  for (const { id } of extractCrossLinkProps(body)) {
    if (id) out.add(id);
  }
  return [...out];
}

export type ResolvedTarget = { id: string; slug: string; title: string };

/** O(1) id/title lookup tables for one immutable routing-map snapshot. */
export type CrossLinkResolverIndex = {
  byId: ReadonlyMap<string, ResolvedTarget>;
  byTitle: ReadonlyMap<string, ResolvedTarget>;
};

/** Deterministic operation counters used by the large-corpus performance tests. */
export type CrossLinkResolverStats = {
  indexBuilds: number;
  indexPageVisits: number;
  idLookups: number;
  titleLookups: number;
};

let resolverStats: CrossLinkResolverStats = {
  indexBuilds: 0,
  indexPageVisits: 0,
  idLookups: 0,
  titleLookups: 0,
};

export function _resetCrossLinkResolverStats(): void {
  resolverStats = {
    indexBuilds: 0,
    indexPageVisits: 0,
    idLookups: 0,
    titleLookups: 0,
  };
}

export function _getCrossLinkResolverStats(): CrossLinkResolverStats {
  return { ...resolverStats };
}

/**
 * Build the resolver tables once per scan. `RoutingMap.pages.find` used to be
 * the effective contract, so retain its first-match behavior when malformed or
 * hand-edited maps contain duplicate ids/titles.
 */
export function buildCrossLinkResolverIndex(
  map: RoutingMap,
): CrossLinkResolverIndex {
  resolverStats.indexBuilds++;
  const byId = new Map<string, ResolvedTarget>();
  const byTitle = new Map<string, ResolvedTarget>();
  for (const page of map.pages) {
    resolverStats.indexPageVisits++;
    const target = { id: page.id, slug: page.slug, title: page.title };
    if (!byId.has(page.id)) byId.set(page.id, target);
    if (!byTitle.has(page.title)) byTitle.set(page.title, target);
  }
  return { byId, byTitle };
}

/** Resolve one link from a pre-built O(1) index. */
export function resolveCrossLinkFromIndex(
  props: { id?: string | null; page?: string | null },
  index: CrossLinkResolverIndex,
): ResolvedTarget | null {
  if (props.id) {
    resolverStats.idLookups++;
    const byId = index.byId.get(props.id);
    if (byId) return { ...byId };
  }
  if (props.page) {
    resolverStats.titleLookups++;
    const byTitle = index.byTitle.get(props.page);
    return byTitle ? { ...byTitle } : null;
  }
  return null;
}

/**
 * Resolve a cross-link's target page from the map. Prefers the bound `id`;
 * falls back to matching `page` (title) for links not yet bound. Returns null
 * when neither resolves (a dangling link).
 */
export function resolveCrossLink(
  props: { id?: string | null; page?: string | null },
  map: RoutingMap,
  index?: CrossLinkResolverIndex,
): ResolvedTarget | null {
  return resolveCrossLinkFromIndex(props, index ?? buildCrossLinkResolverIndex(map));
}

/**
 * Validate authored CrossLinks before a page is published. A target may
 * resolve in the current routing map or name another Page in the same approved
 * batch, which can legitimately be written a few milliseconds later.
 */
export function validateCrossLinkTargets(
  body: string,
  map: RoutingMap | null,
  knownPageTitles: readonly string[] = [],
): string[] {
  const known = new Set(knownPageTitles);
  const errors = new Set<string>();
  const resolver = map ? buildCrossLinkResolverIndex(map) : null;
  for (const props of extractCrossLinkProps(body)) {
    if (resolver && resolveCrossLinkFromIndex(props, resolver)) continue;
    if (props.page && known.has(props.page)) continue;
    if (props.page) {
      errors.add(
        `CrossLink target "${props.page}" does not resolve to an existing or approved Page.`,
      );
    } else if (props.id) {
      errors.add(`CrossLink target id "${props.id}" does not resolve to an existing Page.`);
    }
  }
  return [...errors];
}
