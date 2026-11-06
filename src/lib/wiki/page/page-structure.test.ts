import { describe, expect, it } from "vitest";
import {
  MAX_PARAGRAPH_CHARS,
  MAX_UNSECTIONED_CHARS,
  validatePageStructure,
} from "./page-structure";

const sentence = "The expand path serializes behind a cross-process lock. ";

/** Prose of a given length, in whole sentences so errors quote something real. */
function prose(chars: number): string {
  return sentence.repeat(Math.ceil(chars / sentence.length)).slice(0, chars).trim();
}

describe("validatePageStructure", () => {
  it("accepts a sectioned page with ordinary paragraphs", () => {
    const source = [
      "---\ntitle: A\n---",
      prose(400),
      "## Generation",
      prose(500),
      "## Growth",
      prose(500),
    ].join("\n\n");
    expect(validatePageStructure(source)).toEqual({ ok: true });
  });

  it("rejects a paragraph past the limit and quotes its opening", () => {
    const result = validatePageStructure(`## S\n\n${prose(MAX_PARAGRAPH_CHARS + 50)}`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toContain("The expand path serializes");
      expect(result.errors[0]).toContain(String(MAX_PARAGRAPH_CHARS));
    }
  });

  it("rejects a long stretch of prose carrying only one heading at the end", () => {
    // The shape this gate exists for: several short paragraphs, bold run-in
    // labels doing the sectioning, and a single real heading at the foot.
    const body = [
      prose(600),
      "**Generation.** " + prose(600),
      "**Growth.** " + prose(600),
      "## In this section",
      "- A child page",
    ].join("\n\n");
    const result = validatePageStructure(body);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const joined = result.errors.join("\n");
      expect(joined).toContain("without a heading");
      expect(joined).toContain("Bold run-in labels are not headings");
    }
  });

  it("counts each heading-delimited stretch separately", () => {
    // The same total prose, sectioned — every stretch is under the limit.
    const body = [
      prose(600),
      "## Generation",
      prose(600),
      "## Growth",
      prose(600),
    ].join("\n\n");
    expect(validatePageStructure(body)).toEqual({ ok: true });
  });

  it("does not count code, tables, lists or block components as prose", () => {
    const fence = "```ts\n" + "const x = 1;\n".repeat(120) + "```";
    const table = "| Field | Meaning |\n| --- | --- |\n" + "| id | identity |\n".repeat(60);
    const list = "- an item that is reasonably wordy\n".repeat(60);
    const body = [prose(300), fence, table, list].join("\n\n");
    expect(validatePageStructure(body)).toEqual({ ok: true });
  });

  it("measures a citation-dense paragraph by its prose, not its markup", () => {
    const citations = Array.from(
      { length: 12 },
      (_, i) => `<Citation path="src/lib/wiki/prompts.ts" symbol="buildPagePrompt${i}" />`,
    ).join(" and ");
    const dense = `## S\n\nIt builds the prompt with ${citations}.`;
    expect(dense.length).toBeGreaterThan(MAX_PARAGRAPH_CHARS);
    expect(validatePageStructure(dense)).toEqual({ ok: true });

    // The same markup around prose that is itself too long still fails, and
    // the error quotes the prose, not the tag.
    const long = validatePageStructure(`## S\n\n${prose(MAX_PARAGRAPH_CHARS + 50)} ${citations}`);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.errors[0]).not.toContain("<Citation");
  });

  it("ignores frontmatter when measuring", () => {
    const frontmatter = `---\ntitle: T\nsummary: ${"long ".repeat(200)}\n---`;
    expect(validatePageStructure(`${frontmatter}\n\n${prose(300)}`)).toEqual({ ok: true });
  });

  it("reports every offending passage at once", () => {
    const body = [
      prose(MAX_PARAGRAPH_CHARS + 20),
      "## S",
      prose(MAX_PARAGRAPH_CHARS + 20),
    ].join("\n\n");
    const result = validatePageStructure(body);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the unsectioned limit above the paragraph limit", () => {
    expect(MAX_UNSECTIONED_CHARS).toBeGreaterThan(MAX_PARAGRAPH_CHARS);
  });
});
