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
import { ALLOWED_COMPONENT_NAMES } from "@/components/mdx";

export const PAGE_TYPES = ["flow", "overview", "module", "glossary"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/**
 * Where a page came from (ADR-0014). `outline` = the top-down outline pass;
 * `selection` = Feature 1's in-reader expand; `agent-expand` = Feature 2's
 * expand endpoint. Drives the "grown by agents" catch-up band.
 */
export const PROVENANCE = ["outline", "selection", "agent-expand"] as const;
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
