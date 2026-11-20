/**
 * The DOM id of the Feature a Feature map URL names, and of its title. The
 * layer that draws the Feature and the focus that lands on its title both
 * ask here, so the two cannot disagree.
 */
export function featureDomId(featureId: string): string {
  return `feature-${featureId}`;
}

export function featureTitleDomId(featureId: string): string {
  return `${featureDomId(featureId)}-title`;
}
