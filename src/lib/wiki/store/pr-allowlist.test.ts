import { describe, expect, it } from "vitest";
import { isPrAllowlisted, pageSlugOf } from "./pr-allowlist";

describe("the codewiki pr allowlist", () => {
  it.each([
    "alpha.mdx",
    "index.json",
    "policy.json",
    "feature-map.json",
    "page-successors.json",
    ".gitignore",
    ".gitattributes",
    ".survey.md",
    ".clusters.json",
  ])("stages %s", (rel) => {
    expect(isPrAllowlisted(rel)).toBe(true);
  });

  it.each([
    "notes.txt",
    "README.md",
    "drafts/alpha.mdx",
    ".cache/routing-map.key",
    ".locks/wiki.lock",
    "alpha.mdx.tmp",
    "-alpha.mdx",
    "index.json.bak",
    "feature-map.json.tmp",
    "drafts/feature-map.json",
  ])("leaves %s unstaged", (rel) => {
    expect(isPrAllowlisted(rel)).toBe(false);
  });

  it("names the Page a path holds", () => {
    expect(pageSlugOf("alpha.mdx")).toBe("alpha");
    expect(pageSlugOf("index.json")).toBeNull();
    expect(pageSlugOf("feature-map.json")).toBeNull();
    expect(pageSlugOf("drafts/alpha.mdx")).toBeNull();
  });
});
