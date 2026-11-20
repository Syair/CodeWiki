/**
 * Schemas for `.codewiki/*.mdx` page frontmatter.
 *
 * The components a page body may use are the locked vocabulary,
 * declared in `component-vocabulary.ts`; markdown prose compiles to plain
 * HTML and is not part of it. Validation is post-generation.
 */

import { z } from "zod";

export const PAGE_TYPES = ["flow", "overview", "module", "glossary"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/**
 * A page's **Role** — its structural job in the navigation forest,
 * orthogonal to its {@link PageType} (the reading lens). `category` = a
 * reference-less grouping page, the bounded top tier; `area` = a Louvain-born
 * subsystem root carrying a mechanically-stamped community set; `content` =
 * every leaf page. Navigation and Coverage constraints key off role, never
 * `type` — which keeps "type does not drive navigation" intact.
 */
export const ROLES = ["category", "area", "content"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Resolve a page's {@link Role}, inferring from `type` when the field is absent
 * (Role migration window): a legacy `overview` page was always an Area root,
 * so it infers `area`; everything else infers `content`. The single chokepoint
 * every navigation/coverage site reads through, so an unstamped page behaves
 * exactly as it did before roles existed until the migration stamps it.
 */
export function roleOf(page: { type: PageType; role?: Role | null }): Role {
  return page.role ?? (page.type === "overview" ? "area" : "content");
}

/**
 * Where a page came from. `outline` = the top-down outline pass;
 * `selection` = Feature 1's in-reader expand; `agent-expand` = Feature 2's
 * expand endpoint; `direct` = Direct authoring via the live endpoint
 * (the external agent wrote the page itself). Origin only: never
 * rewritten on update.
 */
export const PROVENANCE = [
  "outline",
  "selection",
  "agent-expand",
  "direct",
  // `structural` = born from a Consolidation structural pass, e.g. a
  // Category grouping page. Gated at approval, so it never enters the Review
  // queue (whose membership is selection | agent-expand | direct).
  "structural",
] as const;
export type Provenance = (typeof PROVENANCE)[number];

/**
 * A Reference's **Location commit**: the HEAD a repair re-pointed
 * it at in a wiki repository, 12 characters as written. Placement-only: a
 * newer one makes the Reference Checkout behind and joins Monotone capture's
 * pre-write set, but it never feeds Lag or a Drift git baseline. CodeWiki
 * stamps it itself, only through Publication's repair-anchor intent after the
 * same trunk checks as an anchor, and never takes it from an Agent or caller;
 * an in-repo repair stamps none, and a write that recaptures the Reference
 * drops it. The schema keeps it so validated frontmatter still carries it to
 * placement. Same untrusted-stamp contract as `generated_at_sha`: shape is the
 * GitPort's business, not the schema's.
 */
const locatedAt = z.string().min(1).optional();

const symbolAnchor = z.object({
  kind: z.literal("symbol"),
  path: z.string().min(1),
  symbol: z.string().min(1),
});
const linesAnchor = z.object({
  kind: z.literal("lines"),
  path: z.string().min(1),
  lines: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
});
const fileAnchor = z.object({ kind: z.literal("file"), path: z.string().min(1) });

/**
 * A Reference with no evidence: the citation it names and nothing else. The
 * shape an owner stores when it keeps the evidence somewhere other than on the
 * Reference, as the Feature map does. Strict, so a hash written beside the
 * anchor is refused where stripping it would hide that a caller supplied one.
 */
export const ReferenceAnchorSchema = z.discriminatedUnion("kind", [
  symbolAnchor.strict(),
  linesAnchor.strict(),
  fileAnchor.strict(),
]);

export type ReferenceAnchor = z.infer<typeof ReferenceAnchorSchema>;

export const ReferenceSchema = z.discriminatedUnion("kind", [
  symbolAnchor.extend({
    body_hash: z.string().optional(),
    signature_hash: z.string().optional(),
    located_at: locatedAt,
  }),
  linesAnchor.extend({
    body_hash: z.string().optional(),
    located_at: locatedAt,
  }),
  fileAnchor.extend({
    /** Whole-file hash used by explicit Revalidation and as drift truth when
     * the verified source snapshot included uncommitted work. */
    body_hash: z.string().optional(),
    located_at: locatedAt,
  }),
]);

export type Reference = z.infer<typeof ReferenceSchema>;

/**
 * A Reference's **identity** — the citation unit it names, independent of the
 * drift evidence captured against it.
 *
 * `body_hash` and `signature_hash` are *evidence*, not identity: they change
 * with every commit that touches the symbol, so two Pages citing the same
 * symbol at different `generated_at_sha` hold the same reference carrying
 * different proof. Anything that deduplicates, compares, or joins references
 * must key on this and never on the whole object — structural equality treats
 * one citation with two hashes as two citations.
 *
 * It is also the citation unit the routing map indexes ({@link symbolUnit} /
 * {@link linesUnit}) and the label a Reference's failures carry, so a key means
 * the same thing everywhere.
 */
export function referenceUnitKey(ref: ReferenceAnchor): string {
  if (ref.kind === "symbol") return symbolUnit(ref.path, ref.symbol);
  if (ref.kind === "lines") return linesUnit(ref.path, ref.lines);
  return ref.path;
}

/** The citation unit of a symbol Reference: `path#symbol`. */
export function symbolUnit(path: string, symbol: string): string {
  return `${path}#${symbol}`;
}

/** The citation unit of a line-range Reference: `path#Lstart-end`. */
export function linesUnit(path: string, lines: readonly [number, number]): string {
  return `${path}#L${lines[0]}-${lines[1]}`;
}

/**
 * The anchor a citation unit names: the inverse of {@link referenceUnitKey}.
 * A key with no `#` is a file; `#L<start>-<end>` is a line range; any other
 * `#` suffix is a symbol.
 */
export function referenceOfUnitKey(key: string): ReferenceAnchor {
  const at = key.lastIndexOf("#");
  if (at <= 0) return { kind: "file", path: key };
  const path = key.slice(0, at);
  const unit = key.slice(at + 1);
  const lines = /^L(\d+)-(\d+)$/.exec(unit);
  return lines
    ? { kind: "lines", path, lines: [Number(lines[1]), Number(lines[2])] }
    : { kind: "symbol", path, symbol: unit };
}

/**
 * A Reference's anchor alone, every evidence field (`body_hash`,
 * `signature_hash`, `located_at`) dropped: the form to write when evidence is
 * recaptured later, to compare, or to display.
 */
export function referenceAnchor(ref: ReferenceAnchor): ReferenceAnchor {
  if (ref.kind === "symbol") return { kind: "symbol", path: ref.path, symbol: ref.symbol };
  if (ref.kind === "lines") return { kind: "lines", path: ref.path, lines: ref.lines };
  return { kind: "file", path: ref.path };
}

/** Whether two References name the same citation, whatever evidence each carries. */
export function sameReference(a: ReferenceAnchor, b: ReferenceAnchor): boolean {
  return a.kind === b.kind && referenceUnitKey(a) === referenceUnitKey(b);
}

/**
 * How a Reference reads to a person: `path # symbol`, `path:start-end`, or the
 * bare `path` for a whole-file citation.
 */
export function referenceDisplayLabel(ref: ReferenceAnchor): string {
  if (ref.kind === "symbol") return `${ref.path} # ${ref.symbol}`;
  if (ref.kind === "lines") return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

/**
 * A Capability's reuse status: `exported` = call it as-is;
 * `internal` = it exists but is private — the corrective action is "export
 * this one and call it", not "rewrite it".
 */
export const CAPABILITY_STATUS = ["exported", "internal"] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUS)[number];

/**
 * A **Capability** (CONTEXT.md): an authored, reusable unit of
 * behavior — a symbol Reference plus intent-prose plus a reuse status. The
 * `purpose` is written in *searcher's terms* ("sums the prices of items in
 * the cart"), which is what lets a lexical search bridge the gap between a
 * caller's concept and a symbol named for its implementation. Always
 * symbol-anchored, so it rides the per-symbol drift pipeline via
 * {@link capabilityReference}; `body_hash`/`signature_hash` are stamped by
 * capture, exactly like a symbol Reference's.
 */
export const CapabilitySchema = z.object({
  path: z.string().min(1),
  symbol: z.string().min(1),
  /** Intent-prose: what this does, in the words a searcher would type. */
  purpose: z.string().min(1),
  status: z.enum(CAPABILITY_STATUS),
  body_hash: z.string().optional(),
  signature_hash: z.string().optional(),
});

export type Capability = z.infer<typeof CapabilitySchema>;

/** View a Capability as the symbol Reference it is anchored on. */
export function capabilityReference(cap: Capability): Reference {
  return {
    kind: "symbol",
    path: cap.path,
    symbol: cap.symbol,
    ...(cap.body_hash !== undefined ? { body_hash: cap.body_hash } : {}),
    ...(cap.signature_hash !== undefined
      ? { signature_hash: cap.signature_hash }
      : {}),
  };
}

export const FrontmatterSchema = z.object({
  /**
   * Immutable page identity. Optional in the schema so pre-pivot
   * pages still validate; the migration (`ensurePageIds`) stamps any page
   * missing one, after which it is effectively required.
   */
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  type: z.enum(PAGE_TYPES),
  /**
   * One-line statement of the Page's job in the wiki. Optional so Pages born
   * before lifecycle-aware Planning remain valid; routing-map rebuild derives
   * a deterministic fallback until the Page is next regenerated.
   */
  purpose: z.string().min(1).max(280).optional(),
  /**
   * Structural role in the navigation forest. Optional so pre-role
   * pages validate; {@link roleOf} infers it (`overview` ⇒ `area`) until the
   * migration stamps it. Stamped in code at write time, never model-authored.
   */
  role: z.enum(ROLES).optional(),
  /** Forest parent's page id. Absent ⇒ this page is a root. */
  parent: z.string().min(1).optional(),
  /** How this page was created. Defaults to `outline` when absent. */
  provenance: z.enum(PROVENANCE).optional(),
  /**
   * The commit this page's evidence was captured against. Deliberately *not*
   * format-checked: frontmatter comes from whatever repo CodeWiki was pointed
   * at, and a schema failure here does not merely drop the field — the page
   * throws at compile (`compilePageWithComponents`) and falls out of every
   * sweep (`splitPage` returns null). A page must stay readable even when its
   * stamp is junk. Sha *shape* is enforced at the one seam a bad one can hurt:
   * the GitPort (`@/lib/git`) rejects anything that is not a git object name
   * before it can become a `git` argv, and degrades to its usual null.
   */
  generated_at_sha: z.string().min(1),
  generated_at: z.string().datetime().optional(),
  generated_by: z
    .object({
      agent_id: z.string(),
      version: z.string().nullable().optional(),
    })
    .optional(),
  /** Explicit verification metadata. Kept separate from generation
   * because Revalidation changes evidence, not prose authorship. Same
   * untrusted-stamp contract as {@link FrontmatterSchema}'s
   * `generated_at_sha`: shape is the GitPort's business, not the schema's. */
  verified_at_sha: z.string().min(1).optional(),
  verified_at: z.string().datetime().optional(),
  verified_by: z.enum(["human", "direct"]).optional(),
  verified_source_clean: z.boolean().optional(),
  references: z.array(ReferenceSchema).default([]),
  /**
   * The page's reuse surface — authored by the Agent during
   * Module-page generation. Defaults empty so pre-Capability pages validate.
   */
  capabilities: z.array(CapabilitySchema).default([]),
});

export type Frontmatter = z.infer<typeof FrontmatterSchema>;
