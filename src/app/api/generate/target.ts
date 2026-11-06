/**
 * Turning a generation request body into a resolved run target: what the run
 * is producing, on which project, with which agent. `/api/generate/run`
 * (COD-195) is the one entry point; the body it validates is `GenRequest`.
 */

import { parseConfirmation } from "@/app/api/confirmation";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { HttpError, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";
import type { Agent } from "@/lib/agents/agent";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import type { GenRunTarget } from "@/lib/wiki/generation/gen-run-snapshot";
import { isValidSlug, parseFrontmatterScalars, readPage } from "@/lib/wiki/store/read";
import { PAGE_TYPES, PROVENANCE, type PageType, type Provenance } from "@/lib/wiki/page/schema";

type GenerateBody = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  effort?: string;
  topic?: string;
  type?: PageType;
  /**
   * Optional target codebase. Defaults to the current project per the
   * registry. Must name a *registered* project — it is where the agent is
   * spawned and where the page is written — so an unknown path is a 409.
   */
  cwd?: string;
  /**
   * Regen-in-place. When set, skip slug resolution, overwrite the existing
   * page. Topic may be omitted — falls back to the existing frontmatter
   * title so the agent has a topic seed.
   */
  overwriteSlug?: string;
  /** Provenance to stamp (ADR-0014). Defaults to "outline" when omitted. */
  provenance?: Provenance;
  /** Forest parent's page id (ADR-0013) for selection/agent expansion. */
  parent?: string | null;
  /**
   * Format repair for a malformed page (requires overwriteSlug). The page may
   * not even parse — that's the point — so topic/type fall back to a lenient
   * scalar parse instead of the validated frontmatter the regen path reads.
   */
  reformat?: boolean;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), for a regeneration
   * (requires overwriteSlug): re-sent exactly as the refused regeneration's
   * `refusal` gave its values and `readAt`.
   */
  confirmation?: unknown;
};

type ResolvedGeneration = {
  agent: Agent;
  cwd: string;
  wikiDir: string;
  target: GenRunTarget;
  /**
   * Who the generation acts for (ADR-0059): the web app, which acts for the
   * person using it.
   */
  authority: CallerAuthority;
  /** A regeneration's Missing-evidence confirmation, parsed; absent when none was sent. */
  confirmation?: MissingEvidenceConfirmation;
};

export async function resolveGenerationTarget(
  req: Request,
): Promise<ResolvedGeneration> {
  const body = await parseJson<GenerateBody>(req);
  if (!body.agentId || typeof body.agentId !== "string") {
    throw new HttpError(400, "Missing agentId");
  }
  if (body.type && !PAGE_TYPES.includes(body.type)) {
    throw new HttpError(400, `Unknown type "${body.type}"`);
  }
  if (body.provenance && !PROVENANCE.includes(body.provenance)) {
    throw new HttpError(400, `Unknown provenance "${body.provenance}"`);
  }
  if (
    body.parent !== undefined &&
    body.parent !== null &&
    typeof body.parent !== "string"
  ) {
    throw new HttpError(400, "Parent must be a Page id or null");
  }
  if (body.overwriteSlug && !isValidSlug(body.overwriteSlug)) {
    throw new HttpError(400, `Invalid overwriteSlug "${body.overwriteSlug}"`);
  }
  if (body.reformat && !body.overwriteSlug) {
    throw new HttpError(400, "reformat requires overwriteSlug");
  }
  const confirmation = parseConfirmation(body.confirmation);
  if (confirmation && !body.overwriteSlug) {
    // A create replaces no evidence, so nothing on it could be confirmed.
    throw new HttpError(400, "A Missing-evidence confirmation requires overwriteSlug");
  }

  const project = await requireProjectTarget({ cwd: body.cwd });
  const agent = await requireAgent(project, body);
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
    authority: "human",
    ...(confirmation ? { confirmation } : {}),
    target: {
      topic,
      type: type ?? null,
      overwriteSlug: body.overwriteSlug ?? null,
      reformat: body.reformat === true,
      provenance: body.provenance ?? null,
      // Preserve absent-vs-null: absent enables auto-filing (ADR-0015).
      ...("parent" in body ? { parent: body.parent } : {}),
    },
  };
}
