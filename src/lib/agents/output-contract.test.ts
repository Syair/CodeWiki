import { describe, expect, it } from "vitest";
import {
  extractJson,
  groupedOutput,
  jsonOutputDiscipline,
  retryBlock,
  RETRY_ERRORS_MAX_CHARS,
} from "./output-contract";

describe("retryBlock", () => {
  it("is empty when there is nothing to correct", () => {
    expect(retryBlock(undefined)).toBe("");
    expect(retryBlock([])).toBe("");
  });

  it("lists every error that fits and counts the rest", () => {
    const errors = Array.from({ length: 500 }, (_, index) => `field ${index}: ${"x".repeat(40)}`);
    const block = retryBlock(errors);

    expect(block.length).toBeLessThan(RETRY_ERRORS_MAX_CHARS + 400);
    expect(block).toContain(`- ${errors[0]}`);
    expect(block).not.toContain(errors[499]);
    expect(block).toMatch(/- …and \d+ more/);
  });

  it("honors a caller's own bound and keeps one oversized error", () => {
    expect(retryBlock(["a".repeat(50)], { maxChars: 10 })).toContain("- aaaaaaaa");
    expect(retryBlock(["short", "also short"], { maxChars: 10_000 })).toContain("- also short");
  });
});

describe("jsonOutputDiscipline", () => {
  it("shows the example as the one fenced JSON block", () => {
    const section = jsonOutputDiscipline({ pages: [] }, "Empty is valid.");
    expect(section.match(/```json\n[\s\S]*?\n```/g)).toEqual(['```json\n{\n  "pages": []\n}\n```']);
    expect(section).toContain("Empty is valid. Make sure the JSON parses");
  });
});

describe("groupedOutput", () => {
  const codec = groupedOutput("CODEWIKI_THING", "slug");

  it("parses back exactly the shape its prompt fragments describe", () => {
    const stdout = [
      "```json",
      codec.manifest([{ id: "a.b" }, { id: "c" }]),
      "```",
      `${codec.open("a.b")}first${codec.close}`,
    ].join("\n");

    const sections = codec.parse(stdout, ["a.b", "c", "unlisted"]);
    expect([...sections]).toEqual([
      ["a.b", "first"],
      ["c", ""],
    ]);
    // The id is matched literally, never as a pattern.
    expect(codec.parse(stdout, ["axb"]).size).toBe(0);
  });

  it("attributes nothing when the manifest is missing or malformed", () => {
    const section = `${codec.open("a")}body${codec.close}`;
    expect(codec.parse(section, ["a"]).size).toBe(0);
    expect(codec.parse("```json\n{nope\n```\n" + section, ["a"]).size).toBe(0);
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
