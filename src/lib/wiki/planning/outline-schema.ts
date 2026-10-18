/**
 * Schema for the Outline agent's JSON output and helpers to pull it out of an
 * agent's stdout. Mirrors the per-page Generate frontmatter shape so the
 * `topic` and `candidate_references` fields flow cleanly into per-page runs.
 *
 * See ADR-0011 for the design — `candidate_references` is advisory only; the
 * authoritative `references:` list is what the per-page Generate writes into
 * the page frontmatter when each page is actually generated.
 */

import { z } from "zod";
import { extractJson } from "@/lib/wiki/citations/extract";
import {
  MAX_SLICE_CONTEXT_FILES,
  MAX_SLICE_TARGETS,
} from "./planning-slices";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";

/**
 * Agent output limits. These are deliberately explicit at the JSON boundary:
 * prompt wording is advisory, while a retryable schema error is the safe
 * response to an unexpectedly large completion. The values leave room for a
 * few coherent proposals while preventing a single response from turning
 * into an unbounded prompt/cache payload.
 */
/** The largest review batch supported by the planning queue (8/16/24). */
export const MAX_OUTLINE_PAGES = 24;
/** A page may cite at most one slice's worth of context files. */
export const MAX_CANDIDATE_REFERENCES = MAX_SLICE_CONTEXT_FILES;
export const MAX_REFERENCE_PATH_CHARS = 1_024;
export const MAX_REFERENCE_SYMBOL_CHARS = 512;
export const MAX_PROPOSED_PAGE_PURPOSE_CHARS = 4_000;
export const MAX_PROPOSED_PAGE_TOPIC_CHARS = 8_000;
/** A scout can return no more pages than the largest review batch. */
export const MAX_SCOUT_CANDIDATES = MAX_OUTLINE_PAGES;
/** Handoffs are bounded independently, but use the same batch-sized budget. */
export const MAX_SCOUT_HANDOFFS = MAX_OUTLINE_PAGES;
/** A candidate can only claim files from one slice's target set. */
export const MAX_SCOUT_FILES = MAX_SLICE_TARGETS;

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
]);

export type CandidateReference = z.infer<typeof CandidateReferenceSchema>;

export const ProposedPageSchema = z.object({
  title: z.string().min(1).max(120),
  type: z.enum(PAGE_TYPES),
  purpose: z.string().min(1).max(MAX_PROPOSED_PAGE_PURPOSE_CHARS),
  topic: z.string().min(1).max(MAX_PROPOSED_PAGE_TOPIC_CHARS),
  candidate_references: z
    .array(CandidateReferenceSchema)
    .max(MAX_CANDIDATE_REFERENCES)
    .default([]),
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

export const OutlineSchema = z.object({
  pages: z.array(ProposedPageSchema).min(1).max(MAX_OUTLINE_PAGES),
});

export type Outline = z.infer<typeof OutlineSchema>;

/** Discovery and merge may validly conclude that no new Page is warranted. */
export const ProposalSetSchema = z.object({
  pages: z.array(ProposedPageSchema).max(MAX_OUTLINE_PAGES),
});
export type ProposalSet = z.infer<typeof ProposalSetSchema>;

/**
 * Pull the JSON outline body out of an agent's stdout. The agent is prompted
 * to emit a single fenced ```json block; the shared extractor also accepts an
 * unlabeled fence or raw output starting with `{`, and disambiguates multiple
 * fences by the outline's `"pages":` key.
 */
export function extractOutlineJson(stdout: string): string | null {
  return extractJson(stdout, { requiredKey: "pages" });
}
