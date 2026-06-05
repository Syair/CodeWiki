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

/**
 * Pull the JSON outline body out of an agent's stdout. The agent is prompted
 * to emit a single fenced ```json block; we also accept an unlabeled fence,
 * or raw output that starts with `{`, mirroring the resilience of extractMdx.
 */
export function extractOutlineJson(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const labeled = /```json\s*\n([\s\S]*?)\n?```/i.exec(trimmed);
  if (labeled) return labeled[1].trim();

  const fences = [...trimmed.matchAll(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```/g)];
  if (fences.length === 1) return fences[0][1].trim();
  if (fences.length > 1) {
    const containing = fences
      .map((m) => m[1].trim())
      .filter((b) => /"pages"\s*:/.test(b));
    if (containing.length > 0) {
      return containing.sort((a, b) => b.length - a.length)[0];
    }
  }

  if (trimmed.startsWith("{")) return trimmed;
  return null;
}
