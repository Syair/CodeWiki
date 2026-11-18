/**
 * Schema for the Outline agent's JSON output and helpers to pull it out of an
 * agent's stdout. Mirrors the per-page Generate frontmatter shape so the
 * `topic` and `candidate_references` fields flow cleanly into per-page runs.
 *
 * `candidate_references` is advisory only; the
 * authoritative `references:` list is what the per-page Generate writes into
 * the page frontmatter when each page is actually generated.
 */

import { z } from "zod";
import type { CandidateReference } from "@/lib/wiki/generation/generation-evidence";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import {
  MAX_CANDIDATE_REFERENCES,
  MAX_FEATURE_ID_CHARS,
  MAX_OUTLINE_PAGES,
  MAX_PAGE_FEATURES,
  MAX_PROPOSED_PAGE_PURPOSE_CHARS,
  MAX_PROPOSED_TITLE_CHARS,
  MAX_PROPOSED_PAGE_TOPIC_CHARS,
  MAX_REFERENCE_PATH_CHARS,
  MAX_REFERENCE_SYMBOL_CHARS,
} from "./planning-contract";

export const CandidateReferenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("symbol"),
    path: z.string().min(1).max(MAX_REFERENCE_PATH_CHARS),
    symbol: z.string().min(1).max(MAX_REFERENCE_SYMBOL_CHARS),
  }),
  z.object({
    kind: z.literal("lines"),
    path: z.string().min(1).max(MAX_REFERENCE_PATH_CHARS),
    lines: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
    ]),
  }),
  z.object({
    kind: z.literal("file"),
    path: z.string().min(1).max(MAX_REFERENCE_PATH_CHARS),
  }),
]) satisfies z.ZodType<CandidateReference>;

export const ProposedPageSchema = z.object({
  title: z.string().min(1).max(MAX_PROPOSED_TITLE_CHARS),
  type: z.enum(PAGE_TYPES),
  purpose: z.string().min(1).max(MAX_PROPOSED_PAGE_PURPOSE_CHARS),
  topic: z.string().min(1).max(MAX_PROPOSED_PAGE_TOPIC_CHARS),
  candidate_references: z
    .array(CandidateReferenceSchema)
    .max(MAX_CANDIDATE_REFERENCES)
    .default([]),
  /**
   * Ids of the Features this Page documents, taken from the Planning Brief.
   * The proposal only names them. Whether one is a Feature of the map is
   * decided when the published Page is bound, never here.
   */
  features: z.array(z.string().min(1).max(MAX_FEATURE_ID_CHARS)).max(MAX_PAGE_FEATURES).optional(),
});

export type ProposedPage = z.infer<typeof ProposedPageSchema>;

/**
 * Internal bootstrap projection. Ordinary Agent proposal schemas deliberately
 * do not accept this field: only the code-graph transform may attach the full
 * Louvain jurisdiction before it enters the cache/review/batch path.
 */
export const BootstrapProposedPageSchema = ProposedPageSchema.extend({
  area_files: z.array(z.string().min(1).max(MAX_REFERENCE_PATH_CHARS)).optional(),
});

export type BootstrapProposedPage = z.infer<typeof BootstrapProposedPageSchema>;

/** Discovery and merge may validly conclude that no new Page is warranted. */
export const ProposalSetSchema = z.object({
  pages: z.array(ProposedPageSchema).max(MAX_OUTLINE_PAGES),
});
export type ProposalSet = z.infer<typeof ProposalSetSchema>;
