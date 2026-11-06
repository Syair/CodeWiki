import { describe, expect, it } from "vitest";
import { hasExpressionAttr, jsxTags, readTagAttr } from "./jsx-tags";

describe("jsxTags", () => {
  it("finds opening and self-closing tags with their attribute text and offsets", () => {
    const text = 'a <Citation path="x.ts" /> b <CrossLink page="P">l</CrossLink>';
    const [tag] = jsxTags(text, "Citation");
    expect(text.slice(tag!.start, tag!.end)).toBe('<Citation path="x.ts" />');
    expect(tag!.attrs).toBe(' path="x.ts" ');
    expect(text.slice(tag!.attrsStart, tag!.attrsStart + tag!.attrs.length)).toBe(tag!.attrs);
    expect(jsxTags(text, "CrossLink").map((t) => t.attrs)).toEqual([' page="P"']);
  });
});

describe("readTagAttr", () => {
  it("reads either quote, and the other quote inside a value", () => {
    expect(readTagAttr(` path="it's.ts"`, "path")).toMatchObject({ value: "it's.ts", literal: true });
    expect(readTagAttr(` path='a"b.ts'`, "path")).toMatchObject({ value: 'a"b.ts', literal: true });
  });

  it("reads a string literal in an expression, marked as not a plain literal", () => {
    expect(readTagAttr(` page={"Title"}`, "page")).toMatchObject({ value: "Title", literal: false });
    expect(readTagAttr(` page={title}`, "page")).toBeNull();
    expect(hasExpressionAttr(` page={title}`, "page")).toBe(true);
  });

  it("locates the value and the whole attribute", () => {
    const attrs = ` id="01A"  page = 'P' `;
    const page = readTagAttr(attrs, "page")!;
    expect(attrs.slice(page.start, page.end)).toBe("P");
    expect(attrs.slice(page.attrStart, page.attrEnd)).toBe("page = 'P'");
  });

  it("matches the attribute name exactly", () => {
    expect(readTagAttr(` data-path="x"`, "path")).toBeNull();
    expect(readTagAttr(` subpath="x"`, "path")).toBeNull();
  });
});
