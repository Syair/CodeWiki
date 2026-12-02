import { describe, expect, it } from "vitest";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import { NO_DOMAIN } from "@/lib/wiki/feature-map/layers";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { readWorkspaceMapPlace, workspaceMapWikiUrl } from "./map-url";

const member = newFeatureId() as string as ProjectId;

describe("workspace map URLs", () => {
  it("round-trips every level, and a selected Feature carries no Feature domain", () => {
    const domain = newFeatureDomainId();
    const feature = newFeatureId();
    const read = (url: string) => readWorkspaceMapPlace(new URL(url, "http://x").searchParams);

    expect(workspaceMapWikiUrl("w 1")).toBe("/wiki/workspace/map?w=w+1");
    expect(read(workspaceMapWikiUrl("w 1"))).toEqual({ workspace: "w 1", place: { member: null, domain: null, feature: null } });
    expect(read(workspaceMapWikiUrl("w", { member, domain }))).toEqual({
      workspace: "w",
      place: { member, domain, feature: null },
    });
    expect(read(workspaceMapWikiUrl("w", { member, domain: NO_DOMAIN })).place.domain).toBe(NO_DOMAIN);
    const selected = workspaceMapWikiUrl("w", { member, domain, feature });
    expect(selected).not.toContain("d=");
    expect(read(selected).place).toEqual({ member, domain: null, feature });
  });

  it("drops what is not an id, and a Feature domain or a Feature named without its member", () => {
    expect(readWorkspaceMapPlace({ w: "w", m: "nope", d: newFeatureDomainId(), f: newFeatureId() }).place).toEqual({
      member: null,
      domain: null,
      feature: null,
    });
    expect(readWorkspaceMapPlace({ w: "w", m: member.toLowerCase(), d: "x" }).place).toEqual({
      member,
      domain: null,
      feature: null,
    });
  });
});
