import { describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import { isValidPageId, type PageId } from "@/lib/wiki/page/id-format";
import {
  newFeatureDomainId,
  newFeatureId,
  newFeatureMapId,
  type FeatureDomainId,
  type FeatureId,
} from "./id";

describe("Feature map ids", () => {
  it.each([
    ["a Feature map id", newFeatureMapId],
    ["a Feature domain id", newFeatureDomainId],
    ["a Feature id", newFeatureId],
  ])("mints %s in the format a Page id has", (_name, mint) => {
    expect(isValidPageId(mint())).toBe(true);
  });

  it("mints a different id on every call, ordered by creation time", () => {
    expect(newFeatureId(1_000)).not.toBe(newFeatureId(1_000));
    expect(newFeatureId(1_000) < newFeatureId(2_000)).toBe(true);
    expect(newFeatureDomainId(1_000) < newFeatureDomainId(2_000)).toBe(true);
  });

  it("keeps each kind of id out of a parameter that means another", () => {
    const forPage = (id: PageId) => id;
    const forFeature = (id: FeatureId) => id;
    const forDomain = (id: FeatureDomainId) => id;

    // @ts-expect-error a Feature id is not a Page id
    forPage(newFeatureId());
    // @ts-expect-error a Feature domain id is not a Page id
    forPage(newFeatureDomainId());
    // @ts-expect-error a Page id is not a Feature id
    forFeature(newPageId());
    // @ts-expect-error a Feature domain id is not a Feature id
    forFeature(newFeatureDomainId());
    // @ts-expect-error a Feature map id is not a Feature domain id
    forDomain(newFeatureMapId());
    // @ts-expect-error a string nobody minted is not a Feature id
    forFeature("01ARZ3NDEKTSV4RRFFQ69G5FAV");

    const id = newFeatureId();
    expect(forFeature(id)).toBe(id);
  });
});
