import type { UnknownReview } from "@/lib/wiki/feature-map/unknowns";

export type MapReviewChoices = {
  excluded: readonly string[];
  unknownReviews?: readonly UnknownReview[];
  reviewedSimilar?: boolean;
};

export type SimilarFeature = { item: string; other?: string; message: string };

/** The browser and writer must require a decision about exactly the same retained pairs. */
export function retainedMatches(similar: readonly SimilarFeature[] | undefined, excluded: ReadonlySet<string>) {
  return (similar ?? []).filter(({ item, other }) => !excluded.has(item) && (!other || !excluded.has(other)));
}
