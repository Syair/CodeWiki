import { describe, expect, it } from "vitest";
import { derivePagePurpose, normalizePagePurpose } from "./page-purpose";

describe("derivePagePurpose", () => {
  it("prefers frontmatter purpose and normalizes whitespace", () => {
    expect(derivePagePurpose({ purpose: "  Explains\n the seam. ", title: "X" })).toBe(
      "Explains the seam.",
    );
  });

  it("falls back through AtAGlance, prose, then title", () => {
    expect(
      derivePagePurpose({ body: '<AtAGlance purpose="Maps the request lifecycle" />', title: "X" }),
    ).toBe("Maps the request lifecycle");
    expect(derivePagePurpose({ body: "# Heading\n\nFirst useful sentence. More.", title: "X" })).toBe(
      "First useful sentence.",
    );
    expect(derivePagePurpose({ body: "", title: "Fallback" })).toBe("Fallback");
  });

  it("caps the one-line purpose at 280 characters", () => {
    expect(normalizePagePurpose("x".repeat(400))).toHaveLength(280);
  });
});
