/**
 * In-place Page regeneration (COD-174).
 *
 * Regeneration and fresh generation used to be the same function with an
 * `overwriteSlug` flag: the flag selected which of two jobs ran, and an
 * omitted argument was the difference between authoring a Page and replacing
 * one. That let fresh generation overwrite an existing Page, and it made the
 * regeneration path read its target three separate times — once to validate
 * the parent, once to build the repair prompt, once to re-stamp identity —
 * with a concurrent write able to land between any two of them.
 *
 * Here the target is **claimed** once, under the wiki write lock, and every
 * later decision reads that one snapshot. What regeneration preserves is
 * exactly what identity means for a Page: its immutable `id` (and with it every
 * inbound CrossLink), its Parent, its Role, its Provenance, and its Purpose.
 * Re-parenting belongs to Consolidation, not to a content rewrite.
 */

import { splitPage } from "@/lib/drift/frontmatter";
import { salvageIdentity } from "@/lib/wiki/render/format-health";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";
import { isValidSlug, readPage } from "@/lib/wiki/page/read";
import {
  _runRegeneration,
  type GenerateExecutionOptions,
  type GenerateExecutionResult,
  type GenerateOptions,
  type GenerateResult,
  type RegenTarget,
} from "./generate-page";

/**
 * A regeneration's options: generation's, whose `confirmation` (a human's
 * Missing-evidence confirmation, ADR-0059) applies here and nowhere else.
 */
export type RegenerateOptions = Omit<GenerateOptions, "autoFileParent"> & {
  /** The Page being replaced. Its identity survives; its content does not. */
  slug: string;
  /**
   * Format repair for a malformed Page. Instead of researching the topic
   * afresh, the prompt feeds the claimed source back with its validation
   * errors and asks for a format-only repair that preserves the content.
   */
  reformat?: boolean;
};

export type RegenerateExecutionOptions = RegenerateOptions & {
  /** Leave the write tail to an outer batch publisher. */
  deferPublish?: boolean;
};

/**
 * Read the Page and freeze what regeneration must preserve.
 *
 * Under the write lock, so the snapshot is not taken mid-way through someone
 * else's structural commit — a merge or re-parent that is half-applied would
 * otherwise be read as the Page's durable identity and re-stamped as such.
 * Returns null when the Page is gone.
 *
 * The snapshot is also the prior every judgement of this regeneration is made
 * against (ADR-0059): Monotone capture before the Agent is paid and again at
 * prepare. The lock is released before the Agent runs, which takes minutes,
 * so publication re-reads the Page under a lock of its own and writes only
 * while these bytes still stand; a Page rewritten meanwhile ends the run in
 * phase `conflict` with the concurrent bytes kept.
 */
async function claimTarget(wikiDir: string, slug: string): Promise<RegenTarget | null> {
  return withWikiWrite(wikiDir, async () => {
    const existing = await readPage(slug, wikiDir);
    if (!existing) return null;
    const frontmatter = splitPage(existing.source)?.frontmatter;
    if (frontmatter) {
      return {
        slug,
        source: existing.source,
        id: frontmatter.id,
        parent: frontmatter.parent ?? null,
        provenance: frontmatter.provenance ?? null,
        purpose: frontmatter.purpose,
        role: frontmatter.role ?? null,
      };
    }
    // Frontmatter too corrupt for the strict parser — the reformat case.
    // Salvage identity leniently so the repaired Page keeps its id (and with it
    // every inbound cross-link) instead of minting a new one.
    const salvaged = salvageIdentity(existing.source);
    return {
      slug,
      source: existing.source,
      id: salvaged.id ?? undefined,
      parent: salvaged.parent,
      provenance: salvaged.provenance,
      purpose: undefined,
      role: undefined,
    };
  });
}

export function regeneratePage(
  opts: RegenerateOptions & { deferPublish: true },
): Promise<GenerateExecutionResult>;
export function regeneratePage(opts: RegenerateOptions): Promise<GenerateResult>;
export async function regeneratePage(
  opts: RegenerateExecutionOptions,
): Promise<GenerateExecutionResult> {
  if (!isValidSlug(opts.slug)) {
    return {
      ok: false,
      phase: "validation",
      errors: [`Invalid slug "${opts.slug}"`],
      attempts: 0,
    };
  }

  const target = await claimTarget(opts.wikiDir, opts.slug);
  if (!target) {
    const message = `Page "${opts.slug}" not found — nothing to regenerate.`;
    opts.onEvent?.({ kind: "error", phase: "read", message });
    return { ok: false, phase: "read", errors: [message], attempts: 0, message };
  }

  // `slug` and `reformat` are this operation's own arguments; the engine takes
  // the claim instead, so neither reaches it as a flag.
  const { reformat, ...rest } = opts;
  const shared: GenerateExecutionOptions = rest;
  return _runRegeneration(shared, target, reformat === true);
}
