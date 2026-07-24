import { describe, expect, it } from "vitest";
import { trapTabTarget } from "./modal-shell";

describe("trapTabTarget", () => {
  const items = ["close", "filter", "apply"];

  it("wraps forwards off the last control instead of leaving the dialog", () => {
    // The whole point: Tab off the end used to land on the page behind the
    // scrim, where the user can't see what they're interacting with.
    expect(trapTabTarget(items, "apply", false)).toBe("close");
  });

  it("wraps backwards off the first control", () => {
    expect(trapTabTarget(items, "close", true)).toBe("apply");
  });

  it("steps to the neighbour in between", () => {
    expect(trapTabTarget(items, "close", false)).toBe("filter");
    expect(trapTabTarget(items, "apply", true)).toBe("filter");
  });

  it("enters at the near end when focus sits outside the dialog", () => {
    // Focus on the panel itself, or nowhere, or still on the opener behind it.
    expect(trapTabTarget(items, null, false)).toBe("close");
    expect(trapTabTarget(items, null, true)).toBe("apply");
    expect(trapTabTarget(items, "some-button-on-the-page", false)).toBe("close");
  });

  it("reports nothing to focus for an empty dialog", () => {
    expect(trapTabTarget([], null, false)).toBeNull();
    expect(trapTabTarget([], "close", true)).toBeNull();
  });
});
