import { describe, expect, it } from "vitest";
import {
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
