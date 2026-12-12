/**
 * The bytes of a Feature map: one text for one map, whatever built the object.
 *
 * Keys come out in the schema's order, and lists in the map's own, so a write
 * that changes one Feature changes that Feature's lines and no others, and a
 * write that changes nothing produces the bytes already on disk. LF and a
 * final newline on every platform, as for the Routing map.
 */

import { referenceAnchor } from "@/lib/wiki/page/schema";
import type { Feature, FeatureMap, FeaturePageLink, HandOver, MapEvidence, StateChartLink } from "./schema";

function evidenceEntry({ reference, capture }: MapEvidence): unknown {
  return {
    reference: referenceAnchor(reference),
    capture:
      capture.state === "captured"
        ? {
            state: capture.state,
            contentHash: capture.contentHash,
            snapshot: { commit: capture.snapshot.commit, clean: capture.snapshot.clean },
            capturedAt: capture.capturedAt,
          }
        : capture.reason === undefined
          ? { state: capture.state }
          : { state: capture.state, reason: capture.reason },
  };
}

function pageLink(link: FeaturePageLink): unknown {
  return link.state === "linked"
    ? { state: link.state, pageId: link.pageId }
    : { state: link.state, description: link.description };
}

function chartLink(link: StateChartLink): unknown {
  return link.state === "linked"
    ? { state: link.state, ownerPageId: link.ownerPageId, chartId: link.chartId }
    : { state: link.state, description: link.description };
}

function handOver(entry: HandOver): unknown {
  return "projectId" in entry
    ? { projectId: entry.projectId, featureId: entry.featureId, ...(entry.unverified ? { unverified: true } : {}) }
    : { featureId: entry.featureId };
}

function featureEntry(feature: Feature): unknown {
  const charts = feature.stateCharts;
  return {
    featureId: feature.featureId,
    name: feature.name,
    userGoal: feature.userGoal,
    actor: feature.actor,
    expectedOutcome: feature.expectedOutcome,
    boundary: feature.boundary,
    nonGoals: feature.nonGoals,
    domainId: feature.domainId,
    evidence: feature.evidence.map(evidenceEntry),
    pages: feature.pages.map(pageLink),
    stateCharts:
      charts.applicability === "applicable"
        ? { applicability: charts.applicability, reason: charts.reason, links: charts.links.map(chartLink) }
        : { applicability: charts.applicability, reason: charts.reason },
    // Left out when empty, so a write that adds the field to no Feature leaves its lines as they were.
    ...(feature.handsOverTo.length > 0 ? { handsOverTo: feature.handsOverTo.map(handOver) } : {}),
  };
}

/** The text of `feature-map.json` for `map`. */
export function serializeFeatureMap(map: FeatureMap): string {
  const file = {
    schemaVersion: map.schemaVersion,
    mapId: map.mapId,
    appScope: map.appScope,
    checkedScope: map.checkedScope,
    unknowns: map.unknowns,
    ...(map.unknownReviews && { unknownReviews: map.unknownReviews }),
    featureDomains: map.featureDomains.map((domain) => ({
      domainId: domain.domainId,
      name: domain.name,
      parentDomainId: domain.parentDomainId,
    })),
    features: map.features.map(featureEntry),
    retiredFeatures: map.retiredFeatures.map((retired) => ({
      featureId: retired.featureId,
      name: retired.name,
      successors: retired.successors,
    })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}
