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

export type DanglingLink = {
  fromSlug: string;
  fromTitle: string;
  /** The title the CrossLink points at, which no page carries. */
  target: string;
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

  const dangling: DanglingLink[] = [];
  for (const node of nodes) {
    for (const edge of node.outbound) {
      if (edge.resolvedSlug === null) {
        dangling.push({
          fromSlug: node.slug,
          fromTitle: node.title,
          target: edge.target,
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
