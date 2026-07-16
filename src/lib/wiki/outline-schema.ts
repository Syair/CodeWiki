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
import { extractJson } from "./extract";
import { PAGE_TYPES } from "./schema";

export const CandidateReferenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("symbol"),
    path: z.string().min(1),
    symbol: z.string().min(1),
  }),
  z.object({
    kind: z.literal("lines"),
    path: z.string().min(1),
    lines: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
    ]),
  }),
  z.object({
    kind: z.literal("file"),
    path: z.string().min(1),
  }),
]);

export type CandidateReference = z.infer<typeof CandidateReferenceSchema>;

export const ProposedPageSchema = z.object({
  title: z.string().min(1).max(120),
  type: z.enum(PAGE_TYPES),
  purpose: z.string().min(1),
  topic: z.string().min(1),
  candidate_references: z.array(CandidateReferenceSchema).default([]),
});

export type ProposedPage = z.infer<typeof ProposedPageSchema>;

export const OutlineSchema = z.object({
  pages: z.array(ProposedPageSchema).min(1),
});

export type Outline = z.infer<typeof OutlineSchema>;

/** Discovery and merge may validly conclude that no new Page is warranted. */
export const ProposalSetSchema = z.object({
  pages: z.array(ProposedPageSchema),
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
