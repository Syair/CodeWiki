import { describe, expect, it } from "vitest";
import { reviewAnchors } from "./review-anchors";

describe("reviewAnchors", () => {
  it("extracts stable Page, heading, and Citation anchors", () => {
    expect(reviewAnchors(
      "---\nid: auth\ntitle: Authentication\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n# Main flow\n\n<Citation path=\"src/auth.ts\" symbol=\"signIn\" />\n\n## Details",
      "Authentication",
    )).toEqual([
      { type: "page", key: "page", label: "Authentication" },
      { type: "heading", key: "main-flow", label: "Main flow" },
      { type: "citation", key: "src/auth.ts#signIn", label: "src/auth.ts#signIn" },
      { type: "heading", key: "details", label: "Details" },
    ]);
  });
});
