import { describe, expect, it } from "vitest";
import { highlightParts } from "./highlight";

const rendered = (text: string, tokens: string[]) =>
  highlightParts(text, tokens)
    .map((part) => (part.match ? `[${part.text}]` : part.text))
    .join("");

describe("highlightParts", () => {
  it("returns one unmatched part when nothing matches", () => {
    expect(highlightParts("nothing here", ["absent"])).toEqual([
      { text: "nothing here", match: false },
    ]);
  });

  it("marks every occurrence of every token, case-insensitively", () => {
    expect(rendered("Lag pairs with Drift; lag alone does not", ["lag", "drift"])).toBe(
      "[Lag] pairs with [Drift]; [lag] alone does not",
    );
  });

  it("preserves the original casing of matched text", () => {
    const [part] = highlightParts("DRIFT", ["drift"]);
    expect(part).toEqual({ text: "DRIFT", match: true });
  });

  it("merges overlapping and adjacent token matches into one run", () => {
    expect(rendered("coverage", ["cover", "verage"])).toBe("[coverage]");
  });

  it("keeps leading and trailing text around a match", () => {
    expect(rendered("…before needle after…", ["needle"])).toBe(
      "…before [needle] after…",
    );
  });

  it("keeps offsets aligned when a character lowercases to more code units", () => {
    // "İ".toLowerCase() is two code units, which would shift every range after
    // it and emphasize the wrong characters (see text-fold.ts).
    expect(rendered("İİİ drift here", ["drift"])).toBe("İİİ [drift] here");
  });

  it("ignores empty tokens", () => {
    expect(highlightParts("text", [""])).toEqual([{ text: "text", match: false }]);
  });
});
