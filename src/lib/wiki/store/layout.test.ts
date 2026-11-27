import { describe, expect, it } from "vitest";
import { wikiArtifactOf } from "./layout";

describe("wikiArtifactOf", () => {
  it("knows every top-level name CodeWiki writes, policy.json included", () => {
    const committed = ["a-page.mdx", "index.json", "policy.json", "feature-map.json", "page-successors.json", ".gitignore", ".gitattributes", ".survey.md", ".clusters.json"];
    const local = [".cache", ".locks", "index.json.tmp", "a-page.mdx.tmp"];
    expect(committed.map((name) => wikiArtifactOf(name)?.committed)).toEqual(committed.map(() => true));
    expect(local.map((name) => wikiArtifactOf(name)?.committed)).toEqual(local.map(() => false));
  });

  it("knows nothing another tool left", () => {
    for (const name of ["notes.txt", ".DS_Store", ".mdx", "draft.md"]) {
      expect(wikiArtifactOf(name), name).toBeNull();
    }
  });
});
