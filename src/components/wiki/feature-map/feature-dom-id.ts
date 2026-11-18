/**
 * The DOM id of the Feature a Feature map URL selects, and of its title. The
 * Server Component that draws the Feature and the Client Component that
 * scrolls to it both ask here, so the two cannot disagree.
 */
export function featureDomId(featureId: string): string {
  return `feature-${featureId}`;
}

export function featureTitleDomId(featureId: string): string {
  return `${featureDomId(featureId)}-title`;
}
