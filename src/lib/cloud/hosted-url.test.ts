import { describe, expect, it } from "vitest";
import { hostedPageUrl } from "./hosted-url";

describe("hostedPageUrl", () => {
  it("keeps immutable identity in the URL when the readable slug changes", () => {
    const before = hostedPageUrl("project-1", { id: "page-immutable", slug: "old-title" });
    const after = hostedPageUrl("project-1", { id: "page-immutable", slug: "new-title" });
    expect(before).not.toBe(after);
    expect(before).toContain("--page-immutable");
    expect(after).toContain("--page-immutable");
  });

  it("pins historical links to an immutable snapshot", () => {
    expect(hostedPageUrl(
      "project-1",
      { id: "page-immutable", slug: "old-title" },
      "snapshot-1",
    )).toBe("/hosted/projects/project-1/wiki/old-title--page-immutable?snapshot=snapshot-1");
  });
});
