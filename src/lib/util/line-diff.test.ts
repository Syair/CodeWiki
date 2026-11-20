import { describe, expect, it } from "vitest";
import { diffHunks, diffLines } from "./line-diff";

const text = (lines: string[]) => lines.join("\n") + "\n";
const marks = (before: string, after: string) =>
  diffLines(before, after).map((line) => `${line.kind === "same" ? " " : line.kind === "added" ? "+" : "-"}${line.text}`);

describe("diffLines", () => {
  it("reports no change for the same text, whatever its line endings", () => {
    expect(marks("a\nb\n", "a\r\nb\r\n")).toEqual([" a", " b"]);
  });

  it("shows lines added in the middle, and keeps what surrounds them", () => {
    expect(marks(text(["a", "b", "c"]), text(["a", "b", "x", "y", "c"]))).toEqual([" a", " b", "+x", "+y", " c"]);
  });

  it("shows a changed line as one removed and one added", () => {
    expect(marks(text(["a", "b", "c"]), text(["a", "B", "c"]))).toEqual([" a", "-b", "+B", " c"]);
  });

  it("shows lines removed, and handles an empty side", () => {
    expect(marks(text(["a", "b", "c"]), text(["a", "c"]))).toEqual([" a", "-b", " c"]);
    expect(marks("", text(["a"]))).toEqual(["+a"]);
    expect(marks(text(["a"]), "")).toEqual(["-a"]);
  });

  it("rebuilds both texts from the diff", () => {
    const before = text(["one", "two", "three", "four", "five"]);
    const after = text(["zero", "one", "three", "FOUR", "five", "six"]);
    const diff = diffLines(before, after);

    expect(text(diff.filter((line) => line.kind !== "added").map((line) => line.text))).toBe(before);
    expect(text(diff.filter((line) => line.kind !== "removed").map((line) => line.text))).toBe(after);
  });
});

describe("diffHunks", () => {
  it("cuts long unchanged runs to the context around each change", () => {
    const before = text(Array.from({ length: 20 }, (_, i) => `line ${i}`));
    const after = before.replace("line 10\n", "line 10\nadded\n");

    const hunks = diffHunks(diffLines(before, after), 2);

    expect(hunks.map((hunk) => (hunk.kind === "skipped" ? `skip ${hunk.count}` : `lines ${hunk.lines.length}`))).toEqual([
      "skip 9",
      "lines 5",
      "skip 7",
    ]);
  });

  it("is one skipped run when nothing changed", () => {
    expect(diffHunks(diffLines("a\nb\n", "a\nb\n"))).toEqual([{ kind: "skipped", count: 2 }]);
  });
});
