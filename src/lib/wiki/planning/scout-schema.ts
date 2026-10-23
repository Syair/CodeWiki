import { z } from "zod";
import {
  MAX_SCOUT_CANDIDATES,
  MAX_SCOUT_FILES,
  MAX_SCOUT_HANDOFFS,
  ProposedPageSchema,
} from "./outline-schema";
import {
  MAX_NEARBY_PAGES,
  MAX_SCOUT_PAGE_FIELD_CHARS,
  MAX_SLICE_AREAS,
} from "./planning-slices";
import { PAGE_TYPES, ROLES } from "@/lib/wiki/page/schema";

/** A semantic Handoff a scout reports — the non-import crossing merge joins. */
export const ScoutHandoffSchema = z.object({
  direction: z.enum(["emit", "consume"]),
  kind: z.enum(["http", "queue", "event", "command", "contract"]),
  key: z.string().min(1).max(1_024),
});
export type ScoutHandoff = z.infer<typeof ScoutHandoffSchema>;

/** One candidate page a scout proposes, plus the seed gaps it expects to close. */
export const ScoutCandidateSchema = ProposedPageSchema.extend({
  seed_gaps_addressed: z
    .array(z.string().min(1).max(1_024))
    .max(MAX_SCOUT_FILES)
    .default([]),
});
export type ScoutCandidateInput = z.infer<typeof ScoutCandidateSchema>;

const ProcessedScoutCandidateSchema = ScoutCandidateSchema.extend({
  candidateId: z.string().min(1).max(128),
});
export type ScoutCandidate = z.infer<typeof ProcessedScoutCandidateSchema>;

/** Authoritative live Agent-output schema. */
export const ScoutOutputSchema = z.object({
  candidates: z.array(ScoutCandidateSchema).max(MAX_SCOUT_CANDIDATES).default([]),
  handoffs: z.array(ScoutHandoffSchema).max(MAX_SCOUT_HANDOFFS).default([]),
});
export type ScoutOutput = z.infer<typeof ScoutOutputSchema>;

const NearbyPageSchema = z.object({
  id: z.string().max(MAX_SCOUT_PAGE_FIELD_CHARS),
  title: z.string().max(MAX_SCOUT_PAGE_FIELD_CHARS),
  type: z.enum(PAGE_TYPES),
  role: z.enum(ROLES),
  parent: z.string().max(MAX_SCOUT_PAGE_FIELD_CHARS).nullable(),
  purpose: z.string().max(MAX_SCOUT_PAGE_FIELD_CHARS),
});

/**
 * Authoritative post-processing result consumed by merge/frontier code and
 * persisted by the scout cache. Candidate and Handoff fields are derived from
 * the exact same schemas used at the live Agent boundary above.
 */
export const ScoutResultSchema = z.object({
  sliceId: z.string().min(1).max(2_048),
  kind: z.enum(["area", "boundary"]),
  areaIds: z.array(z.string().max(1_024)).max(MAX_SLICE_AREAS),
  areaTitles: z.array(z.string().max(1_024)).max(MAX_SLICE_AREAS),
  nearbyPages: z.array(NearbyPageSchema).max(MAX_NEARBY_PAGES),
  evidenceHash: z.string().max(128),
  candidates: z.array(ProcessedScoutCandidateSchema).max(MAX_SCOUT_CANDIDATES),
  handoffs: z.array(ScoutHandoffSchema).max(MAX_SCOUT_HANDOFFS),
});
export type ScoutResult = z.infer<typeof ScoutResultSchema>;

