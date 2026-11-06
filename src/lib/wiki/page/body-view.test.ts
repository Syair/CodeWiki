import { describe, expect, it } from "vitest";
import {
  codeRegions,
  inlineCode,
  mapProse,
  proseView,
  scannableBody,
  scannableBodyLines,
  shapeView,
} from "./body-view";

const kinds = (text: string) =>
  codeRegions(text).map((region) => [region.kind, text.slice(region.start, region.end)]);

describe("codeRegions", () => {
  it("finds fences at a line start, indented ones included, and inline spans", () => {
    const text = "a `x` b\n```ts\nconst y = 1;\n```\n  ```\n  z\n  ```\nend";
    expect(kinds(text)).toEqual([
      ["inline", "`x`"],
      ["fence", "```ts\nconst y = 1;\n```"],
      ["fence", "  ```\n  z\n  ```"],
    ]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(kinds("prose\n```\n<Citation path=\"a.ts\" />")).toEqual([
      ["fence", "```\n<Citation path=\"a.ts\" />"],
    ]);
  });

  it("closes an inline span only on a run of the same width", () => {
    expect(kinds("``a ` b`` and `c``d`")).toEqual([
      ["inline", "``a ` b``"],
      ["inline", "`c``d`"],
    ]);
  });

  it("reads a three-backtick run mid-line as an inline span, not a fence", () => {
    expect(kinds("use ```x``` here")).toEqual([["inline", "```x```"]]);
  });

  it("keeps an inline span inside its paragraph, so a stray backtick costs nothing", () => {
    const text = "A stray ` tick.\n\nLater `code` <Citation path=\"a.ts\" />";
    expect(kinds(text)).toEqual([["inline", "`code`"]]);
  });

  it("does not let an inline span cross into a fence", () => {
    expect(kinds("a ` b\n```\nc ` d\n```")).toEqual([["fence", "```\nc ` d\n```"]]);
  });

  it("reads a backslash-escaped backtick in prose as literal text", () => {
    expect(kinds("\\`<Citation path=\"a.ts\" />\\` and `x\\`")).toEqual([["inline", "`x\\`"]]);
  });

  it("reads a JSX template literal as code across blank lines and fence-like lines", () => {
    const text = "<Mermaid chart={`graph TD\n\n```\nA --> B\n`} />\n<Citation path=\"a.ts\" />";
    expect(kinds(text)).toEqual([["template", "`graph TD\n\n```\nA --> B\n`"]]);
  });

  it("closes a template literal only on an unescaped lone backtick", () => {
    expect(codeRegions("code={`a \\` b`}")[0]).toMatchObject({ kind: "template", content: "a \\` b" });
  });
});

describe("views", () => {
  const source = "---\ntitle: T\n---\n\n## A `b`\n\nSee <X /> and `<Y />`.\n";

  it("blanks code to spaces in the prose view, keeping every offset and line", () => {
    const text = "a `<X />` b\n```\n<Y />\n```";
    const view = proseView(text);
    expect(view).toHaveLength(text.length);
    expect(view.split("\n")).toHaveLength(text.split("\n").length);
    expect(view).not.toContain("<");
  });

  it("scans the body after the frontmatter", () => {
    expect(scannableBody(source)).toContain("<X />");
    expect(scannableBody(source)).not.toContain("<Y />");
    expect(scannableBody(source)).not.toContain("title");
  });

  it("pairs each masked body line with its original", () => {
    expect(scannableBodyLines(source).find((line) => line.scanned.startsWith("## "))).toEqual({
      scanned: "## A    ",
      original: "## A `b`",
    });
  });

  it("collapses code to placeholders in the shape view", () => {
    expect(shapeView("---\ntitle: T\n---\nText `x`.\n```\nlong\n```\n")).toBe(
      "Text inline code.\n\n[code block]\n\n",
    );
  });

  it("lists inline code contents, template literals included", () => {
    expect(inlineCode("`a` and code={`b`}\n```\nc\n```")).toEqual(["a", "b"]);
  });

  it("maps only the prose between code regions", () => {
    expect(mapProse("x `x` x", (prose) => prose.toUpperCase())).toBe("X `x` X");
  });
});
