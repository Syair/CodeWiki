/**
 * Page-graph integrity (CONTEXT.md "Page graph").
 *
 * Cross-links between pages go by *title* — `<CrossLink page="Login flow" />`
 * navigates through a title→slug map at render time — so the graph can rot in
 * two ways the drift check never sees:
 *
 *   - dangling: a CrossLink whose target title matches no page (the target
 *     was renamed, deleted, or never generated)
 *   - orphan: a page no other page links to. Readers navigating the graph
 *     can't discover it. The Overview is exempt — it's the root.
 *
 * Like drift, this is computed from the pages on disk at view time; nothing
 * is stored.
 */

import { splitPage } from "@/lib/drift/frontmatter";
import { listSlugs, readPage } from "./read";
import type { PageType } from "./schema";

export type CrossLinkEdge = {
  /** The `page` prop as written — a page title. */
  target: string;
  /** Slug of the page whose title matches, or null when dangling. */
  resolvedSlug: string | null;
};

export type PageGraphNode = {
  slug: string;
  title: string;
  type: PageType;
  outbound: CrossLinkEdge[];
  inboundCount: number;
};

/**
 * A closest existing page to re-point a dangling link at. `confident` means the
 * titles differ only in case/punctuation/whitespace (a safe one-click + bulk
 * fix); a non-confident suggestion is a looser token match to review.
 */
export type RepointSuggestion = { title: string; slug: string; confident: boolean };

export type DanglingLink = {
  fromSlug: string;
  fromTitle: string;
  /** The title the CrossLink points at, which no page carries. */
  target: string;
  /** Closest existing page to re-point at, or null when nothing is close. */
  suggestion: RepointSuggestion | null;
};

export type OrphanPage = {
  slug: string;
  title: string;
  type: PageType;
};

export type GraphHealth = {
  nodes: PageGraphNode[];
  dangling: DanglingLink[];
  orphans: OrphanPage[];
};

/**
 * Pull every `<CrossLink page="…" />` target out of an MDX body. Fenced code
 * blocks are stripped first so example markup doesn't count as an edge.
 * Handles the prop shapes the generation prompt produces: double quotes,
 * single quotes, and a braced string literal.
 */
export function extractCrossLinkTargets(body: string): string[] {
  const withoutFences = body.replace(/```[\s\S]*?```/g, "");
  const out: string[] = [];
  const re =
    /<CrossLink\s+page=(?:"([^"]*)"|'([^']*)'|\{\s*["']([^"']*)["']\s*\})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutFences)) !== null) {
    const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (target) out.push(target);
  }
  return out;
}

/**
 * Build the page graph and report its integrity. Pages whose frontmatter
 * can't be parsed are skipped, matching how the sidebar and drift sweeps
 * degrade. Self-links don't count toward inbound — a page can't rescue
 * itself from orphanhood.
 */
/** Min blended token score for a non-exact title to count as a suggestion. */
const REPOINT_CLOSE_BAR = 0.4;

const titleTokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/**
 * Find the existing page a dangling `target` title most likely meant, by
 * comparing normalized tokens. A normalized-exact match (case/punctuation only)
 * is `confident`; a strong-but-inexact token match is offered to review. Pure
 * and deterministic — ties break toward the shorter title.
 */
export function suggestRepoint(
  target: string,
  candidates: { title: string; slug: string }[],
): RepointSuggestion | null {
  const tNorm = titleTokens(target);
  const tStr = tNorm.join(" ");
  const tSet = new Set(tNorm);
  if (tSet.size === 0) return null;

  let best: { title: string; slug: string; score: number; exact: boolean } | null = null;
  for (const c of candidates) {
    if (c.title === target) continue;
    const cTok = titleTokens(c.title);
    if (cTok.length === 0) continue;
    const cSet = new Set(cTok);
    const exact = cTok.join(" ") === tStr;
    let inter = 0;
    for (const x of tSet) if (cSet.has(x)) inter++;
    const jaccard = inter / (tSet.size + cSet.size - inter);
    const containment = inter / Math.min(tSet.size, cSet.size);
    const score = exact ? 1 : 0.5 * jaccard + 0.5 * containment;
    if (
      !best ||
      score > best.score ||
      (score === best.score && c.title.length < best.title.length)
    ) {
      best = { title: c.title, slug: c.slug, score, exact };
    }
  }
  if (!best) return null;
  if (best.exact) return { title: best.title, slug: best.slug, confident: true };
  if (best.score >= REPOINT_CLOSE_BAR)
    return { title: best.title, slug: best.slug, confident: false };
  return null;
}

export async function checkPageGraph(wikiDir: string): Promise<GraphHealth> {
  type Loaded = {
    slug: string;
    title: string;
    type: PageType;
    targets: string[];
  };
  const loaded: Loaded[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    try {
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      loaded.push({
        slug,
        title: page.frontmatter.title,
        type: page.frontmatter.type,
        targets: extractCrossLinkTargets(page.body),
      });
    } catch {
      // unreadable page — skip
    }
  }

  // Duplicate titles shouldn't happen (slugs derive from titles), but if they
  // do, the first page in slug order wins — same answer the reader's
  // title→slug navigation gives.
  const slugByTitle = new Map<string, string>();
  for (const p of loaded) {
    if (!slugByTitle.has(p.title)) slugByTitle.set(p.title, p.slug);
  }

  const inbound = new Map<string, number>(loaded.map((p) => [p.slug, 0]));
  const nodes: PageGraphNode[] = loaded.map((p) => ({
    slug: p.slug,
    title: p.title,
    type: p.type,
    outbound: p.targets.map((target) => ({
      target,
      resolvedSlug: slugByTitle.get(target) ?? null,
    })),
    inboundCount: 0,
  }));

  const candidateTitles = loaded.map((p) => ({ title: p.title, slug: p.slug }));
  // One suggestion per distinct target — the work is identical across edges
  // sharing a target, and the dangling list repeats targets heavily.
  const suggestionByTarget = new Map<string, RepointSuggestion | null>();

  const dangling: DanglingLink[] = [];
  for (const node of nodes) {
    for (const edge of node.outbound) {
      if (edge.resolvedSlug === null) {
        if (!suggestionByTarget.has(edge.target)) {
          suggestionByTarget.set(edge.target, suggestRepoint(edge.target, candidateTitles));
        }
        dangling.push({
          fromSlug: node.slug,
          fromTitle: node.title,
          target: edge.target,
          suggestion: suggestionByTarget.get(edge.target) ?? null,
        });
      } else if (edge.resolvedSlug !== node.slug) {
        inbound.set(edge.resolvedSlug, (inbound.get(edge.resolvedSlug) ?? 0) + 1);
      }
    }
  }
  for (const node of nodes) {
    node.inboundCount = inbound.get(node.slug) ?? 0;
  }

  const orphans: OrphanPage[] = nodes
    .filter((n) => n.type !== "overview" && n.inboundCount === 0)
    .map(({ slug, title, type }) => ({ slug, title, type }));

  return { nodes, dangling, orphans };
}
