// The writes themselves are the wiki transaction's (publication.test.ts).
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePage } from "@/test/page-file";
import { resolveSlug } from "./write";
import { MAX_SLUG_LENGTH, slugify } from "@/lib/wiki/page/slug";
import { WIKI_DIR } from "./layout";
import { isValidSlug } from "./read";
import { scratchDir } from "@/test/scratch-dir";

describe("slugify", () => {
  it("kebab-cases and lowercases", () => {
    expect(slugify("Login Flow")).toBe("login-flow");
  });

  it("strips diacritics and non-alphanumerics", () => {
    expect(slugify("Café — déjà vu!")).toBe("cafe-deja-vu");
  });

  it("falls back to 'page' when nothing survives", () => {
    expect(slugify("???")).toBe("page");
  });

  it("keeps a long title's slug short enough to stage as a file", () => {
    // The claim stages `<slug>.mdx.<uuid>.tmp` and atomicReplace adds another
    // `.<uuid>.tmp`: ~86 bytes on top of the slug, under a 255-byte name limit.
    const slug = slugify(`${"Evidence placement and Monotone capture ".repeat(8)}end`);
    expect(slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slug.length + 86).toBeLessThan(255);
    expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(slug.startsWith("evidence-placement-and-monotone-capture-")).toBe(true);
  });
});

describe("resolveSlug", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await scratchDir("codewiki-slug-");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns the base slug when free", async () => {
    expect(await resolveSlug("My Page", join(cwd, WIKI_DIR))).toBe("my-page");
  });

  it("appends -2 when the base slug is taken", async () => {
    await writePage("my-page", "taken", { wikiDir: join(cwd, WIKI_DIR) });
    expect(await resolveSlug("My Page", join(cwd, WIKI_DIR))).toBe("my-page-2");
  });

  it("falls back to the 'page' slug for a title with no usable slug characters", async () => {
    await expect(resolveSlug("", join(cwd, WIKI_DIR))).resolves.toBe("page");
  });

  it("suffixes a title that slugifies onto a reserved route instead of throwing", async () => {
    // "Ask"/"Drift"/… are /wiki/* routes, so the bare slug is refused. The
    // caller has already paid for the page by this point — suffix, never throw.
    for (const [title, slug] of [
      ["Ask", "ask-2"],
      ["Drift", "drift-2"],
      ["Plan", "plan-2"],
      ["Coverage", "coverage-2"],
      ["Models", "models-2"],
      // Readable where a Page already holds it, and never minted.
      ["Features", "features-2"],
    ] as const) {
      expect(await resolveSlug(title, join(cwd, WIKI_DIR))).toBe(slug);
    }
  });

  it("keeps suffixing past a taken reserved-word slug", async () => {
    await writePage("consolidate-2", "taken", { wikiDir: join(cwd, WIKI_DIR) });
    expect(await resolveSlug("Consolidate", join(cwd, WIKI_DIR))).toBe("consolidate-3");
  });

  it("returns a valid slug for a title that slugifies onto a reserved route", async () => {
    expect(isValidSlug(await resolveSlug("Consolidate", join(cwd, WIKI_DIR)))).toBe(true);
  });
});
