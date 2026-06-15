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

import type { RoutingMap } from "@/lib/wiki/routing-map";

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

function mapTags(body: string, fn: (tag: string) => string): string {
  return body.replace(CROSSLINK_TAG, (tag) => fn(tag));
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

/** The distinct target ids referenced by bound cross-links in a body. */
export function extractCrossLinkIds(body: string): string[] {
  const out = new Set<string>();
  const matches = body.match(CROSSLINK_TAG) ?? [];
  for (const tag of matches) {
    const id = readAttr(tag, "id");
    if (id) out.add(id);
  }
  return [...out];
}

export type ResolvedTarget = { id: string; slug: string; title: string };

/**
 * Resolve a cross-link's target page from the map. Prefers the bound `id`;
 * falls back to matching `page` (title) for links not yet bound. Returns null
 * when neither resolves (a dangling link).
 */
export function resolveCrossLink(
  props: { id?: string | null; page?: string | null },
  map: RoutingMap,
): ResolvedTarget | null {
  if (props.id) {
    const byId = map.pages.find((p) => p.id === props.id);
    if (byId) return { id: byId.id, slug: byId.slug, title: byId.title };
  }
  if (props.page) {
    const byTitle = map.pages.find((p) => p.title === props.page);
    if (byTitle) return { id: byTitle.id, slug: byTitle.slug, title: byTitle.title };
  }
  return null;
}
