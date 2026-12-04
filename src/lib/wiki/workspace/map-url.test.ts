import { describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { readWorkspaceMapPlace, workspaceMapWikiUrl } from "./map-url";

const member = newFeatureId() as string as ProjectId;

describe("workspace map URLs", () => {
  it("round-trips the map and a selected Feature", () => {
    const feature = newFeatureId();
    const read = (url: string) => readWorkspaceMapPlace(new URL(url, "http://x").searchParams);

    expect(workspaceMapWikiUrl("w 1")).toBe("/wiki/workspace/map?w=w+1");
    expect(read(workspaceMapWikiUrl("w 1"))).toEqual({ workspace: "w 1", place: { member: null, feature: null } });
    expect(read(workspaceMapWikiUrl("w", { member, feature }))).toEqual({ workspace: "w", place: { member, feature } });
  });

  it("round-trips a selected External, which selects no Feature beside it", () => {
    const read = (url: string) => readWorkspaceMapPlace(new URL(url, "http://x").searchParams);
    const url = workspaceMapWikiUrl("w", { member, feature: newFeatureId(), external: "n8n:order-sync" });
    expect(url).toBe("/wiki/workspace/map?w=w&x=n8n%3Aorder-sync");
    expect(read(url).place).toEqual({ member: null, feature: null, external: "n8n:order-sync" });
    expect(readWorkspaceMapPlace({ w: "w", x: "" }).place).toEqual({ member: null, feature: null });
  });

  it("selects nothing for what is not an id, or a member or a Feature named without the other", () => {
    expect(workspaceMapWikiUrl("w", { member })).toBe("/wiki/workspace/map?w=w");
    expect(readWorkspaceMapPlace({ w: "w", m: "nope", f: newFeatureId() }).place).toEqual({ member: null, feature: null });
    expect(readWorkspaceMapPlace({ w: "w", m: member }).place).toEqual({ member: null, feature: null });
    const feature = newFeatureId();
    expect(readWorkspaceMapPlace({ w: "w", m: member.toLowerCase(), f: feature }).place).toEqual({ member, feature });
  });
});
