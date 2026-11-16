/**
 * The identities the Feature map owns. CodeWiki mints each one here and never
 * takes one from an Agent or a caller, as with a Page id. All of them are the
 * same bare ULID a Page id is, so only the brand tells the kinds apart: where
 * a parameter is typed `PageId`, a Feature domain id cannot stand in for a
 * Page's Parent, Area or Category, and a Feature id cannot be resolved as a
 * Page.
 */

import { newUlid } from "@/lib/wiki/page/id";
import type { MintedId } from "@/lib/wiki/page/id-format";

export type FeatureMapId = MintedId<"feature-map">;
export type FeatureDomainId = MintedId<"feature-domain">;
export type FeatureId = MintedId<"feature">;

export function newFeatureMapId(now?: number): FeatureMapId {
  return newUlid(now) as FeatureMapId;
}

export function newFeatureDomainId(now?: number): FeatureDomainId {
  return newUlid(now) as FeatureDomainId;
}

export function newFeatureId(now?: number): FeatureId {
  return newUlid(now) as FeatureId;
}
