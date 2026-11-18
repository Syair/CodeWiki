"use client";

import { useState } from "react";
import type { AgentSelection } from "@/lib/agents/preferences";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { isRunInFlight } from "@/lib/runs/run-model";
import { useConfirmableAction } from "./use-confirmable-action";
import { useGeneration } from "./use-generation";
import { useRouter } from "@/components/wiki/project-link";

/**
 * Reformat, per Page: an Agent re-authors a malformed Page's structure while
 * keeping its content, as the project's process-owned generation run
 * (COD-195), so leaving the surface does not stop it and returning shows it
 * while it still works. The one request and the one refusal triage behind
 * both reformat surfaces, the Page that will not render and the drift
 * dashboard's malformed list.
 *
 * A reformat regenerates a Page on disk, so in a wiki repository Monotone
 * capture can refuse it as `evidence-missing`. A malformed Page
 * never renders the freshness dialog, so each refusal becomes that Page's
 * own confirm step, which re-runs its reformat with the confirmation.
 */
export function useReformat({
  slugs,
  agent,
}: {
  /** The Pages this surface offers; a run reformatting any of them is reattached. */
  slugs: readonly string[];
  agent: AgentSelection;
}) {
  const router = useRouter();
  const generation = useGeneration({
    attach: (snapshot) =>
      snapshot.target.reformat &&
      snapshot.target.overwriteSlug !== null &&
      slugs.includes(snapshot.target.overwriteSlug) &&
      isRunInFlight(snapshot.phase),
  });
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const confirmable = useConfirmableAction<string>();

  /** Reformat one Page; true when it was rewritten. */
  const reformatOne = async (
    slug: string,
    confirmation?: MissingEvidenceConfirmation,
  ): Promise<boolean> => {
    setErrors((current) => ({ ...current, [slug]: "" }));
    const outcome = await generation.run({
      agent,
      overwriteSlug: slug,
      reformat: true,
      ...(confirmation ? { confirmation } : {}),
    });
    if (outcome.ok) {
      confirmable.settle(slug, null);
      return true;
    }
    if (outcome.cancelled) return false;
    if (!confirmable.settle(slug, outcome.refusal)) {
      setErrors((current) => ({ ...current, [slug]: outcome.message }));
    }
    return false;
  };

  /** Reformat one Page and re-render the route when it was rewritten. */
  const reformat = async (slug: string, confirmation?: MissingEvidenceConfirmation) => {
    if (await reformatOne(slug, confirmation)) router.refresh();
  };

  return {
    progress: generation.progress,
    running: generation.running,
    /** The Page the run in flight is reformatting, if any. */
    activeSlug: generation.running ? (generation.target?.overwriteSlug ?? null) : null,
    reformatOne,
    reformat,
    errorFor: (slug: string): string | null => errors[slug] || null,
    refusalFor: confirmable.refusalFor,
    /** Re-run `slug`'s refused reformat with the human's confirmation. */
    confirm: (slug: string) =>
      confirmable.confirm(slug, (confirmation) => void reformat(slug, confirmation)),
  };
}
