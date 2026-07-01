import { describe, expect, it } from "vitest";
import { extractJson, extractMdx } from "./extract";

const MDX_BODY = "---\ntitle: T\n---\n\n# Heading";

describe("extractMdx", () => {
  it("pulls a labeled mdx fence, ignoring surrounding commentary", () => {
    const out = extractMdx(`Sure! Here is the page:\n\`\`\`mdx\n${MDX_BODY}\n\`\`\`\nDone.`);
    expect(out).toBe(MDX_BODY);
  });

  it("accepts markdown/md labels case-insensitively", () => {
    expect(extractMdx(`\`\`\`Markdown\n${MDX_BODY}\n\`\`\``)).toBe(MDX_BODY);
    expect(extractMdx(`\`\`\`md\n${MDX_BODY}\n\`\`\``)).toBe(MDX_BODY);
  });

  it("takes a single unlabeled fence", () => {
    expect(extractMdx(`\`\`\`\n${MDX_BODY}\n\`\`\``)).toBe(MDX_BODY);
  });

  it("disambiguates multiple fences by frontmatter delimiter, largest wins", () => {
    const small = "---\ntitle: A\n---";
    const out = extractMdx(
      `\`\`\`\nconsole.log("not it")\n\`\`\`\n\`\`\`\n${small}\n\`\`\`\n\`\`\`\n${MDX_BODY}\n\`\`\``,
    );
    expect(out).toBe(MDX_BODY);
  });

  it("accepts raw un-fenced output that starts with frontmatter", () => {
    expect(extractMdx(MDX_BODY)).toBe(MDX_BODY);
  });

  it("returns null for prose and empty output", () => {
    expect(extractMdx("I could not generate the page.")).toBeNull();
    expect(extractMdx("   ")).toBeNull();
  });
});

describe("extractJson", () => {
  const outline = '{"pages": [{"title": "Login flow"}]}';

  it("pulls a labeled json fence", () => {
    expect(extractJson(`noise\n\`\`\`json\n${outline}\n\`\`\`\ntail`, { requiredKey: "pages" })).toBe(
      outline,
    );
  });

  it("takes a single unlabeled fence", () => {
    expect(extractJson(`\`\`\`\n${outline}\n\`\`\``, { requiredKey: "pages" })).toBe(outline);
  });

  it("disambiguates multiple fences by the required key", () => {
    const out = extractJson(
      `\`\`\`\n{"other": 1}\n\`\`\`\n\`\`\`\n${outline}\n\`\`\``,
      { requiredKey: "pages" },
    );
    expect(out).toBe(outline);
  });

  it("returns null when no fence contains the required key", () => {
    const out = extractJson(`\`\`\`\n{"a": 1}\n\`\`\`\n\`\`\`\n{"b": 2}\n\`\`\``, {
      requiredKey: "pages",
    });
    expect(out).toBeNull();
  });

  it("falls back to raw object output", () => {
    expect(extractJson('{"areas": []}', { requiredKey: "areas" })).toBe('{"areas": []}');
  });

  it("returns null on prose", () => {
    expect(extractJson("just prose", { requiredKey: "pages" })).toBeNull();
  });
});
