import { describe, expect, it } from "vitest";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";
import { parseSafeHostedMdx } from "./safe-mdx";

describe("hosted parser dogfood corpus", () => {
  it("safely represents every committed CodeWiki Page", async () => {
    const pages = await loadWikiPages(".codewiki");
    expect(pages.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const page of pages) {
      try {
        parseSafeHostedMdx(page.source);
      } catch (cause) {
        failures.push(`${page.slug}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
