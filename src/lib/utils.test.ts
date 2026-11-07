import { describe, expect, it } from "vitest";
import { cn } from "./utils";

describe("cn", () => {
  it("joins optional and nested class lists", () => {
    expect(cn("flex", undefined, false, null, 0, ["items-center", ["gap-2"]]))
      .toBe("flex items-center gap-2");
    expect(cn()).toBe("");
  });

  it("keeps caller overrides and independent responsive states", () => {
    expect(cn("h-8 px-2 hover:bg-red-500", "h-12 px-4 hover:bg-blue-500 md:h-6"))
      .toBe("h-12 px-4 hover:bg-blue-500 md:h-6");
  });
});
