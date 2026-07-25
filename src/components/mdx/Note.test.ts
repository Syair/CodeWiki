import { describe, expect, it } from "vitest";
import { noteStyle } from "./Note";

describe("noteStyle", () => {
  it("returns a usable style for an off-vocabulary type instead of undefined", () => {
    // "caution" is the standard admonition name in GitHub/Docusaurus, so it is
    // a likely agent output. Rendering used to read `.border` off undefined.
    const s = noteStyle("caution");
    expect(s).toBe(noteStyle("info"));
    expect(s.border).toBeTruthy();
    expect(s.Icon).toBeTruthy();
  });

  it("falls back for a missing type", () => {
    expect(noteStyle(undefined)).toBe(noteStyle("info"));
  });

  it("does not treat inherited Object properties as note types", () => {
    expect(noteStyle("toString")).toBe(noteStyle("info"));
    expect(noteStyle("constructor")).toBe(noteStyle("info"));
  });

  it("keeps every documented type distinct", () => {
    const labels = ["info", "warning", "tip", "danger"].map(
      (t) => noteStyle(t).label,
    );
    expect(new Set(labels).size).toBe(4);
  });
});
