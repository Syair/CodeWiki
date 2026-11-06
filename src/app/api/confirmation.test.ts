import { describe, expect, it } from "vitest";
import { HttpError } from "@/app/api/http-errors";
import { parseConfirmation } from "./confirmation";

describe("parseConfirmation", () => {
  it("reads an absent confirmation as none", () => {
    expect(parseConfirmation(undefined)).toBeUndefined();
  });

  it("lowercases and trims each sha, keeping the refusal's order and read time", () => {
    expect(parseConfirmation({ shas: [" ABCDEF012345 ", "f00d"], readAt: 0 })).toEqual({
      shas: ["abcdef012345", "f00d"],
      readAt: 0,
    });
    expect(parseConfirmation({ shas: ["a".repeat(64)], readAt: 1_790_000_000_000 })).toEqual({
      shas: ["a".repeat(64)],
      readAt: 1_790_000_000_000,
    });
  });

  it.each([
    ["null", null],
    ["a readAt of Infinity", { shas: ["f00d"], readAt: Infinity }],
    ["a readAt of NaN", { shas: ["f00d"], readAt: Number.NaN }],
    ["a readAt past the safe integers", { shas: ["f00d"], readAt: 2 ** 53 }],
    ["a sha with a git revision suffix", { shas: ["f00d~1"], readAt: 0 }],
    ["a sha that looks like an option", { shas: ["--all"], readAt: 0 }],
  ])("refuses %s as a 400", (_, raw) => {
    let thrown: unknown;
    try {
      parseConfirmation(raw);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(400);
  });
});
