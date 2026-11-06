import { describe, expect, it } from "vitest";
import { nearbyPageOf } from "./nearby-page";
import type { RoutingMapEntry } from "@/lib/wiki/store/routing-map";

function entry(overrides: Partial<RoutingMapEntry> = {}): RoutingMapEntry {
  return {
    id: "01ABCDEFGHJKMNPQRSTVWXYZ12",
    slug: "login-flow",
    path: "login-flow.mdx",
    url: "/wiki/login-flow--01ABCDEFGHJKMNPQRSTVWXYZ12",
    title: "Login flow",
    type: "flow",
    purpose: "How a login request travels from the form to the session.",
    parent: null,
    provenance: null,
    references: ["src/auth/login.ts"],
    symbols: [],
    files: [],
    lines: [],
    ...overrides,
  } as RoutingMapEntry;
}

describe("nearbyPageOf", () => {
  it("projects exactly the six fields Planning shows an Agent", () => {
    expect(nearbyPageOf(entry({ parent: "PARENT_ID", role: "area" }))).toEqual({
      id: "01ABCDEFGHJKMNPQRSTVWXYZ12",
      title: "Login flow",
      type: "flow",
      role: "area",
      parent: "PARENT_ID",
      purpose: "How a login request travels from the form to the session.",
    });
  });

  it("derives Role rather than passing an absent one through", () => {
    // A legacy entry carries no `role`; `roleOf` resolves it to the default.
    expect(nearbyPageOf(entry()).role).toBe("content");
  });
});
