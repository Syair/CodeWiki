import { describe, expect, it } from "vitest";
import { extractJson, extractMdx } from "./extract";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/render/page-completeness";

const MDX_BODY = "---\ntitle: T\n---\n\n# Heading";
const complete = (output: string) => `${output}\n${CODEWIKI_PAGE_COMPLETE}`;

describe("extractMdx", () => {
  it("pulls a labeled mdx fence, ignoring surrounding commentary", () => {
    const out = extractMdx(complete(`Sure! Here is the page:\n\`\`\`mdx\n${MDX_BODY}\n\`\`\``));
    expect(out).toEqual({ source: MDX_BODY, complete: true });
  });

  it("preserves an inner code fence and the page content after it", () => {
    const body = `${MDX_BODY}\n\nRun it manually from the repo root:\n\n\`\`\`\npnpm test\n\`\`\`\n\nThe command runs the suite.`;
    const out = extractMdx(
      complete(`Enough context. Writing the page now.\n\n\`\`\`mdx\n${body}\n\`\`\``),
    );

    expect(out).toEqual({ source: body, complete: true });
  });

  it("recognizes a bare outer envelope around labeled code fences", () => {
    const body = `${MDX_BODY}\n\nRun it with:\n\n\`\`\`bash\npnpm test\n\`\`\`\n\nThe command runs the suite.`;
    const outer = "````";
    const out = extractMdx(complete(`${outer}\n${body}\n${outer}`));

    expect(out).toEqual({ source: body, complete: true });
  });

  it("keeps a labeled envelope intact when commentary follows it", () => {
    const body = `${MDX_BODY}\n\nRun it with:\n\n\`\`\`ts\nconsole.log(\"done\")\n\`\`\`\n\nThe command runs the suite.`;
    const out = extractMdx(
      complete(`\`\`\`mdx\n${body}\n\`\`\`\nI hope this helps!`),
    );

    expect(out).toEqual({ source: body, complete: true });
  });

  it("accepts markdown/md labels case-insensitively", () => {
    expect(extractMdx(complete(`\`\`\`Markdown\n${MDX_BODY}\n\`\`\``))).toEqual({
      source: MDX_BODY,
      complete: true,
    });
    expect(extractMdx(complete(`\`\`\`md\n${MDX_BODY}\n\`\`\``))).toEqual({
      source: MDX_BODY,
      complete: true,
    });
  });

  it("takes a single unlabeled fence", () => {
    expect(extractMdx(complete(`\`\`\`\n${MDX_BODY}\n\`\`\``))).toEqual({
      source: MDX_BODY,
      complete: true,
    });
  });

  it("disambiguates multiple fences by frontmatter delimiter, largest wins", () => {
    const small = "---\ntitle: A\n---";
    const out = extractMdx(complete(
      `\`\`\`\nconsole.log("not it")\n\`\`\`\n\`\`\`\n${small}\n\`\`\`\n\`\`\`\n${MDX_BODY}\n\`\`\``,
    ));
    expect(out).toEqual({ source: MDX_BODY, complete: true });
  });

  it("does not merge multiple frontmatter candidates into one envelope", () => {
    const first = "---\ntitle: First\n---\n\n# First";
    const second = `${MDX_BODY}\n\nMore content in the second candidate.`;
    const out = extractMdx(
      complete(`\`\`\`\n${first}\n\`\`\`\n\`\`\`\n${second}\n\`\`\``),
    );

    expect(out).toEqual({ source: second, complete: true });
  });

  it("accepts raw un-fenced output that starts with frontmatter", () => {
    expect(extractMdx(complete(MDX_BODY))).toEqual({
      source: MDX_BODY,
      complete: true,
    });
  });

  it("preserves extractable source but reports a missing or misplaced marker", () => {
    expect(extractMdx(`\`\`\`mdx\n${MDX_BODY}\n\`\`\``)).toEqual({
      source: MDX_BODY,
      complete: false,
    });
    expect(
      extractMdx(`\`\`\`mdx\n${MDX_BODY}\n\`\`\`\n${CODEWIKI_PAGE_COMPLETE}\nDone.`),
    ).toEqual({ source: MDX_BODY, complete: false });
  });

  it("returns a null source for prose and empty output", () => {
    expect(extractMdx("I could not generate the page.")).toEqual({
      source: null,
      complete: false,
    });
    expect(extractMdx("   ")).toEqual({ source: null, complete: false });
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

  // COD-214: an Ask answer quoting a Page's code block carries a fence inside
  // a JSON string. A JSON string holds no raw newline, so that inner fence is
  // never at a line start, and only a line-start fence may close the payload.
  it("does not close a json fence at a fence inside a JSON string", () => {
    const answer = JSON.stringify({ answer: "It is wired in:\n\n```ts\n{ source: \"/:path*\" }\n```\n\nDone.", pages: [] }, null, 2);
    expect(extractJson(`\`\`\`json\n${answer}\n\`\`\``, { requiredKey: "answer" })).toBe(answer);
    expect(extractJson(`\`\`\`\n${answer}\n\`\`\``, { requiredKey: "answer" })).toBe(answer);
    expect(JSON.parse(extractJson(`lead-in\n\`\`\`json\n${answer}\n\`\`\`\ntail`, { requiredKey: "answer" })!)).toEqual(
      JSON.parse(answer),
    );
  });

  it("still accepts a closing fence that follows the payload on its last line", () => {
    expect(extractJson(`\`\`\`json\n${outline}\`\`\``, { requiredKey: "pages" })).toBe(outline);
  });

  // The stricter rule is only a retry: output the long-standing rule already
  // parsed must extract exactly as before, glued closers and trailing fences
  // included.
  it.each([
    ["a glued closer followed by a commentary fence", `\`\`\`json\n${outline}\`\`\`\n\nExample:\n\`\`\`\nfoo\n\`\`\``],
    ["a bare glued closer followed by another fence", `\`\`\`\n${outline}\`\`\`\nsee:\n\`\`\`\nx\n\`\`\``],
    ["a commentary fence before a glued payload", `Example:\n\`\`\`\nfoo\n\`\`\`\n\`\`\`json\n${outline}\`\`\``],
    ["a closer with trailing text, then a code fence", `\`\`\`json\n${outline}\n\`\`\` hope this helps\n\nAlso:\n\`\`\`ts\nconst a = 1\n\`\`\``],
  ])("extracts %s as before", (_, stdout) => {
    expect(extractJson(stdout, { requiredKey: "pages" })).toBe(outline);
  });

  it("returns the long-standing extraction when neither rule yields JSON", () => {
    expect(extractJson("```json\n{\"pages\": [}\n```", { requiredKey: "pages" })).toBe('{"pages": [}');
  });
});
