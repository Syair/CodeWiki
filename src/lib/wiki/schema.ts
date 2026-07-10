/**
 * Schemas for `.codewiki/*.mdx` page frontmatter and the component allowlist
 * a generated page is permitted to use.
 *
 * The component allowlist is the union of:
 *   - the locked vocabulary (see ADR-0004) exposed from `@/components/mdx`
 *   - intrinsic markdown elements that compile to plain HTML (h1, p, etc.)
 *     — these are always allowed because the MDX compiler emits them from
 *     prose syntax, not from explicit JSX
 *
 * Validation against this allowlist is post-generation: see ADR-0007.
 */

import { z } from "zod";
import { ALLOWED_COMPONENT_NAMES } from "./component-vocabulary";

export const PAGE_TYPES = ["flow", "overview", "module", "glossary"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/**
 * Where a page came from (ADR-0014). `outline` = the top-down outline pass;
 * `selection` = Feature 1's in-reader expand; `agent-expand` = Feature 2's
 * expand endpoint; `direct` = Direct authoring via the live endpoint
 * (ADR-0027 — the external agent wrote the page itself). Drives the "grown
 * by agents" catch-up band. Origin only: never rewritten on update.
 */
export const PROVENANCE = ["outline", "selection", "agent-expand", "direct"] as const;
export type Provenance = (typeof PROVENANCE)[number];

export const ReferenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("symbol"),
    path: z.string().min(1),
    symbol: z.string().min(1),
    body_hash: z.string().optional(),
    signature_hash: z.string().optional(),
  }),
  z.object({
    kind: z.literal("lines"),
    path: z.string().min(1),
    lines: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
    body_hash: z.string().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    path: z.string().min(1),
  }),
]);

export type Reference = z.infer<typeof ReferenceSchema>;

/**
 * A Capability's reuse status (ADR-0025): `exported` = call it as-is;
 * `internal` = it exists but is private — the corrective action is "export
 * this one and call it", not "rewrite it".
 */
export const CAPABILITY_STATUS = ["exported", "internal"] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUS)[number];

/**
 * A **Capability** (CONTEXT.md, ADR-0025): an authored, reusable unit of
 * behavior — a symbol Reference plus intent-prose plus a reuse status. The
 * `purpose` is written in *searcher's terms* ("sums the prices of items in
 * the cart"), which is what lets a lexical search bridge the gap between a
 * caller's concept and a symbol named for its implementation. Always
 * symbol-anchored, so it rides the per-symbol drift pipeline (ADR-0002) via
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

/** View a Capability as the symbol Reference it is anchored on (ADR-0025). */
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
   * Immutable page identity (ADR-0013). Optional in the schema so pre-pivot
   * pages still validate; the migration (`ensurePageIds`) stamps any page
   * missing one, after which it is effectively required.
   */
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  type: z.enum(PAGE_TYPES),
  /** Forest parent's page id (ADR-0013). Absent ⇒ this page is a root. */
  parent: z.string().min(1).optional(),
  /** How this page was created (ADR-0014). Defaults to `outline` when absent. */
  provenance: z.enum(PROVENANCE).optional(),
  generated_at_sha: z.string().min(1),
  generated_at: z.string().datetime().optional(),
  generated_by: z
    .object({
      agent_id: z.string(),
      version: z.string().nullable().optional(),
    })
    .optional(),
  references: z.array(ReferenceSchema).default([]),
  /**
   * The page's reuse surface (ADR-0025) — authored by the Agent during
   * Module-page generation. Defaults empty so pre-Capability pages validate.
   */
  capabilities: z.array(CapabilitySchema).default([]),
});

export type Frontmatter = z.infer<typeof FrontmatterSchema>;

/**
 * JSX tag names a generated page may use. Anything else is a validation error.
 */
export const ALLOWED_JSX_TAGS = new Set<string>(ALLOWED_COMPONENT_NAMES);

/**
 * Intrinsic HTML elements emitted by markdown syntax. We don't validate
 * against this list (the MDX compiler produces them from prose) but it is
 * useful documentation for what passes through.
 */
export const INTRINSIC_HTML = new Set<string>([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "code",
  "pre",
  "blockquote",
  "a",
  "img",
  "table",
  "thead",
  "tbody",
  "tr",
  "td",
  "th",
  "hr",
  "br",
  "span",
  "div",
]);
