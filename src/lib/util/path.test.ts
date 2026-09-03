import { describe, expect, it } from "vitest";
import { toPosixPath } from "./path";

describe("toPosixPath", () => {
  it("folds Windows separators without touching anything else", () => {
    expect(toPosixPath("src\\lib\\git.ts")).toBe("src/lib/git.ts");
    expect(toPosixPath("src/lib/git.ts")).toBe("src/lib/git.ts");
    expect(toPosixPath("src\\lib/git.ts")).toBe("src/lib/git.ts");
  });

  it("is lexical only — it neither normalizes nor rejects", () => {
    expect(toPosixPath("..\\..\\etc\\passwd")).toBe("../../etc/passwd");
    expect(toPosixPath("C:\\repo\\a.ts")).toBe("C:/repo/a.ts");
    expect(toPosixPath("./a/./b.ts")).toBe("./a/./b.ts");
    expect(toPosixPath("")).toBe("");
  });
});
