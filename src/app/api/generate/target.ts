/**
 * Turning a generation request body into a run's start input: what the run
 * is producing, on which project, with which agent. `/api/generate/run`
 * (COD-195) is the one entry point; the body it validates is
 * {@link GenerateBodySchema}.
 */

import { z } from "zod";
import { parseConfirmation } from "@/app/api/confirmation";
import { parseFrontmatterScalars, splitPage } from "@/lib/wiki/page/frontmatter";
import { HttpError } from "@/app/api/http-errors";
import {
  AgentSelectionFields,
  PageSlugSchema,
  type ProjectTarget,
} from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import type { StartGenRunInput } from "@/lib/wiki/generation/gen-run";
import { readPage } from "@/lib/wiki/store/read";
import { PAGE_TYPES, PROVENANCE, type PageType } from "@/lib/wiki/page/schema";

export const GenerateBodySchema = z
  .object({
    ...AgentSelectionFields,
    topic: z.string().optional(),
    type: z.enum(PAGE_TYPES).optional(),
    /**
     * Regen-in-place. When set, skip slug resolution, overwrite the existing
     * page. Topic may be omitted — falls back to the existing frontmatter
     * title so the agent has a topic seed.
     */
    overwriteSlug: PageSlugSchema.optional(),
    /** Provenance to stamp (ADR-0014). Defaults to "outline" when omitted. */
    provenance: z.enum(PROVENANCE).optional(),
    /** Forest parent's page id (ADR-0013) for selection/agent expansion. */
    parent: z.string({ error: "Parent must be a Page id or null" }).nullable().optional(),
    /**
     * Format repair for a malformed page (requires overwriteSlug). The page may
     * not even parse — that's the point — so topic/type fall back to a lenient
     * scalar parse instead of the validated frontmatter the regen path reads.
     */
    reformat: z.boolean().optional(),
    /**
     * A human's Missing-evidence confirmation (ADR-0059), for a regeneration
     * (requires overwriteSlug): re-sent exactly as the refused regeneration's
     * `refusal` gave its values and `readAt`.
     */
    confirmation: z.unknown().optional(),
  })
  .refine((body) => !body.reformat || body.overwriteSlug !== undefined, {
    message: "reformat requires overwriteSlug",
    path: ["reformat"],
  });

export async function resolveGeneration(
  body: z.output<typeof GenerateBodySchema>,
  project: ProjectTarget,
): Promise<StartGenRunInput> {
  const confirmation = parseConfirmation(body.confirmation);
  if (confirmation && !body.overwriteSlug) {
    // A create replaces no evidence, so nothing on it could be confirmed.
    throw new HttpError(400, "A Missing-evidence confirmation requires overwriteSlug");
  }

  const agent = await requireProjectAgent(project, body);
  const { cwd, wikiDir } = project;

  let topic = body.topic?.trim();
  let type: PageType | undefined = body.type;

  if (body.overwriteSlug) {
    const raw = await readPage(body.overwriteSlug, wikiDir);
    if (!raw) {
      throw new HttpError(404, `Page "${body.overwriteSlug}" not found at ${cwd}`);
    }
    if (body.reformat) {
      // A malformed page won't compile; salvage topic/type leniently.
      const scalars = parseFrontmatterScalars(raw.source);
      if (!topic) topic = scalars.title || body.overwriteSlug;
      if (!type && PAGE_TYPES.includes(scalars.type as PageType)) {
        type = scalars.type as PageType;
      }
    } else {
      // Only the frontmatter is needed: the title seeds the topic, the type
      // carries over. Regeneration itself re-reads and re-validates the Page.
      const page = splitPage(raw.source);
      if (!page) {
        throw new HttpError(
          409,
          `Page "${body.overwriteSlug}" has no valid frontmatter; reformat it instead`,
        );
      }
      if (!topic) topic = page.frontmatter.title;
      if (!type) type = page.frontmatter.type;
    }
  }

  if (!topic) {
    throw new HttpError(400, "Missing topic");
  }

  return {
    agent,
    cwd,
    wikiDir,
    // The web app acts for the person using it (ADR-0059).
    authority: "human",
    ...(confirmation ? { confirmation } : {}),
    target: {
      topic,
      type: type ?? null,
      overwriteSlug: body.overwriteSlug ?? null,
      reformat: body.reformat === true,
      provenance: body.provenance ?? null,
      // Preserve absent-vs-null: absent enables auto-filing (ADR-0015).
      ...(body.parent !== undefined ? { parent: body.parent } : {}),
    },
  };
}
