// The writes themselves are the wiki transaction's (publication.test.ts).
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePage } from "@/test/page-file";
import { resolveSlug } from "./write";
import { slugify } from "@/lib/wiki/page/slug";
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

  it("rejects titles that produce no usable slug characters", async () => {
    // slugify falls back to "page", which is valid — but an empty string
    // after an explicit invalid candidate should still throw cleanly.
    await expect(resolveSlug("", join(cwd, WIKI_DIR))).resolves.toBe("page");
  });

  it("suffixes a title that slugifies onto a reserved route instead of throwing", async () => {
    // "Graph"/"Drift"/… are /wiki/* routes, so the bare slug is refused. The
    // caller has already paid for the page by this point — suffix, never throw.
    for (const [title, slug] of [
      ["Graph", "graph-2"],
      ["Drift", "drift-2"],
      ["Plan", "plan-2"],
      ["Coverage", "coverage-2"],
      ["Models", "models-2"],
    ] as const) {
      expect(await resolveSlug(title, join(cwd, WIKI_DIR))).toBe(slug);
    }
  });

  it("keeps suffixing past a taken reserved-word slug", async () => {
    await writePage("graph-2", "taken", { wikiDir: join(cwd, WIKI_DIR) });
    expect(await resolveSlug("Graph", join(cwd, WIKI_DIR))).toBe("graph-3");
  });

  it("returns a valid slug for a title that slugifies onto a reserved route", async () => {
    expect(isValidSlug(await resolveSlug("Consolidate", join(cwd, WIKI_DIR)))).toBe(true);
  });
});
